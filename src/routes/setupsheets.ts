/* Joining set-up sheets: BGV, Email access, Unmaze app access, Basecamp access, Dropbox access and System access.
   Each of the five access items has one sheet PER EMPLOYEE (table employee_setup), independent of onboarding checklists: HR can record it for anyone,
   including people who joined long ago, with its own status (not recorded / pending / done / not applicable) and the date access was given.
   When the person has an onboarding checklist, the matching task is linked to the same sheet: a task action updates the sheet automatically, and a sheet
   change is offered to HR as "make the task match" (never applied silently), so there is one set of facts, not two.
   Which clients a person can reach in the Unmaze app, Basecamp and Dropbox is NOT typed here: Client Operations records it
   (access matrix) and the three sheets show all of it, per person. Until another date is entered, access is taken as given on the joining
   date, and an untouched sheet of these three reads as done on that date. Details typed on these sheets before that are kept, not shown.
   The sheets hold work-account details only: NEVER passwords or one-time codes. Visible to HR, the employee, their manager and the task assignee;
   edited by HR only. The audit log records which fields changed (not their values) and the old and new status and date. */
import { Router } from 'express';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { isHR, can } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, oneOf, body, idParam } from '../http.ts';
import { html, raw, form, table, button, badge, statusBadge, fmtDate, fmtTs } from '../views.ts';
import { fullName, doneDateLabel, checklistStart, doneDateError, maybeCompleteCase, defaultAccessDate } from '../lib.ts';
import { today, iso, isDate } from '../clock.ts';
import { bgvStatusOf, bgvRef } from './bgv.ts';
import type { Raw } from '../views.ts';

export const setupRouter = Router();

/* Field kinds: email = picked from the employee directory; account = text that starts as the person's work email; date = a date picker. */
type Field = { key: string; label: string; kind: 'text' | 'area' | 'select' | 'email' | 'account' | 'date'; options?: string[]; max?: number };
interface Def { key: string; label: string; match: RegExp; fields: Field[]; summary: string[]; dateLabel?: string }
const REMARKS: Field = { key: 'remarks', label: 'Remarks', kind: 'area', max: 400 };
const REQUESTED: Field = { key: 'request_date', label: 'Email request date', kind: 'date' };
const ACCOUNT: Field = { key: 'account', label: 'Account (email) invited', kind: 'account', max: 120 };
export const SETUP: Def[] = [
  { key: 'bgv', label: 'BGV', match: /^bgv/i, fields: [], summary: [] },
  { key: 'email', label: 'Email access', match: /^e-?mail/i, summary: ['address'], fields: [
    { key: 'address', label: 'Email address created', kind: 'email', max: 120 }, { key: 'mfa', label: 'Two-step verification switched on', kind: 'select', options: ['Yes', 'No'] }, REMARKS] },
  { key: 'unmaze', label: 'Unmaze app access', match: /^unmaze/i, summary: ['account'], fields: [REQUESTED, { ...ACCOUNT, label: 'Account / user name' }, REMARKS] },
  { key: 'basecamp', label: 'Basecamp access', match: /^basecamp/i, summary: ['account'], fields: [REQUESTED, ACCOUNT, REMARKS] },
  { key: 'dropbox', label: 'Dropbox access', match: /^dropbox/i, summary: ['account', 'permission'], fields: [
    REQUESTED, ACCOUNT, { key: 'permission', label: 'Permission', kind: 'select', options: ['Restricted', 'Admin'] }, REMARKS] },
  { key: 'system', label: 'System access', match: /^system/i, summary: ['remarks'], dateLabel: 'Configuration date', fields: [REMARKS] },
];
export const dateLabelOf = (d: Def): string => d.dateLabel ?? doneDateLabel('Access');
/** What a field starts with before anything is saved: the person's work email, for the email and account fields. */
export const defaultOf = (f: Field, emp: any): string => (f.kind === 'email' || f.kind === 'account' ? emp.email ?? '' : '');
export const directoryEmails = (): string[] => all<any>("SELECT email FROM employees WHERE status != 'left' AND is_active = 1 ORDER BY email COLLATE NOCASE").map((e) => e.email);
/* ---------- client access, from Client Operations ---------- */
/** The sheets whose client access is recorded in the access matrix; the matrix system has the same key. */
export const fromOps = (key: string): boolean => key === 'unmaze' || key === 'basecamp' || key === 'dropbox';
export interface ClientAccess { name: string; value: string; given: string | null; exited: boolean; open: boolean }
/** Every client and project the person has access to in one system, as Client Operations holds it. */
export const opsAccess = (empId: number, key: string): ClientAccess[] => {
  const joined = defaultAccessDate(get<any>('SELECT join_date FROM employees WHERE id = ?', empId)?.join_date);
  return all<any>(`SELECT COALESCE(c.name, r.item) AS name, v.value, v.given, c.status FROM ops_access_cell v
  JOIN ops_access_row r ON r.id = v.row_id JOIN ops_access_col k ON k.id = v.col_id LEFT JOIN clients c ON c.id = r.client_id
  WHERE r.system = ? AND k.employee_id = ? AND (v.value = 'Y' OR v.value LIKE 'Level%') ORDER BY name COLLATE NOCASE`, key, empId)
  .map((x) => ({ name: x.name, value: x.value, given: x.given ?? joined, exited: x.status === 'Exit', open: !x.status || x.status === 'Existing' || x.status === 'New' }));
};
/** "Client (Level 5, 04 Jan 2027)", the level for the Unmaze app only. */
export const accessText = (x: ClientAccess): string => { const extra = [x.value === 'Y' ? '' : x.value, x.given ? fmtDate(x.given) : ''].filter(Boolean); return extra.length ? `${x.name} (${extra.join(', ')})` : x.name; };
export const setupDef = (title: string): Def | undefined => SETUP.find((d) => d.match.test(String(title).trim()));
/** The grouped items only exist on onboarding checklists. */
export const setupKindOf = (t: { title: string }, c: { kind: string }): Def | undefined => (c.kind === 'onboarding' ? setupDef(t.title) : undefined);

