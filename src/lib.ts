import { all, get, run, tx, type Row } from './db.ts';
import { encrypt, decrypt, secureDeleteFile } from './crypto.ts';
import { audit, SYSTEM, type Actor } from './audit.ts';
import { iso, today, addDays, dow, parseD, fmtD, isDate } from './clock.ts';
import { config } from './config.ts';
import { revokeSessions, setPassword, generateTempPassword } from './auth.ts';

export const PII_FIELDS = ['phone', 'address', 'dob', 'emergency'] as const;
/** Until another date is recorded, Unmaze App, Basecamp and Dropbox access is taken as given on the joining date (nothing for a joining date still to come). */
export const defaultAccessDate = (joinDate: unknown): string | null => (typeof joinDate === 'string' && joinDate && joinDate <= today() ? joinDate : null);
export const fullName = (e: Row | undefined) => (e ? `${e.first_name} ${e.last_name}`.trim() : '—');
export const empName = (id: number | null | undefined) => (id ? fullName(get('SELECT first_name, last_name FROM employees WHERE id = ?', id)) : '—');
export const activeEmployees = () => all('SELECT * FROM employees WHERE status != \'left\' AND is_active = 1 ORDER BY first_name, last_name');
export const empOptions = (list: Row[] = activeEmployees()): Array<[number, string]> => list.map((e) => [e.id, `${fullName(e)} (${e.code})`]);
export const hrUsers = () => all('SELECT * FROM employees WHERE role = \'hr\' AND status != \'left\' AND is_active = 1 ORDER BY id');

/* ---------- calendar ---------- */
export const isHoliday = (d: string) => !!get('SELECT 1 FROM holidays WHERE date = ? AND kind != \'optional\'', d);
export const isWeekend = (d: string) => config.weekend.includes(dow(d));
export const isWorkingDay = (d: string) => !isWeekend(d) && !isHoliday(d);
export function workingDays(start: string, end: string): number {
  let n = 0;
  for (let d = start; d <= end; d = addDays(d, 1)) if (isWorkingDay(d)) n++;
  return n;
}
export function monthDays(ym: string): string[] {
  const [y, m] = ym.split('-').map(Number); const out: string[] = [];
  for (let d = new Date(Date.UTC(y, m - 1, 1)); d.getUTCMonth() === m - 1; d.setUTCDate(d.getUTCDate() + 1)) out.push(fmtD(d));
  return out;
}
export const thisYear = () => Number(today().slice(0, 4));

/* ---------- personal data (Confidential) ---------- */
export function personal(e: Row) {
  return { phone: decrypt(e.phone_enc, 'phone'), address: decrypt(e.address_enc, 'address'), dob: decrypt(e.dob_enc, 'dob'), emergency: decrypt(e.emergency_enc, 'emergency') };
}
export const encPersonal = (p: { phone?: string; address?: string; dob?: string; emergency?: string }) => ({
  phone_enc: encrypt(p.phone, 'phone'), address_enc: encrypt(p.address, 'address'), dob_enc: encrypt(p.dob, 'dob'), emergency_enc: encrypt(p.emergency, 'emergency'),
});

/* ---------- joiner / mover / leaver (A.5.16, A.5.18, A.6.5) ---------- */
export function jml(empId: number, kind: 'joiner' | 'mover' | 'leaver', detail: string, confirmed = false, by: number | null = null) {
  run('INSERT INTO jml_events (employee_id, kind, detail, created_at, status, confirmed_by, confirmed_at) VALUES (?,?,?,?,?,?,?)',
    empId, kind, detail, iso(), confirmed ? 'confirmed' : 'pending', confirmed ? by : null, confirmed ? iso() : null);
}

