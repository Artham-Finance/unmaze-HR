/* HR: add several new employees at once from an Excel sheet. Download the template, fill it, upload it, check the preview, confirm.
   The same rules as the single "Add employee" form apply (re-checked on confirm), with one extra: the HR role cannot be granted here. */
import { Router } from 'express';
import ExcelJS from 'exceljs';
import { all, get, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { needPerm, render, back, S, I, B, body } from '../http.ts';
import { html, table, form, select, checkbox, button, opts } from '../views.ts';
import { fullName, createEmployee, startChecklist } from '../lib.ts';
import { validateUpload } from '../uploads.ts';
import { isDate, iso } from '../clock.ts';

export const employeeImportRouter = Router();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMP_TYPES = ['Full-time', 'Part-time', 'Contract', 'Intern', 'Consultant'] as const;
const BULK_ROLES = ['employee', 'manager'] as const; // hr is deliberately not allowed in bulk (privilege grant needs a deliberate, individual action)
const MAX_ROWS = 100;
const HEADERS = ['First name', 'Last name', 'Work email', 'Designation', 'Department', 'Location', 'Employment type', 'Joining date', 'Reporting manager', 'App role'];

export type NewRow = { line: number; first_name: string; last_name: string; email: string; designation: string; department: string; location: string; employment_type: string; join_date: string; manager: string; role: string };
export type Checked = NewRow & { errors: string[]; notes: string[]; manager_id: number | null };

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function toIsoDate(v: unknown): string {
  if (v instanceof Date && !isNaN(+v)) return v.toISOString().slice(0, 10);
  const s = String(v ?? '').trim(); if (!s) return '';
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/.exec(s); if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; // day first
  m = /^(\d{1,2})[ \-]([A-Za-z]{3})[a-z]*[ \-,]*(\d{4})$/.exec(s); if (m && MONTHS.includes(m[2].toLowerCase())) return `${m[3]}-${String(MONTHS.indexOf(m[2].toLowerCase()) + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return s; // left as is; fails the date check with a clear message
}
const cellText = (v: unknown): string => { if (v == null) return ''; const o = v as any; if (v instanceof Date) return toIsoDate(v); return typeof v === 'object' ? String(o.text ?? o.result ?? (o.richText ? o.richText.map((r: any) => r.text).join('') : '')).trim() : String(v).trim(); };

async function readSheet(buf: Buffer): Promise<{ rows: NewRow[]; problem?: string }> {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf as any); } catch { return { rows: [], problem: 'That file could not be read as an Excel (.xlsx) workbook.' }; }
  const ws = wb.getWorksheet('New employees') ?? wb.worksheets.find((w) => w.state === 'visible'); if (!ws) return { rows: [], problem: 'The workbook has no sheet.' };
  const col: Record<string, number> = {};
  ws.getRow(1).eachCell((c, i) => {
    const h = cellText(c.value).toLowerCase().replace(/\s+/g, ' ');
    if (h === 'first name') col.first_name = i; else if (h === 'last name' || h === 'surname') col.last_name = i; else if (/^(work )?e-?mail/.test(h)) col.email = i; else if (h === 'designation') col.designation = i;
    else if (h === 'department' || h === 'team') col.department = i; else if (h === 'location') col.location = i; else if (h === 'employment type' || h === 'type') col.employment_type = i;
    else if (/^(joining|join) date/.test(h)) col.join_date = i; else if (/^(reporting )?manager/.test(h)) col.manager = i; else if (h === 'app role' || h === 'role') col.role = i;
  });
  const missing = (['first_name', 'last_name', 'email', 'designation', 'department', 'join_date'] as const).filter((k) => !col[k]);
  if (missing.length) return { rows: [], problem: `The first row must have these column headings: ${HEADERS.join(', ')}. Missing: ${missing.join(', ')}. Use the template.` };
  const rows: NewRow[] = [];
  ws.eachRow((row, n) => {
    if (n === 1) return; const g = (k: string) => (col[k] ? cellText(row.getCell(col[k]).value) : '');
    const r: NewRow = { line: n, first_name: g('first_name'), last_name: g('last_name'), email: g('email').toLowerCase(), designation: g('designation'), department: g('department'), location: g('location'), employment_type: g('employment_type'),
      join_date: col.join_date ? toIsoDate(row.getCell(col.join_date).value) : '', manager: g('manager'), role: g('role').toLowerCase() };
    if (Object.entries(r).some(([k, v]) => k !== 'line' && v)) rows.push(r);
  });
  if (rows.length > MAX_ROWS) return { rows: [], problem: `At most ${MAX_ROWS} people per upload (this file has ${rows.length}).` };
  return { rows };
}

const norm = (s: string) => s.toLowerCase().replace(/[.\-_]/g, ' ').replace(/\s+/g, ' ').trim();
export function checkRows(rows: NewRow[]): Checked[] {
  const emps = all<any>('SELECT * FROM employees'); const active = emps.filter((e) => e.status !== 'left');
  const seen = new Map<string, number>(); for (const r of rows) if (r.email) seen.set(r.email, (seen.get(r.email) ?? 0) + 1);
  return rows.map((r) => {
    const errors: string[] = [], notes: string[] = [];
    if (!r.first_name || !r.last_name) errors.push('First and last name are required');
    if (!EMAIL.test(r.email)) errors.push(r.email ? 'Work email is not valid' : 'Work email is required');
    else if (emps.some((e) => e.email.toLowerCase() === r.email)) errors.push('This email already belongs to someone in the directory');
    else if ((seen.get(r.email) ?? 0) > 1) errors.push('This email appears more than once in the sheet');
    if (!r.designation) errors.push('Designation is required'); if (!r.department) errors.push('Department is required');
    if (!isDate(r.join_date)) errors.push(`Joining date "${r.join_date || ''}" is not a valid date`);
    const type = EMP_TYPES.find((t) => t.toLowerCase() === (r.employment_type || 'Full-time').toLowerCase()); if (!type) errors.push(`Employment type must be one of ${EMP_TYPES.join(', ')}`);
    const role = (BULK_ROLES as readonly string[]).includes(r.role || 'employee') ? (r.role || 'employee') : null;
    if (!role) errors.push(r.role === 'hr' ? 'The HR role cannot be granted in a bulk upload; set it on the person\'s page' : 'App role must be employee or manager');
    let manager_id: number | null = null;
    if (r.manager) { const n = norm(r.manager); const m = active.filter((e) => norm(fullName(e)) === n); const f = m.length ? m : active.filter((e) => norm(e.first_name) === n);
      if (f.length === 1) manager_id = f[0].id; else errors.push(f.length ? `"${r.manager}" matches more than one person; use the full name` : `Reporting manager "${r.manager}" was not found among current staff`); }
    if (emps.some((e) => norm(fullName(e)) === norm(`${r.first_name} ${r.last_name}`))) notes.push('A person with this name is already in the directory');
    return { ...r, employment_type: type ?? r.employment_type, role: role ?? r.role, errors, notes, manager_id };
  });
}

const resultTable = (rs: Checked[]) => table(['Line', 'Name', 'Email', 'Designation · Department', 'Joins', 'Manager', 'Result'], rs.map((r) => [r.line, `${r.first_name} ${r.last_name}`.trim() || '—', r.email || '—', `${r.designation || '—'} · ${r.department || '—'}`, r.join_date || '—', r.manager || '—',
  r.errors.length ? html`<span class="badge bad">skipped</span> <span class="muted small">${r.errors.join('; ')}</span>` : html`<span class="badge ok">ready</span>${r.notes.length ? html` <span class="muted small">${r.notes.join('; ')}</span>` : ''}`]));

employeeImportRouter.get('/directory/import-employees/template.xlsx', needPerm('employee.manage'), async (req, res) => {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('New employees', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = HEADERS.map((h, i) => ({ header: h, key: `c${i}`, width: [16, 16, 30, 24, 18, 14, 16, 16, 24, 12][i] }));
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }; ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF115E4D' } };
  for (let r = 2; r <= 101; r++) {
    ws.getCell(`G${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${EMP_TYPES.join(',')}"`] };
    ws.getCell(`J${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${BULK_ROLES.join(',')}"`] };
    ws.getCell(`H${r}`).numFmt = 'dd-mmm-yyyy';
  }
  const n = wb.addWorksheet('How to fill');
  [['Column', 'What to enter'], ['First name, Last name', 'Required.'], ['Work email', 'Required. Their sign-in name. Must not already be in the directory.'], ['Designation, Department', 'Required (for example Associate, Venus).'], ['Location', 'Optional. Defaults to Chennai.'],
    ['Employment type', `Optional. One of: ${EMP_TYPES.join(', ')}. Defaults to Full-time.`], ['Joining date', 'Required. A date such as 01-Jul-2026 or 2026-07-01.'], ['Reporting manager', 'Optional. Full name (or first name if unique) of a current employee.'],
    ['App role', 'Optional. employee (default) or manager. The HR role cannot be set here.'], ['', ''], ['Up to 100 people per upload. Fill the "New employees" sheet from row 2 and keep the heading row as it is.', '']].forEach((r) => n.addRow(r));
  n.getRow(1).font = { bold: true }; n.getColumn(1).width = 34; n.getColumn(2).width = 80;
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="new-employees-template.xlsx"' }).send(Buffer.from(await wb.xlsx.writeBuffer()));
});