/* ---------- state of one person's sheet ---------- */
export type SheetStatus = 'not_recorded' | 'pending' | 'done' | 'not_applicable';
export const STATUS_LABEL: Record<SheetStatus, string> = { not_recorded: 'Not recorded', pending: 'Pending', done: 'Done', not_applicable: 'Not applicable' };
export const SAVED_STATUS = ['pending', 'done', 'not_applicable'] as const;
const sbadge = (s: SheetStatus): Raw => badge(STATUS_LABEL[s], s === 'done' ? 'ok' : s === 'pending' ? 'warn' : 'muted');
const TASK_TO_SHEET: Record<string, SheetStatus> = { done: 'done', pending: 'pending', skipped: 'not_applicable' };
export const SHEET_TO_TASK: Record<string, string> = { done: 'done', pending: 'pending', not_applicable: 'skipped' };

/** The person's current onboarding checklist (the latest one that is not cancelled), if any. */
export const linkedCase = (empId: number) => get<any>("SELECT * FROM checklist_cases WHERE employee_id = ? AND kind = 'onboarding' AND status != 'cancelled' ORDER BY id DESC LIMIT 1", empId);
export const itemTask = (caseId: number, key: string) => all<any>('SELECT * FROM checklist_tasks WHERE case_id = ? ORDER BY sort, id', caseId).find((t) => setupDef(t.title)?.key === key);
export interface Eff { byDefault?: boolean; empId: number; status: SheetStatus; done_on: string | null; data: Record<string, string>; row: any | null; case: any | null; task: any | null }
/** What is actually recorded. With no saved sheet, the linked checklist task (if any) shows through until the sheet is first saved. */
export function savedState(empId: number, key: string): Eff {
  const row = get<any>('SELECT * FROM employee_setup WHERE employee_id = ? AND item = ?', empId, key);
  const c = linkedCase(empId) ?? null; const task = c ? itemTask(c.id, key) ?? null : null;
  let data: Record<string, string> = {}; try { data = row ? JSON.parse(row.data) : {}; } catch { /* unreadable details are shown as empty */ }
  if (row) return { empId, status: row.status, done_on: row.done_on ?? null, data, row, case: c, task };
  if (task) return { empId, status: TASK_TO_SHEET[task.status] ?? 'pending', done_on: task.status === 'done' ? task.done_on ?? null : null, data, row: null, case: c, task };
  return { empId, status: 'not_recorded', done_on: null, data, row: null, case: c, task: null };
}
/** What the sheet shows: what is recorded, and for the Unmaze app, Basecamp and Dropbox sheets of current employees the joining-date default.
    A pending or not-applicable sheet or task is left as it is. */