export interface NewEmployee {
  code?: string; first_name: string; last_name: string; email: string; designation: string; department: string; location?: string; employment_type?: string;
  join_date: string; manager_id?: number | null; role?: 'employee' | 'manager' | 'hr'; phone?: string; address?: string; dob?: string; emergency?: string;
}
export function nextEmpCode() {
  const m = get<{ n: number }>('SELECT COALESCE(MAX(CAST(SUBSTR(code, 4) AS INTEGER)), 0) n FROM employees')!.n;
  return 'UH-' + String(m + 1).padStart(4, '0');
}
/** Creates the employee with a temporary password (must change on first login). Returns id and the one-time password. */
/** With signIn false the person is on the records but has no password, so cannot sign in until HR gives access from their page. */
export function createEmployee(n: NewEmployee, actor: Actor, password?: string, signIn = true) {
  return tx(() => {
    const r = run(`INSERT INTO employees (code, first_name, last_name, email, designation, department, location, employment_type, join_date, manager_id, role, status, must_change_pw, created_at, phone_enc, address_enc, dob_enc, emergency_enc)
      VALUES (?,?,?,?,?,?,?,?,?,?,?, 'active', 1, ?, ?,?,?,?)`,
      n.code ?? nextEmpCode(), n.first_name, n.last_name, n.email.toLowerCase(), n.designation, n.department, n.location ?? 'Chennai', n.employment_type ?? 'Full-time', n.join_date, n.manager_id ?? null, n.role ?? 'employee', iso(),
      ...Object.values(encPersonal(n)));
    const temp = signIn ? password ?? generateTempPassword() : '';
    if (signIn) setPassword(r.id, temp, true);
    jml(r.id, 'joiner', `Account created with role ${n.role ?? 'employee'}; access to be provisioned per onboarding checklist`, false);
    audit(actor, 'employee.created', 'employee', r.id, { role: n.role ?? 'employee', department: n.department, sign_in: signIn });
    return { id: r.id, temp };
  });
}

/** Label of the "when was the work done" field, by task category. */
export const doneDateLabel = (category: string) => (category === 'Compliance' ? 'Date compliance done' : category === 'Access' ? 'Date access given' : 'Date completed');
/** The earliest date work can be recorded for a checklist: the day it was anchored or started, whichever is earlier. */
export const checklistStart = (c: { anchor_date: string; created_at: string }) => (c.anchor_date < c.created_at.slice(0, 10) ? c.anchor_date : c.created_at.slice(0, 10));
/** Error message for a "date done" value, or null if acceptable: a real date, not in the future, not before the checklist started. */
export function doneDateError(c: { anchor_date: string; created_at: string }, d: string): string | null {
  if (!isDate(d)) return 'Enter a valid date.';
  if (d > today()) return 'The date cannot be in the future.';
  const start = checklistStart(c); if (d < start) return `The date cannot be before the checklist started (${start}).`;
  return null;
}

/** Cancels an open checklist (for example one started on the wrong person). Returns an error message, or null. The employee record is not changed. */
export function cancelChecklist(caseId: number, reason: string, actor: Actor | any): string | null {
  const c = get<any>('SELECT * FROM checklist_cases WHERE id = ?', caseId); if (!c) return 'Checklist not found.';
  if (!reason.trim()) return 'A reason is required to cancel a checklist.';
  if (c.status !== 'open') return 'Only an open checklist can be cancelled.';
  run("UPDATE checklist_cases SET status = 'cancelled' WHERE id = ?", caseId);
  const closed = closeOpenTasks(caseId, reason);
  audit(actor, 'checklist.cancelled', 'checklist_case', caseId, { employee: c.employee_id, kind: c.kind, reason: reason.trim(), tasks_closed: closed });
  return null;
}
/** Marks every still-pending task of a (cancelled) checklist as skipped, so none can show up as outstanding work. Returns how many. */
export function closeOpenTasks(caseId: number, reason: string): number {
  return run("UPDATE checklist_tasks SET status = 'skipped', completed_at = ?, note = ? WHERE case_id = ? AND status = 'pending'", iso(), ('Checklist cancelled: ' + reason.trim()).slice(0, 200), caseId).changes;
}