employeeImportRouter.get('/directory/import-employees', needPerm('employee.manage'), (req, res) => {
  const tpls = all<any>("SELECT id, name FROM checklist_templates WHERE kind = 'onboarding' AND active = 1");
  res.send(render(req, 'Add employees from Excel', html`<div class="card"><ol><li><a class="btn" href="/directory/import-employees/template.xlsx">Download the Excel template</a></li><li>Fill one row per new person (the sheet "How to fill" explains each column).</li><li>Upload it below and check the preview. Nothing is created until you confirm.</li></ol>
  ${form(req.sess!.csrf, '/directory/import-employees/preview', html`<label class="f"><span>Excel file (.xlsx) <b class="req">*</b></span><input type="file" name="file" accept=".xlsx" required></label>
  ${select('template_id', 'Start an onboarding checklist for each new person (optional)', tpls.map((t) => [t.id, t.name] as [number, string]), '', { blank: '— none —' })}${button('Preview', 'primary')}`, { multipart: true })}
  <p class="muted small">Sign-in access is optional: you choose on the preview page. People are created with the role employee or manager only.</p></div>`));
});

employeeImportRouter.post('/directory/import-employees/preview', needPerm('employee.manage'), async (req, res) => {
  const f = (req as any).file as Express.Multer.File | undefined; const bad = f ? validateUpload(f) : 'Choose an Excel file.';
  if (bad || !f || !f.originalname.toLowerCase().endsWith('.xlsx')) return back(req, res, '/directory/import-employees', bad ?? 'Please upload an .xlsx file.', 'err');
  const { rows, problem } = await readSheet(f.buffer); if (problem) return back(req, res, '/directory/import-employees', problem, 'err');
  if (!rows.length) return back(req, res, '/directory/import-employees', 'The sheet has no people in it (data starts on row 2).', 'err');
  const checked = checkRows(rows); const ok = checked.filter((r) => !r.errors.length).length; const tpl = I(body(req).template_id);
  audit(req, 'employee.import_previewed', 'employee', 0, { rows: rows.length, ready: ok });
  res.send(render(req, 'Preview: add employees', html`<div class="card"><p><b>${ok}</b> ready to create, ${checked.length - ok} skipped. Nothing has been created yet.</p>${resultTable(checked)}
  ${ok ? form(req.sess!.csrf, '/directory/import-employees/apply', html`<input type="hidden" name="rows" value="${JSON.stringify(rows)}"><input type="hidden" name="template_id" value="${tpl ?? ''}"><p>${checkbox('sign_in', 'Give these people sign-in access to this app now (creates temporary passwords)')}</p><p class="muted small">Leave it unticked to add the records only: they cannot sign in until you give access from their page.</p>${button(`Create ${ok} employee(s)`, 'primary')}`, { confirm: `Create ${ok} employee record(s)?` }) : html`<p class="muted">Nothing can be created. Fix the sheet and upload it again.</p>`}
  <p><a href="/directory/import-employees">← Upload a different file</a></p></div>`, { classification: 'Confidential' }));
});