export function sheetState(empId: number, key: string): Eff {
  const s = savedState(empId, key); if (!fromOps(key)) return s;
  const joined = defaultAccessDate(get<any>("SELECT join_date FROM employees WHERE id = ? AND status != 'left'", empId)?.join_date);
  if (!joined) return s;
  if (s.status === 'not_recorded') return { ...s, status: 'done', done_on: joined, byDefault: true };
  return s.status === 'done' && !s.done_on ? { ...s, done_on: joined } : s;
}
/** True when a saved sheet and its linked task disagree on status or date. */
export const mismatch = (s: Eff): boolean => !!(s.row && s.task && (s.task.status !== SHEET_TO_TASK[s.status] || (s.status === 'done' && !!s.row.done_on && s.task.done_on !== s.row.done_on)));
export const summaryOf = (d: Def, s: Eff): string => {
  if (d.key === 'bgv') return '';
  const parts = d.summary.map((k) => s.data[k]).filter(Boolean);
  if (fromOps(d.key)) { const list = opsAccess(s.empId, d.key); if (list.length) parts.push(list.map(accessText).join('; ')); }
  return parts.length ? parts.join(' · ') : fromOps(d.key) ? 'No client access recorded' : 'Not filled in yet';
};
/** One-line summary of an item for an employee: the BGV status, or what the sheet records. */
export function setupSummary(t: any, c: any): string {
  const d = setupKindOf(t, c); if (!d) return '';
  return d.key === 'bgv' ? bgvStatusOf(c.employee_id).label : summaryOf(d, sheetState(c.employee_id, d.key));
}
export function setupProgress(caseId: number): { done: number; total: number } {
  const tasks = all<any>('SELECT title, status FROM checklist_tasks WHERE case_id = ?', caseId).filter((t) => setupDef(t.title));
  return { done: tasks.filter((t) => t.status !== 'pending').length, total: tasks.length };
}

/* ---------- who may see and edit ---------- */
/** People whose sheets the viewer may list: HR every current employee; a manager their direct reports and themself; anyone else only themself. */
function listFor(u: any): any[] {
  if (isHR(u)) return all<any>("SELECT * FROM employees WHERE status != 'left' AND is_active = 1 ORDER BY first_name, last_name");
  return all<any>("SELECT * FROM employees WHERE status != 'left' AND is_active = 1 AND (id = ? OR manager_id = ?) ORDER BY first_name, last_name", u.id, u.id);
}
const mayView = (u: any, emp: any, key: string): boolean => isHR(u) || emp.id === u.id || emp.manager_id === u.id
  || all<any>("SELECT t.title FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id WHERE c.employee_id = ? AND c.kind = 'onboarding' AND t.assignee_id = ?", emp.id, u.id).some((t) => setupDef(t.title)?.key === key);

/** True when a value looks like a password or a one-time code, which these sheets must never hold ("password: ...", "otp 123456", a bare 4 to 8 digit code). */
export function looksSecret(key: string, v: string): boolean {
  if (/\b(pass(word|wd|code|phrase)?|pwd|otp|one[- ]?time (code|password|pin)|verification code|secret|api[- ]?key|token)\b\s*(is|[:=\-])/i.test(v)) return true;
  return /^\d{4,8}$/.test(v.trim());
}
const fld = (f: Field, v: string, off: boolean): Raw => {
  const name = `f_${f.key}`; const dis = off ? raw('disabled') : '';
  if (f.kind === 'select' || f.kind === 'email') {
    const opts = f.kind === 'select' ? f.options! : directoryEmails(); const all_ = v && !opts.includes(v) ? [v, ...opts] : opts;
    return html`<label class="f"><span>${f.label}</span><select name="${name}" ${dis}><option value="">— select —</option>${all_.map((o) => html`<option ${o === v ? raw('selected') : ''}>${o}</option>`)}</select></label>`;
  }
  if (f.kind === 'date') return html`<label class="f"><span>${f.label}</span><input type="date" name="${name}" value="${v}" max="${today()}" ${dis}></label>`;
  if (f.kind === 'area') return html`<label class="f"><span>${f.label}</span><textarea name="${name}" rows="2" maxlength="${f.max ?? 300}" ${dis}>${v}</textarea></label>`;
  return html`<label class="f"><span>${f.label}</span><input name="${name}" value="${v}" maxlength="${f.max ?? 120}" autocomplete="off" ${dis}></label>`;
};
function context(req: any, res: any) {
  const u = req.user!; const d = SETUP.find((x) => x.key === req.params.key); const emp = get<any>('SELECT * FROM employees WHERE id = ?', idParam(req, 'eid'));
  if (!d || !emp) { notFound(req, res); return null; }
  if (d.key === 'bgv') { if (isHR(u) || emp.id === u.id) res.redirect(`/bgv/${emp.id}`); else forbidden(req, res, 'background verification'); return null; }
  if (!mayView(u, emp, d.key)) { forbidden(req, res, 'set-up sheet not visible'); return null; }
  return { u, d, emp, hr: isHR(u) };
}