/** Instantiate a checklist for an employee from a template. Offsets are relative to anchor (join date / last working day). */
export function startChecklist(empId: number, templateId: number, anchor: string, actor: Actor, hrOwner: number | null) {
  const tpl = get('SELECT * FROM checklist_templates WHERE id = ?', templateId);
  if (!tpl) throw new Error('template not found');
  const emp = get('SELECT * FROM employees WHERE id = ?', empId)!;
  return tx(() => {
    const c = run('INSERT INTO checklist_cases (employee_id, template_id, kind, anchor_date, status, started_by, created_at) VALUES (?,?,?,?,?,?,?)', empId, templateId, tpl.kind, anchor, 'open', actor.id, iso());
    const fallbackHr = hrOwner ?? hrUsers()[0]?.id ?? null;
    for (const t of all('SELECT * FROM template_tasks WHERE template_id = ? ORDER BY sort, id', templateId)) {
      const assignee = t.owner_role === 'Employee' ? empId : t.owner_role === 'Manager' ? (emp.manager_id ?? fallbackHr) : fallbackHr;
      run('INSERT INTO checklist_tasks (case_id, title, description, category, owner_role, assignee_id, due_date, required, sort) VALUES (?,?,?,?,?,?,?,?,?)',
        c.id, t.title, t.description, t.category, t.owner_role, assignee, addDays(anchor, t.due_offset_days), t.required, t.sort);
    }
    audit(actor, 'checklist.started', 'checklist_case', c.id, { employee: empId, template: tpl.name });
    return c.id;
  });
}
export function maybeCompleteCase(caseId: number) {
  const open = get<{ n: number }>('SELECT COUNT(*) n FROM checklist_tasks WHERE case_id = ? AND required = 1 AND status = \'pending\'', caseId)!.n;
  const c = get('SELECT * FROM checklist_cases WHERE id = ?', caseId);
  if (c && c.status === 'open' && open === 0) {
    run('UPDATE checklist_cases SET status = \'complete\', completed_at = ? WHERE id = ?', iso(), caseId);
    audit(SYSTEM, 'checklist.completed', 'checklist_case', caseId);
  }
}

/** Leaver: disable account, kill sessions, record JML event (A.5.18, A.6.5). Idempotent. */
export function deactivateEmployee(empId: number, actor: Actor, reason: string) {
  const e = get('SELECT * FROM employees WHERE id = ?', empId);
  if (!e || e.status === 'left') return false;
  tx(() => {
    run('UPDATE employees SET status = \'left\', is_active = 0, left_at = ?, mfa_enabled = 0, mfa_secret_enc = NULL WHERE id = ?', today(), empId);
    revokeSessions(empId);
    run('DELETE FROM recovery_codes WHERE employee_id = ?', empId);
    // direct reports lose their manager link; HR must reassign
    const reports = all('SELECT id FROM employees WHERE manager_id = ? AND status != \'left\'', empId);
    if (reports.length) { run('UPDATE employees SET manager_id = ? WHERE manager_id = ? AND status != \'left\'', e.manager_id, empId); jml(empId, 'mover', `${reports.length} direct report(s) reassigned to leaver's manager; confirm reporting lines`); }
    jml(empId, 'leaver', `Access disabled (${reason}); confirm return of assets and removal from third-party systems`);
    run('UPDATE checklist_cases SET status = \'cancelled\' WHERE employee_id = ? AND kind = \'onboarding\' AND status = \'open\'', empId);
  });
  audit(actor, 'employee.deactivated', 'employee', empId, reason);
  return true;
}
/** Daily job (also run on HR dashboard load): leavers whose last working day has passed lose access. */
export function processLeavers(actor: Actor = SYSTEM) {
  let n = 0;
  for (const e of all('SELECT id FROM employees WHERE status = \'notice\' AND last_working_day IS NOT NULL AND last_working_day < ?', today())) if (deactivateEmployee(e.id, actor, 'last working day passed')) n++;
  return n;
}

export { secureDeleteFile };

/* ---------- CSV export with formula-injection protection ---------- */
const csvCell = (v: unknown) => { let s = v === null || v === undefined ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
export const toCsv = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