employeeImportRouter.post('/directory/import-employees/apply', needPerm('employee.manage'), (req, res) => {
  let rows: NewRow[] = []; try { rows = JSON.parse(S(body(req).rows, 150000)); if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw 0; } catch { return back(req, res, '/directory/import-employees', 'The upload could not be read. Please upload the file again.', 'err'); }
  rows = rows.map((r) => ({ line: Number(r.line) || 0, first_name: S(r.first_name, 60), last_name: S(r.last_name, 60), email: S(r.email, 120).toLowerCase(), designation: S(r.designation, 80), department: S(r.department, 80), location: S(r.location, 60),
    employment_type: S(r.employment_type, 20), join_date: S(r.join_date, 10), manager: S(r.manager, 120), role: S(r.role, 20).toLowerCase() }));
  const checked = checkRows(rows); const good = checked.filter((r) => !r.errors.length); const tpl = I(body(req).template_id); const u = req.user!;
  if (tpl && !get('SELECT 1 FROM checklist_templates WHERE id = ? AND kind = \'onboarding\' AND active = 1', tpl)) return back(req, res, '/directory/import-employees', 'Unknown onboarding checklist.', 'err');
  const actor = { id: u.id, label: `${u.first_name} ${u.last_name} <${u.email}>`, ip: req.ip };
  const made: Array<{ r: Checked; id: number; temp: string; code: string }> = []; const signIn = B(body(req).sign_in);
  tx(() => { for (const r of good) {
    const c = createEmployee({ first_name: r.first_name, last_name: r.last_name, email: r.email, designation: r.designation, department: r.department, location: r.location || 'Chennai', employment_type: r.employment_type, join_date: r.join_date, manager_id: r.manager_id, role: r.role as any }, actor, undefined, signIn);
    if (tpl) startChecklist(c.id, tpl, r.join_date, { id: u.id, label: u.email, ip: req.ip }, u.id);
    made.push({ r, ...c, code: get<any>('SELECT code FROM employees WHERE id = ?', c.id)!.code });
  } });
  audit(req, 'employee.import_created', 'employee', 0, { created: made.length, skipped: checked.length - made.length, onboarding_template: tpl ?? null, sign_in: signIn, at: iso() });
  res.send(render(req, 'Employees created', html`<div class="card"><p><b>${made.length}</b> employee(s) created${checked.length - made.length ? `; ${checked.length - made.length} skipped` : ''}.</p>
  ${table(['Code', 'Name', 'Work email', ...(signIn ? ['One-time temporary password'] : [])], made.map((m) => [m.code, html`<a href="/directory/${m.id}">${m.r.first_name} ${m.r.last_name}</a>`, m.r.email, ...(signIn ? [html`<code>${m.temp}</code>`] : [])]), { empty: 'No one was created.' })}
  <p class="muted small">${signIn ? 'These passwords are shown only now. Share each through a secure channel, never together with the username in one message. Each person must change theirs at first sign-in.' : 'No sign-in access was given: none of these people can use this app. When you are ready, open a person and choose Give sign-in access.'}</p><p><a class="btn" href="/directory">Back to the directory</a></p></div>`, { classification: 'Confidential' }));
});
void opts;