/** All of one person's client access in one system, as a table. Those who run Client Operations can open a client from it. */
function accessCard(u: any, emp: any, d: Def): Raw {
  const list = opsAccess(emp.id, d.key), level = d.key === 'unmaze', edit = can(u, 'ops.manage');
  return html`<div class="card"><h2>Client access <small class="muted">${list.length}</small></h2>
  ${table(['Client / project', ...(level ? ['Level'] : []), 'Access given on'], list.map((x) => [
    html`${edit && x.open ? html`<a href="/ops/access?system=${d.key}&client=${encodeURIComponent(x.name)}">${x.name}</a>` : x.name}${x.exited ? html` ${badge('exited', 'bad')}` : ''}`,
    ...(level ? [x.value] : []), x.given ? fmtDate(x.given) : 'not recorded']), { empty: 'No client access recorded in Client Operations.' })}
  <p class="muted small">From Client Operations → Access matrix, where it is given and removed.${edit ? html` <a href="/ops/access?system=${d.key}">Open the access matrix</a>` : ''}</p></div>`;
}

/* ---------- old task-based links keep working ---------- */
setupRouter.get('/onboarding/tasks/:id/sheet', needPerm('tasks.own'), (req, res) => {
  const t = get<any>('SELECT * FROM checklist_tasks WHERE id = ?', idParam(req)); if (!t) return notFound(req, res);
  const c = get<any>('SELECT * FROM checklist_cases WHERE id = ?', t.case_id)!; const d = setupKindOf(t, c); if (!d) return notFound(req, res);
  res.redirect(`/onboarding/sheets/${d.key}/${c.employee_id}`);
});

/* ---------- one person's sheet ---------- */
setupRouter.get('/onboarding/sheets/:key/:eid', needPerm('tasks.own'), (req, res) => {
  const x = context(req, res); if (!x) return; const { d, emp, hr } = x; const s = sheetState(emp.id, d.key);
  const meta = s.row ? get<any>('SELECT e.first_name, e.last_name FROM employees e WHERE e.id = ?', s.row.updated_by) : null;
  const shown = !!(s.row || s.task || s.byDefault);
  const statusOpts = [...(shown ? [] : [['', '— not recorded —'] as [string, string]]), ...SAVED_STATUS.map((k) => [k, STATUS_LABEL[k]] as [string, string])];
  const off = !hr; const t = s.task; const c = s.case;
  const taskLine = t ? html`<p>Onboarding checklist task <a href="/onboarding/cases/${c.id}"><b>${t.title}</b></a>: ${statusBadge(t.status)}${t.status === 'done' ? ` on ${t.done_on ? fmtDate(t.done_on) : 'a date not recorded'}` : ''}.</p>` : html`<p class="muted small">${fullName(emp)} has no onboarding checklist. The sheet works on its own; if a checklist is started later its task will show this sheet.</p>`;
  const offer = hr && t && mismatch(s) && c.status === 'open' ? html`<div class="card notice"><h2>The checklist task does not match this sheet</h2><p>The sheet says <b>${STATUS_LABEL[s.status]}</b>${s.status === 'done' && s.done_on ? ` on ${fmtDate(s.done_on)}` : ''}; the task is <b>${t.status}</b>${t.status === 'done' && t.done_on ? ` (${fmtDate(t.done_on)})` : ''}. Nothing changes until you confirm.</p>
    ${form(req.sess!.csrf, `/onboarding/sheets/${d.key}/${emp.id}/match-task`, html`${s.status === 'done' ? html`<label class="inl"><span>${dateLabelOf(d)}</span><input type="date" name="done_on" value="${s.done_on ?? ''}" min="${checklistStart(c)}" max="${today()}" required></label>` : ''}${button('Make the task match this sheet', 'ok')}`, { confirm: 'Update the onboarding checklist task to match this sheet?' })}</div>` : '';
  res.send(render(req, `${d.label}: ${fullName(emp)}`, html`
  <div class="card"><p>${sbadge(s.status)}${s.status === 'done' ? ` · ${dateLabelOf(d)}: ${s.done_on ? fmtDate(s.done_on) : 'not recorded'}` : ''} · <a href="/directory/${emp.id}">Employee profile</a> · <a href="/onboarding/sheets/${d.key}">All ${d.label} sheets</a></p>
  <dl class="refline"><div><dt>Employee code</dt><dd>${emp.code}</dd></div><div><dt>Name</dt><dd>${fullName(emp)}</dd></div><div><dt>Joining date</dt><dd>${fmtDate(emp.join_date)}</dd></div>
  ${hr || emp.id === x.u.id ? html`<div><dt>BGV status</dt><dd><a href="/bgv/${emp.id}">${bgvRef(emp.id)}</a></dd></div>` : ''}</dl>${taskLine}</div>
  ${offer}
  ${fromOps(d.key) ? accessCard(x.u, emp, d) : ''}
  <div class="card"><h2>${d.label} details</h2>
  ${form(req.sess!.csrf, `/onboarding/sheets/${d.key}/${emp.id}`, html`<div class="grid2"><label class="f"><span>Status</span><select name="status" ${off ? raw('disabled') : ''}>${statusOpts.map(([k, l]) => html`<option value="${k}" ${k === (shown ? s.status : '') ? raw('selected') : ''}>${l}</option>`)}</select></label>
    ${d.fields.filter((f) => f.key === 'request_date').map((f) => fld(f, s.data[f.key] ?? '', off))}
    <label class="f"><span>${dateLabelOf(d)}</span><input type="date" name="done_on" value="${s.done_on ?? ''}" min="${emp.join_date}" max="${today()}" ${off ? raw('disabled') : ''}></label></div>
    <div class="grid2">${d.fields.filter((f) => f.key !== 'request_date').map((f) => fld(f, s.data[f.key] || defaultOf(f, emp), off))}</div>
    ${hr ? button('Save', 'primary') : ''}`)}
  <p class="muted small">Record work-account details only. Never type a password or a one-time code here. The date cannot be in the future or before the joining date (${fmtDate(emp.join_date)}); HR can back-date and change it later, and every change is logged. ${fromOps(d.key) ? 'Until another date is entered, access is taken as given on the joining date. ' : ''}${s.row ? html`Last saved ${fmtTs(s.row.updated_at)}${meta ? ` by ${meta.first_name} ${meta.last_name}` : ''}.` : 'Nothing saved yet.'}${hr ? '' : ' You can view this sheet; Only HR fills it in.'}</p></div>`));
});

setupRouter.post('/onboarding/sheets/:key/:eid', needPerm('onboarding.manage'), (req, res) => {
  const x = context(req, res); if (!x) return; const { d, emp, u } = x; const page = `/onboarding/sheets/${d.key}/${emp.id}`; const b = body(req); const cur = savedState(emp.id, d.key);
  const nu: Record<string, string> = {};
  for (const f of d.fields) {
    const v = b[`f_${f.key}`];
    if (f.kind === 'select') nu[f.key] = oneOf(S(v, 40), f.options as readonly string[]) ?? '';
    else if (f.kind === 'email') { const x = S(v, 120); nu[f.key] = x === (cur.data[f.key] ?? '') || directoryEmails().includes(x) ? x : ''; }
    else if (f.kind === 'date') { const x = S(v, 10); if (x && (!isDate(x) || x > today())) return back(req, res, page, `${f.label}: enter a valid date, not in the future. Nothing was saved.`, 'err'); nu[f.key] = x; }
    else nu[f.key] = S(v, f.max ?? 300);
  }
  const secret = d.fields.find((f) => (f.kind === 'text' || f.kind === 'area') && nu[f.key] && looksSecret(f.key, nu[f.key])); if (secret) return back(req, res, page, `"${secret.label}" looks like a password or a one-time code. Never record those here; nothing was saved.`, 'err');
  const fields = d.fields.filter((f) => (cur.data[f.key] ?? '') !== nu[f.key]).map((f) => f.key);
  const chosen = oneOf(S(b.status, 20), SAVED_STATUS); const status: SheetStatus = chosen ?? (cur.status !== 'not_recorded' ? cur.status : fields.length ? 'pending' : 'not_recorded');
  const dateRaw = S(b.done_on, 10); let done_on: string | null = null;
  if (status === 'done' && dateRaw) { if (!isDate(dateRaw)) return back(req, res, page, 'Enter a valid date.', 'err'); if (dateRaw > today()) return back(req, res, page, 'The date cannot be in the future.', 'err');
    if (emp.join_date && dateRaw < emp.join_date) return back(req, res, page, `The date cannot be before the employee's joining date (${emp.join_date}).`, 'err'); done_on = dateRaw; }
  const changes: Record<string, { old: unknown; new: unknown }> = {};
  if (status !== cur.status) changes.status = { old: cur.status, new: status }; if (status === 'done' && done_on !== cur.done_on || cur.done_on && status !== 'done') changes.done_on = { old: cur.done_on, new: done_on };
  // the email / account fields arrive pre-filled: saving a sheet nobody has touched records nothing
  const onlyDefaults = !cur.row && !chosen && fields.every((k) => nu[k] === defaultOf(d.fields.find((f) => f.key === k)!, emp));
  if (status === 'not_recorded' || onlyDefaults || (!fields.length && !Object.keys(changes).length)) return back(req, res, page, 'Nothing was changed.');
  tx(() => { run('INSERT INTO employee_setup (employee_id, item, status, done_on, data, updated_by, updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(employee_id, item) DO UPDATE SET status = excluded.status, done_on = excluded.done_on, data = excluded.data, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
      emp.id, d.key, status, done_on, JSON.stringify({ ...cur.data, ...nu }), u.id, iso()); // details no longer asked here are kept
    audit(req, 'setup.sheet_saved', 'employee', emp.id, { item: d.key, fields_changed: fields, ...changes }); });
  back(req, res, page, 'Saved.');
});

/** Brings the person's linked onboarding task in line with their saved sheet. Returns an error message, or { changed } (false when it already matched). Callers are HR-only and have confirmed. */
export function matchTask(actor: any, emp: any, key: string, dateGiven = ''): { error?: string; changed?: boolean } {
  const s = sheetState(emp.id, key); const u = actor.user;
  if (!s.row || !s.task || !s.case || s.case.status !== 'open') return { error: 'There is no open checklist task to update.' };
  const t = s.task; const target = SHEET_TO_TASK[s.status]; let on: string | null = null; let doneOn = s.done_on;
  if (s.status === 'done') { on = dateGiven || s.done_on || ''; const e = doneDateError(s.case, on); if (e) return { error: e }; doneOn = on; }
  if (t.status === target && (target !== 'done' || t.done_on === on)) return { changed: false };
  tx(() => {
    if (target === 'done') run("UPDATE checklist_tasks SET status = 'done', completed_by = ?, completed_at = ?, done_on = ? WHERE id = ?", u.id, iso(), on, t.id);
    else if (target === 'pending') run("UPDATE checklist_tasks SET status = 'pending', completed_by = NULL, completed_at = NULL, done_on = NULL WHERE id = ?", t.id);
    else run("UPDATE checklist_tasks SET status = 'skipped', completed_by = ?, completed_at = ?, done_on = NULL, note = COALESCE(note, 'Not applicable (recorded on the set-up sheet)') WHERE id = ?", u.id, iso(), t.id);
    if (s.status === 'done' && doneOn !== s.done_on) run('UPDATE employee_setup SET done_on = ?, updated_by = ?, updated_at = ? WHERE employee_id = ? AND item = ?', doneOn, u.id, iso(), emp.id, key);
    maybeCompleteCase(s.case.id);
    audit(actor, 'setup.task_matched', 'checklist_task', t.id, { case: s.case.id, item: key, status: { old: t.status, new: target }, done_on: { old: t.done_on ?? null, new: doneOn ?? null }, source: 'setup_sheet' }); });
  return { changed: true };
}
/** HR confirms: bring the linked checklist task in line with the sheet (never done automatically). */
setupRouter.post('/onboarding/sheets/:key/:eid/match-task', needPerm('onboarding.manage'), (req, res) => {
  const x = context(req, res); if (!x) return; const { d, emp } = x; const page = `/onboarding/sheets/${d.key}/${emp.id}`;
  const r = matchTask(req, emp, d.key, S(body(req).done_on, 10)); if (r.error) return back(req, res, page, r.error, 'err');
  back(req, res, page, r.changed ? 'The checklist task now matches the sheet.' : 'The task already matches.');
});

/** Called after a checklist task changes (done, reopened, skipped, date edited): the person's sheet follows it, so the two never disagree. Only the person's current checklist is linked. */
export function syncSheetFromTask(taskId: number, actor: any): void {
  const t = get<any>('SELECT * FROM checklist_tasks WHERE id = ?', taskId); if (!t) return;
  const c = get<any>('SELECT * FROM checklist_cases WHERE id = ?', t.case_id); if (!c) return; const d = setupKindOf(t, c); if (!d || d.key === 'bgv') return;
  const cur = linkedCase(c.employee_id); if (!cur || cur.id !== c.id) return;
  const status = TASK_TO_SHEET[t.status]; if (!status) return; const done_on = status === 'done' ? t.done_on ?? null : null;
  const row = get<any>('SELECT * FROM employee_setup WHERE employee_id = ? AND item = ?', c.employee_id, d.key);
  if (row && row.status === status && (row.done_on ?? null) === done_on) return;
  const by = actor?.user?.id ?? null;
  run('INSERT INTO employee_setup (employee_id, item, status, done_on, data, updated_by, updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(employee_id, item) DO UPDATE SET status = excluded.status, done_on = excluded.done_on, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
    c.employee_id, d.key, status, done_on, '{}', by, iso());
  audit(actor, 'setup.status_synced', 'employee', c.employee_id, { item: d.key, task: t.id, source: 'checklist_task', status: { old: row?.status ?? 'not_recorded', new: status }, done_on: { old: row?.done_on ?? null, new: done_on } });
}

/** One cell per grouped item for the checklist list on the Onboarding tab: the sheet's status linked to the person's sheet (BGV: its own status). Managers see no BGV information. */
export function setupCells(c: any, u: any): Raw[] {
  return SETUP.map((d) => {
    if (c.kind !== 'onboarding') return html`<span class="muted">—</span>`;
    if (d.key === 'bgv') { if (!(isHR(u) || c.employee_id === u.id)) return html`<span class="muted">—</span>`; return html`<a href="/bgv/${c.employee_id}">${bgvRef(c.employee_id)}</a>`; }
    const s = sheetState(c.employee_id, d.key);
    return html`<a href="/onboarding/sheets/${d.key}/${c.employee_id}">${s.status === 'not_recorded' ? 'Open sheet' : 'View sheet'}</a><br>${sbadge(s.status)}`;
  });
}

/* ---------- the list of input sheets on the Onboarding tab, and the page behind each ---------- */
/** The six input sheets, one below the other, each a link. */
export function sheetsCard(u: any): Raw {
  return html`<div class="card"><h2>Joining set-up sheets</h2><p class="muted small">Open a sheet to see ${isHR(u) ? 'every employee' : 'the people you may see'}, whether or not they have an onboarding checklist; click a person to fill in or view their sheet.</p>
  <ol class="sheetlist">${SETUP.map((d) => {
    const href = d.key === 'bgv' ? (isHR(u) ? '/bgv' : `/bgv/${u.id}`) : `/onboarding/sheets/${d.key}`;
    return html`<li><a href="${href}"><b>${d.label}</b></a></li>`; })}</ol>
  ${isHR(u) ? html`<p><a class="btn" href="/onboarding/setup.xlsx">Download template / current data (Excel)</a> <a class="btn" href="/onboarding/setup/import">Upload Excel</a></p>` : ''}</div>`;
}
setupRouter.get('/onboarding/sheets/:key', needPerm('tasks.own'), (req, res) => {
  const u = req.user!; const d = SETUP.find((x) => x.key === req.params.key); if (!d) return notFound(req, res);
  if (d.key === 'bgv') return res.redirect(isHR(u) ? '/bgv' : `/bgv/${u.id}`);
  const people = listFor(u); const states = people.map((e) => ({ e, s: sheetState(e.id, d.key) }));
  const n = (k: SheetStatus) => states.filter((x) => x.s.status === k).length;
  const rows = states.map(({ e, s }) => [html`<a href="/onboarding/sheets/${d.key}/${e.id}">${fullName(e)}</a>`, fmtDate(s.case?.anchor_date ?? e.join_date), sbadge(s.status), s.status === 'done' ? (s.done_on ? fmtDate(s.done_on) : 'not recorded') : '—', fromOps(d.key) ? accessList(d, e.id, s) : summaryOf(d, s), html`<a href="/onboarding/sheets/${d.key}/${e.id}">${isHR(u) ? 'Open sheet' : 'View sheet'}</a>`]);
  res.send(render(req, d.label, html`<div class="card"><p><a href="/onboarding">Back to Onboarding &amp; tasks</a>${isHR(u) ? html` · <a class="btn" href="/onboarding/setup.xlsx?item=${d.key}">Download this sheet (Excel)</a> <a class="btn" href="/onboarding/setup/import">Upload Excel</a>` : ''}</p>
  <p>${(['done', 'pending', 'not_applicable', 'not_recorded'] as SheetStatus[]).map((k) => html`<span class="badge muted">${STATUS_LABEL[k]}: ${n(k)}</span> `)}</p>
  ${fromOps(d.key) ? html`<p class="muted small">Client access is shown as recorded in Client Operations → Access matrix.</p>` : ''}
  ${table(['Employee', 'Joining date', 'Status', dateLabelOf(d), fromOps(d.key) ? 'Client access' : 'Recorded', ''], rows, { empty: 'No employees to show.' })}
    <p class="muted small">${isHR(u) ? 'Only HR fills in the sheets. Every current employee is listed, with or without an onboarding checklist.' : 'You can view the sheets of the people you are allowed to see.'}</p></div>`));
});

/** For the list page: the account, then every client on its own line. */
function accessList(d: Def, empId: number, s: Eff): Raw {
  const list = opsAccess(empId, d.key), own = d.summary.map((k) => s.data[k]).filter(Boolean).join(' · ');
  return html`${own ? html`<div>${own}</div>` : ''}${list.length ? html`<ul class="accesslist">${list.map((x) => html`<li>${accessText(x)}</li>`)}</ul>` : html`<span class="muted">No client access recorded</span>`}`;
}

/* ---------- employee picker on the Onboarding tab ---------- */
/** People this viewer may pick: HR everyone active, a manager their direct reports; others have no picker. */
const pickable = (u: any) => (isHR(u) ? all<any>("SELECT * FROM employees WHERE status != 'left' AND is_active = 1 ORDER BY first_name, last_name") : all<any>("SELECT * FROM employees WHERE manager_id = ? AND status != 'left' AND is_active = 1 ORDER BY first_name, last_name", u.id));
export const pickedEmployee = (u: any, q: unknown): number | null => { const id = Number(q); return Number.isInteger(id) && id > 0 && pickable(u).some((e) => e.id === id) ? id : null; };
/** One person's six joining sheets one below the other, each a link (BGV is shown to HR and the person only). Works with or without an onboarding checklist. The caller has already checked the viewer may see this person. */
export function joiningSheets(u: any, emp: any, withHeading = true): Raw {
  const rows = SETUP.map((d, i) => {
    if (d.key === 'bgv') { if (!(isHR(u) || emp.id === u.id)) return [i + 1, d.label, '—', '—', html`<span class="muted">not shown to managers</span>`, '']; const s = bgvRef(emp.id);
      return [i + 1, html`<a href="/bgv/${emp.id}"><b>${d.label}</b></a>`, badge(s, s === 'Done' ? 'ok' : s === 'Pending' ? 'warn' : 'muted'), '—', bgvStatusOf(emp.id).label, html`<a href="/bgv/${emp.id}">${isHR(u) ? 'Open BGV' : 'Open'}</a>`]; }
    const s = sheetState(emp.id, d.key); const href = `/onboarding/sheets/${d.key}/${emp.id}`;
    return [i + 1, html`<a href="${href}"><b>${d.label}</b></a>`, sbadge(s.status), s.status === 'done' ? (s.done_on ? fmtDate(s.done_on) : 'not recorded') : '—', summaryOf(d, s), html`<a href="${href}">${isHR(u) ? 'Open sheet' : 'View sheet'}</a>`]; });
  const c = linkedCase(emp.id);
  return html`${withHeading ? html`<h3>${fullName(emp)}: joining set-up</h3>` : ''}${table(['#', 'Sheet', 'Status', 'Date access given', 'Recorded', ''], rows)}${c ? html`<p><a href="/onboarding/cases/${c.id}">Open the onboarding checklist</a></p>` : ''}`;
}
/** A drop-down of people and, once one is chosen, that person's six joining sheets one below the other. */
export function employeePicker(u: any, selected: number | null): Raw {
  const people = pickable(u); if (!people.length) return html``;
  const emp = selected ? people.find((e) => e.id === selected) : null;
  return html`<div class="card"><h2>Employee</h2>
  <form method="get" action="/onboarding" class="inline"><label class="f"><span>Pick an employee to see all their joining sheets</span><select name="employee"><option value="">— everyone —</option>${people.map((e) => html`<option value="${e.id}" ${e.id === selected ? raw('selected') : ''}>${fullName(e)} (${e.code})</option>`)}</select></label> ${button('Show', 'primary')}${selected ? html` <a class="btn" href="/onboarding">Show everyone</a>` : ''}</form>
  ${emp ? joiningSheets(u, emp) : ''}</div>`;
}
