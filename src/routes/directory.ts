import { Router } from 'express';
import ExcelJS from 'exceljs';
import { config } from '../config.ts';
import { profileExtras } from './hrops.ts';
import { orgHistory, orgLatest } from './orgversions.ts';
import { identityCard } from './emailimport.ts';
import { all, get, run, tx } from '../db.ts';
import { audit, changes } from '../audit.ts';
import { can, canSeePersonal, isHR, isManagerOf } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, B, oneOf, body, idParam } from '../http.ts';
import { html, raw, table, form, input, select, checkbox, button, statusBadge, classBadge, fmtDate, opts, esc } from '../views.ts';
import { fullName, empOptions, personal, encPersonal, createEmployee, startChecklist, jml, deactivateEmployee, activeEmployees, nextEmpCode, PII_FIELDS } from '../lib.ts';
import { bgvExport } from './bgv.ts';
import { joiningSheets } from './setupsheets.ts';
import { setPassword, generateTempPassword, revokeSessions } from '../auth.ts';
import { today, isDate } from '../clock.ts';
import type { Role } from '../types.ts';

export const directoryRouter = Router();
const ROLES: Role[] = ['employee', 'manager', 'hr'];
const EMP_TYPES = ['Full-time', 'Part-time', 'Contract', 'Intern', 'Consultant'] as const;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const qs = (query: any) => new URLSearchParams(Object.entries(query).filter(([, v]) => typeof v === 'string' && v) as [string, string][]).toString().replace(/^(?=.)/, '?');
/** The directory rows for the current search / filters (leavers only when HR asks for them). */
function directoryRows(u: any, query: any, teamOnly = false) {
  const q = S(query.q, 80), dept = S(query.dept, 80), loc = S(query.loc, 80); const showLeft = isHR(u) && query.status === 'all';
  const where: string[] = [showLeft ? '1=1' : "e.status != 'left'"]; const p: any[] = [];
  if (q) { where.push("(e.first_name || ' ' || e.last_name LIKE ? ESCAPE '\\' OR e.email LIKE ? ESCAPE '\\' OR e.code LIKE ? ESCAPE '\\' OR e.designation LIKE ? ESCAPE '\\')"); const l = '%' + q.replace(/[%_\\]/g, '\\$&') + '%'; p.push(l, l, l, l); }
  if (dept) { where.push('e.department = ?'); p.push(dept); }
  if (loc) { where.push('e.location = ?'); p.push(loc); }
  if (teamOnly) { where.push('e.manager_id = ?'); p.push(u.id); }
  const rows = all(`SELECT e.*, m.first_name mf, m.last_name ml FROM employees e LEFT JOIN employees m ON m.id = e.manager_id WHERE ${where.join(' AND ')} ORDER BY e.first_name, e.last_name`, ...p);
  return { rows, q, dept, loc, showLeft };
}
directoryRouter.get('/directory', needPerm('dir.view'), (req, res) => {
  const u = req.user!; const { rows, q, dept, loc } = directoryRows(u, req.query);
  const depts = all('SELECT DISTINCT department d FROM employees ORDER BY d').map((r) => [r.d, r.d] as [string, string]);
  const locs = all('SELECT DISTINCT location d FROM employees ORDER BY d').map((r) => [r.d, r.d] as [string, string]);
  res.send(render(req, 'Employee directory', html`
  <form method="get" action="/directory" class="filters">${input('q', 'Search', q, { hint: 'name, email, code, designation' })}${select('dept', 'Department', depts, dept, { blank: 'All' })}${select('loc', 'Location', locs, loc, { blank: 'All' })}
  ${isHR(u) ? select('status', 'Include', [['all', 'Including leavers']], req.query.status ?? '', { blank: 'Current staff' }) : ''}${button('Filter')}</form>
  ${!isHR(u) && can(u, 'team.view') && get("SELECT 1 FROM employees WHERE manager_id = ? AND status != 'left'", u.id) ? html`<p><a class="btn" href="/directory/export.xlsx${qs(req.query)}">Download my team's list (Excel)</a></p>` : ''}
  ${isHR(u) ? html`<p><a class="btn primary" href="/directory/new">Add employee (joiner)</a> <a class="btn" href="/directory/export.xlsx${qs(req.query)}">Download Excel</a> <a class="btn" href="/directory/import-employees">Add employees from Excel</a></p>` : ''}
  ${table(['Code', 'Name', 'Designation', 'Department', 'Location', 'Reports to', 'Status'], rows.map((e) => [e.code, html`<a href="/directory/${e.id}">${fullName(e)}</a>`, e.designation, e.department, e.location, e.mf ? `${e.mf} ${e.ml}` : '—', statusBadge(e.status)]), { empty: 'No employees match.' })}
  <p class="muted small">${rows.length} result(s). Directory shows Internal-classified fields only; personal data is visible to the employee and HR.</p>`));
});

/** Excel copy of the directory as filtered on screen. Work details only (the Internal-classified fields), never personal data. HR: everyone; a manager: their direct reports; the download is audited. */
const safeCell = (v: unknown) => { const t = v == null ? '' : String(v); return /^[=+\-@\t\r]/.test(t) ? "'" + t : t; }; // a cell can never start a spreadsheet formula
directoryRouter.get('/directory/export.xlsx', needPerm('team.view'), async (req, res) => {
  const u = req.user!; const team = !isHR(u); // HR: everyone shown; a manager: only their direct reports
  const { rows, q, dept, loc, showLeft } = directoryRows(u, req.query, team);
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Employee directory', { views: [{ state: 'frozen', ySplit: 1 }] });
  const cols: Array<[string, number, (e: any) => unknown]> = [['Employee code', 14, (e) => e.code], ['Name', 26, (e) => fullName(e)], ['Work email', 32, (e) => e.email], ['Designation', 26, (e) => e.designation], ['Department', 20, (e) => e.department],
    ['Location', 14, (e) => e.location], ['Employment type', 16, (e) => e.employment_type], ['Date of joining', 15, (e) => e.join_date], ['Last working day', 16, (e) => e.last_working_day], ['Reports to', 24, (e) => (e.mf ? `${e.mf} ${e.ml}` : '')], ['Role in this app', 16, (e) => e.role], ['Status', 12, (e) => e.status]];
  ws.columns = cols.map(([h, w], i) => ({ header: h, key: `c${i}`, width: w }));
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }; ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF115E4D' } };
  for (const e of rows) ws.addRow(cols.map(([, , f]) => safeCell(f(e))));
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  const about = wb.addWorksheet('About'); about.columns = [{ width: 22 }, { width: 80 }];
  about.addRows([[team ? 'Scope' : 'Scope', team ? 'Your direct reports only.' : 'Everyone in the directory as filtered.'], ['Classification', 'Internal: work details only. No personal data (phone, address, date of birth, emergency contact) is included.'], ['Exported', new Date().toISOString()], ['Rows', rows.length],
    ['Filters', [q ? 'search' : '', dept ? `department ${dept}` : '', loc ? `location ${loc}` : '', showLeft ? 'including leavers' : 'current staff'].filter(Boolean).join(', ')], ['Handling', 'Share only with people who need it and delete the copy when done (Information Security Policy).']]);
  about.getColumn(1).font = { bold: true };
  audit(req, 'directory.exported', 'employee', null, { rows: rows.length, department: dept || null, location: loc || null, leavers_included: showLeft, search_used: !!q, scope: team ? 'team' : 'all' });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${team ? 'team' : 'employee'}-directory-${new Date().toISOString().slice(0, 10)}.xlsx"`, 'X-Content-Type-Options': 'nosniff' }).send(Buffer.from(await wb.xlsx.writeBuffer()));
});

directoryRouter.get('/directory/new', needPerm('employee.manage'), (req, res) => {
  const tpls = all("SELECT id, name FROM checklist_templates WHERE kind = 'onboarding' AND active = 1").map((t) => [t.id, t.name] as [number, string]);
  const managers = empOptions(activeEmployees().filter((e) => e.role !== 'employee' || true));
  res.send(render(req, 'Add employee (joiner)', html`<div class="card">${form(req.sess!.csrf, '/directory', html`<div class="grid2">
  ${input('first_name', 'First name', '', { required: true })}${input('last_name', 'Last name', '', { required: true })}${input('email', 'Work email', '', { type: 'email', required: true })}
  ${input('designation', 'Designation', '', { required: true })}${input('department', 'Department', '', { required: true })}${input('location', 'Location', 'Chennai')}
  ${select('employment_type', 'Employment type', opts(EMP_TYPES), 'Full-time')}${input('join_date', 'Join date', today(), { type: 'date', required: true })}
  ${select('manager_id', 'Reporting manager', managers, '', { blank: '— none —' })}${select('role', 'App role (least privilege: default employee)', opts(ROLES), 'employee')}
  ${select('template_id', 'Onboarding checklist', tpls, tpls[0]?.[0] ?? '', { blank: 'None' })}</div>
  <p>${checkbox('sign_in', 'Give sign-in access to this app now (creates a temporary password)')}</p>${button('Create employee', 'primary')}`)}
  <p class="muted small">Leave the box unticked to keep the record only: the person cannot sign in. Access can be given later from their page. Access to other systems is provisioned through the onboarding checklist.</p></div>`));
});

directoryRouter.post('/directory', needPerm('employee.manage'), (req, res) => {
  const b = body(req);
  const n = { first_name: S(b.first_name, 60), last_name: S(b.last_name, 60), email: S(b.email, 120).toLowerCase(), designation: S(b.designation, 80), department: S(b.department, 80), location: S(b.location, 60) || 'Chennai',
    employment_type: oneOf(b.employment_type, EMP_TYPES) ?? 'Full-time', join_date: S(b.join_date, 10), manager_id: I(b.manager_id), role: oneOf(b.role, ROLES) ?? 'employee' };
  if (!n.first_name || !n.last_name || !n.designation || !n.department || !EMAIL.test(n.email) || !isDate(n.join_date)) return back(req, res, '/directory/new', 'Please complete all required fields with valid values.', 'err');
  if (get('SELECT 1 FROM employees WHERE email = ?', n.email)) return back(req, res, '/directory/new', 'An employee with that email already exists.', 'err');
  if (n.manager_id && !get('SELECT 1 FROM employees WHERE id = ? AND status != \'left\'', n.manager_id)) return back(req, res, '/directory/new', 'Invalid manager.', 'err');
  const signIn = B(b.sign_in);
  const { id, temp } = createEmployee({ ...n, manager_id: n.manager_id }, { id: req.user!.id, label: `${req.user!.first_name} ${req.user!.last_name} <${req.user!.email}>`, ip: req.ip }, undefined, signIn);
  if (n.manager_id && n.role === 'employee') { /* employees keep least-privilege role; manager rights are granted explicitly */ }
  const tpl = I(b.template_id);
  let caseId: number | null = null;
  if (tpl) caseId = startChecklist(id, tpl, n.join_date, { id: req.user!.id, label: req.user!.email, ip: req.ip }, req.user!.id);
  res.send(render(req, 'Employee created', html`<div class="card"><p><b>${n.first_name} ${n.last_name}</b> (${n.email}) has been created.</p>
  ${signIn ? html`<p>One-time temporary password (shown only now): <code>${temp}</code></p><p class="muted small">Share through a secure channel. The employee must change it at first sign-in. Never email or chat it together with the username.</p>`
    : html`<p>No sign-in access was given, so they cannot use this app. When you are ready, open their profile and choose <b>Give sign-in access</b>.</p>`}
  <p><a class="btn" href="/directory/${id}">Open profile</a> ${caseId ? html`<a class="btn" href="/onboarding/cases/${caseId}">Open onboarding checklist</a>` : ''}</p></div>`, { classification: 'Confidential' }));
});

directoryRouter.get('/directory/:id', needPerm('dir.view'), (req, res) => {
  const u = req.user!; const id = idParam(req);
  const e = get('SELECT e.*, m.first_name mf, m.last_name ml FROM employees e LEFT JOIN employees m ON m.id = e.manager_id WHERE e.id = ?', id);
  if (!e || (e.status === 'left' && !isHR(u))) return notFound(req, res);
  const showPersonal = canSeePersonal(u, id);
  if (showPersonal && u.id !== id) audit(req, 'employee.personal_viewed', 'employee', id);
  const p = showPersonal ? personal(e) : null;
  const reports = all("SELECT * FROM employees WHERE manager_id = ? AND status != 'left' ORDER BY first_name", id);
  const chain: any[] = []; { let cur = e.manager_id; const seen = new Set<number>(); while (cur && !seen.has(cur)) { seen.add(cur); const m = get('SELECT * FROM employees WHERE id = ?', cur); if (!m) break; chain.push(m); cur = m.manager_id; } }
  const skills = all('SELECT s.name, COALESCE(es.level, es.self_level) lv FROM employee_skills es JOIN skills s ON s.id = es.skill_id WHERE es.employee_id = ? ORDER BY lv DESC LIMIT 6', id);
  const trainings = get<{ n: number }>("SELECT COUNT(*) n FROM training_attendees WHERE employee_id = ? AND completion = 'completed'", id)!.n;
  const hr = isHR(u); const self = u.id === id;
  const editBasic = hr ? html`<div class="card"><h2>Edit employment details (HR)</h2>${form(req.sess!.csrf, `/directory/${id}/employment`, html`<div class="grid2">
    ${input('designation', 'Designation', e.designation, { required: true })}${input('department', 'Department', e.department, { required: true })}${input('location', 'Location', e.location)}
    ${select('employment_type', 'Employment type', opts(EMP_TYPES), e.employment_type)}
    ${select('manager_id', 'Reporting manager', empOptions(activeEmployees().filter((x) => x.id !== id)), e.manager_id ?? '', { blank: '— none —' })}
    ${select('role', 'App role', opts(ROLES), e.role)}</div>${button('Save', 'primary')}`)}
    <p class="muted small">Changing role, manager, department or designation raises a "mover" event that HR must confirm after adjusting access.</p></div>` : '';
  const editPersonal = showPersonal && e.status !== 'left' ? html`<div class="card"><h2>${self ? 'Update my contact details' : 'Edit personal details (HR)'}</h2>${form(req.sess!.csrf, `/directory/${id}/personal`, html`<div class="grid2">
    ${input('phone', 'Phone', p!.phone)}${input('dob', 'Date of birth', p!.dob, { type: 'date' })}${input('address', 'Home address', p!.address)}${input('emergency', 'Emergency contact', p!.emergency)}</div>${button('Save', 'primary')}`)}
    <p class="muted small">Stored encrypted. Only you and HR can see these fields.</p></div>` : '';
  const onboardingCard = isHR(u) || id === u.id || e.manager_id === u.id ? html`<div class="card"><h2>Onboarding</h2>${joiningSheets(u, e, false)}</div>` : '';
  const hrActions = hr && e.status !== 'left' ? html`<div class="card"><h2>HR actions</h2>
    <div class="actions">${form(req.sess!.csrf, `/directory/${id}/reset-password`, button(e.pw_hash ? 'Reset password' : 'Give sign-in access'), { cls: 'inline', confirm: e.pw_hash ? 'Generate a new temporary password and sign this user out?' : 'Create a temporary password so this person can sign in?' })}
    ${config.mfaEnabled ? form(req.sess!.csrf, `/directory/${id}/reset-mfa`, button('Reset MFA'), { cls: 'inline', confirm: 'Reset two-step verification for this user?' }) : ''}
    ${form(req.sess!.csrf, `/directory/${id}/unlock`, button('Unlock account'), { cls: 'inline' })}
    <a class="btn" href="/directory/${id}/export">Download personal-data export (JSON)</a>
    <a class="btn" href="/bgv/${id}">Background verification</a></div>
    ${self ? '' : html`<h3>Offboarding (leaver)</h3>${form(req.sess!.csrf, `/directory/${id}/offboard`, html`<div class="grid2">${input('last_working_day', 'Last working day', e.last_working_day ?? today(), { type: 'date', required: true })}
    ${select('template_id', 'Offboarding checklist', all("SELECT id, name FROM checklist_templates WHERE kind='offboarding' AND active=1").map((t) => [t.id, t.name] as [number, string]), '', { blank: 'None' })}</div>${button('Start offboarding', 'primary')}`)}
    ${form(req.sess!.csrf, `/directory/${id}/deactivate`, button('Revoke access now', 'danger'), { confirm: 'Immediately disable this account and end all sessions?' })}`}</div>` : '';
  res.send(render(req, fullName(e), html`
  <div class="card"><div class="split"><div><p class="lead">${e.designation} · ${e.department}</p>${statusBadge(e.status)} ${e.status === 'notice' ? html`<span class="muted">last working day ${fmtDate(e.last_working_day)}</span>` : ''}</div><div>${classBadge('Internal')}</div></div>
  <dl class="kv"><dt>Employee code</dt><dd>${e.code}</dd><dt>Work email</dt><dd>${e.email}</dd><dt>Location</dt><dd>${e.location}</dd><dt>Type</dt><dd>${e.employment_type}</dd><dt>Joined</dt><dd>${fmtDate(e.join_date)}</dd>
  <dt>Reports to</dt><dd>${e.manager_id ? html`<a href="/directory/${e.manager_id}">${e.mf} ${e.ml}</a>` : '—'}</dd>
  <dt>Reporting chain</dt><dd>${chain.length ? chain.map((m, i) => html`${i ? ' → ' : ''}<a href="/directory/${m.id}">${fullName(m)}</a>`) : '—'}</dd>
  <dt>App role</dt><dd>${e.role === 'hr' ? 'HR' : e.role}</dd>${hr ? html`<dt>Sign-in access</dt><dd>${e.pw_hash ? 'Given' : 'Not given'}</dd><dt>Last sign-in</dt><dd>${e.last_login_at ? e.last_login_at.slice(0, 16).replace('T', ' ') + ' UTC' : 'never'} ${config.mfaEnabled ? ` · MFA ${e.mfa_enabled ? 'on' : 'off'}` : ''}${e.locked_until && e.locked_until > new Date().toISOString() ? ' · LOCKED' : ''}</dd>` : ''}
  <dt>Top skills</dt><dd>${skills.length ? skills.map((s) => `${s.name} (${s.lv})`).join(', ') : '—'}</dd><dt>Trainings completed</dt><dd>${trainings}</dd></dl>
  ${reports.length ? html`<h3>Direct reports</h3><p>${reports.map((r) => html`<a class="chip" href="/directory/${r.id}">${fullName(r)}</a> `)}</p>` : ''}</div>
  ${p ? html`<div class="card"><h2>Personal details ${classBadge('Confidential')}</h2><dl class="kv"><dt>Phone</dt><dd>${p.phone || '—'}</dd><dt>Date of birth</dt><dd>${p.dob ? fmtDate(p.dob) : '—'}</dd><dt>Address</dt><dd>${p.address || '—'}</dd><dt>Emergency contact</dt><dd>${p.emergency || '—'}</dd></dl>${!self ? html`<p class="muted small">Your access to this record has been logged.</p>` : ''}</div>` : ''}
  ${profileExtras(req, id)}${onboardingCard}${editPersonal}${hr ? identityCard(req, e) : ''}${editBasic}${hrActions}`, { classification: p ? 'Confidential' : 'Internal' }));
});

function managerLoop(empId: number, newMgr: number | null): boolean {
  const seen = new Set<number>(); let cur = newMgr;
  while (cur) { if (cur === empId || seen.has(cur)) return true; seen.add(cur); cur = get<{ manager_id: number | null }>('SELECT manager_id FROM employees WHERE id = ?', cur)?.manager_id ?? null; }
  return false;
}
directoryRouter.post('/directory/:id/employment', needPerm('employee.manage'), (req, res) => {
  const id = idParam(req), u = req.user!, b = body(req); const e = get('SELECT * FROM employees WHERE id = ?', id);
  if (!e) return notFound(req, res);
  const n = { designation: S(b.designation, 80), department: S(b.department, 80), location: S(b.location, 60) || e.location, employment_type: oneOf(b.employment_type, EMP_TYPES) ?? e.employment_type, manager_id: I(b.manager_id), role: oneOf(b.role, ROLES) ?? e.role };
  if (!n.designation || !n.department) return back(req, res, `/directory/${id}`, 'Designation and department are required.', 'err');
  if (n.manager_id && (!get('SELECT 1 FROM employees WHERE id = ? AND status != \'left\'', n.manager_id) || managerLoop(id, n.manager_id))) return back(req, res, `/directory/${id}`, 'Invalid manager (unknown, or it would create a reporting loop).', 'err');
  if (n.role !== e.role && id === u.id) return back(req, res, `/directory/${id}`, 'You cannot change your own role (segregation of duties). Ask another HR user.', 'err');
  if (e.role === 'hr' && n.role !== 'hr' && get<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE role = 'hr' AND status != 'left' AND id != ?", id)!.n === 0) return back(req, res, `/directory/${id}`, 'At least one active HR user must remain.', 'err');
  const diff = changes(e, n);
  if (!Object.keys(diff).length) return back(req, res, `/directory/${id}`, 'No changes.');
  tx(() => {
    run('UPDATE employees SET designation=?, department=?, location=?, employment_type=?, manager_id=?, role=? WHERE id=?', n.designation, n.department, n.location, n.employment_type, n.manager_id, n.role, id);
    if (diff.role || diff.department || diff.designation || diff.manager_id) jml(id, 'mover', 'Changed: ' + Object.keys(diff).join(', ') + ' — review and adjust access rights to match the new role (least privilege)');
    if (diff.role) run('DELETE FROM sessions WHERE employee_id = ?', id); // force re-evaluation of privileges
  });
  audit(req, 'employee.updated', 'employee', id, diff);
  back(req, res, `/directory/${id}`, 'Employment details updated.' + (diff.role ? ' Role changed: user signed out.' : ''));
});
directoryRouter.post('/directory/:id/personal', (req, res) => {
  const id = idParam(req), u = req.user!;
  if (!canSeePersonal(u, id) || !can(u, 'profile.self')) return forbidden(req, res, 'personal data edit');
  const e = get('SELECT * FROM employees WHERE id = ?', id); if (!e || e.status === 'left') return notFound(req, res);
  const b = body(req); const old = personal(e);
  const n = { phone: S(b.phone, 30), address: S(b.address, 300), dob: isDate(S(b.dob, 10)) ? S(b.dob, 10) : '', emergency: S(b.emergency, 200) };
  const enc = encPersonal(n);
  run('UPDATE employees SET phone_enc=?, address_enc=?, dob_enc=?, emergency_enc=? WHERE id=?', enc.phone_enc, enc.address_enc, enc.dob_enc, enc.emergency_enc, id);
  audit(req, 'employee.personal_updated', 'employee', id, changes(old, n, [...PII_FIELDS]));
  back(req, res, `/directory/${id}`, 'Details saved.');
});

const hrOnly = (path: string, fn: (req: any, res: any, id: number, e: any) => void) =>
  directoryRouter.post(path, needPerm('employee.manage'), (req, res) => { const id = idParam(req); const e = get('SELECT * FROM employees WHERE id = ?', id); if (!e) return notFound(req, res); fn(req, res, id, e); });
hrOnly('/directory/:id/reset-password', (req, res, id, e) => {
  const t = generateTempPassword(); tx(() => { setPassword(id, t, true); revokeSessions(id); });
  audit(req, e.pw_hash ? 'auth.password_reset_by_hr' : 'auth.sign_in_granted', 'employee', id);
  res.send(render(req, 'Temporary password', html`<div class="card"><p>Temporary password for <b>${fullName(e)}</b> (shown once): <code>${t}</code></p><p class="muted small">They must change it at next sign-in. Share securely.</p><p><a class="btn" href="/directory/${id}">Back</a></p></div>`, { classification: 'Confidential' }));
});
hrOnly('/directory/:id/reset-mfa', (req, res, id) => {
  run('UPDATE employees SET mfa_enabled = 0, mfa_secret_enc = NULL WHERE id = ?', id); run('DELETE FROM recovery_codes WHERE employee_id = ?', id); revokeSessions(id);
  audit(req, 'auth.mfa_reset_by_hr', 'employee', id); back(req, res, `/directory/${id}`, 'MFA reset. The user must enrol again at next sign-in (if required for their role).');
});
hrOnly('/directory/:id/unlock', (req, res, id) => { run('UPDATE employees SET failed_attempts = 0, locked_until = NULL WHERE id = ?', id); audit(req, 'auth.unlocked_by_hr', 'employee', id); back(req, res, `/directory/${id}`, 'Account unlocked.'); });
hrOnly('/directory/:id/offboard', (req, res, id, e) => {
  if (id === req.user!.id) return back(req, res, `/directory/${id}`, 'You cannot offboard yourself.', 'err');
  const lwd = S(body(req).last_working_day, 10); if (!isDate(lwd)) return back(req, res, `/directory/${id}`, 'Enter a valid last working day.', 'err');
  if (e.role === 'hr' && get<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE role='hr' AND status='active' AND id != ?", id)!.n === 0) return back(req, res, `/directory/${id}`, 'At least one active HR user must remain.', 'err');
  run("UPDATE employees SET status = 'notice', last_working_day = ? WHERE id = ?", lwd, id);
  const tpl = I(body(req).template_id); let cid: number | null = null;
  if (tpl) cid = startChecklist(id, tpl, lwd, { id: req.user!.id, label: req.user!.email, ip: req.ip }, req.user!.id);
  jml(id, 'leaver', `Offboarding started; access will be removed after ${lwd}`);
  audit(req, 'employee.offboarding_started', 'employee', id, { last_working_day: lwd });
  back(req, res, cid ? `/onboarding/cases/${cid}` : `/directory/${id}`, 'Offboarding started. Access is revoked automatically after the last working day, or earlier with "Revoke access now".');
});
hrOnly('/directory/:id/deactivate', (req, res, id) => {
  if (id === req.user!.id) return back(req, res, `/directory/${id}`, 'You cannot revoke your own access.', 'err');
  const e = get('SELECT role FROM employees WHERE id = ?', id)!;
  if (e.role === 'hr' && get<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE role='hr' AND status != 'left' AND id != ?", id)!.n === 0) return back(req, res, `/directory/${id}`, 'At least one active HR user must remain.', 'err');
  deactivateEmployee(id, { id: req.user!.id, label: req.user!.email, ip: req.ip }, 'revoked by HR');
  back(req, res, `/directory/${id}`, 'Access revoked; sessions ended.');
});
directoryRouter.get('/directory/:id/export', needPerm('employee.manage'), (req, res) => {
  const id = idParam(req); const e = get('SELECT * FROM employees WHERE id = ?', id); if (!e) return notFound(req, res);
  const strip = ({ pw_hash, mfa_secret_enc, phone_enc, address_enc, dob_enc, emergency_enc, ...rest }: any) => rest; void strip;
  const { pw_hash, mfa_secret_enc, phone_enc, address_enc, dob_enc, emergency_enc, failed_attempts, locked_until, ...profile } = e as any; void pw_hash; void mfa_secret_enc; void phone_enc; void address_enc; void dob_enc; void emergency_enc; void failed_attempts; void locked_until;
  const data = { exported_at: new Date().toISOString(), profile, personal: personal(e),
    leave_requests: all('SELECT * FROM leave_requests WHERE employee_id = ?', id), attendance: all('SELECT * FROM attendance WHERE employee_id = ?', id),
    appraisals: all('SELECT * FROM appraisals WHERE employee_id = ?', id), training: all('SELECT * FROM training_attendees WHERE employee_id = ?', id),
    skills: all('SELECT * FROM employee_skills WHERE employee_id = ?', id), acknowledgements: all('SELECT * FROM acknowledgements WHERE employee_id = ?', id),
    checklists: all<any>('SELECT id, kind, anchor_date, status, created_at, completed_at FROM checklist_cases WHERE employee_id = ?', id).map((c) => ({ ...c, tasks: all<any>('SELECT id, title, category, owner_role, due_date, status, done_on, completed_at, note FROM checklist_tasks WHERE case_id = ? ORDER BY sort, id', c.id).map(({ id: _tid, ...tk }) => tk) })),
    joining_setup_sheets: all<any>('SELECT item, status, done_on, data, updated_at FROM employee_setup WHERE employee_id = ? ORDER BY item', id).map((r) => { let details: unknown = {}; try { details = JSON.parse(r.data); } catch { /* unreadable */ } return { item: r.item, status: r.status, date_access_given: r.done_on, details, updated_at: r.updated_at }; }),
    background_verification: bgvExport(id) };
  audit(req, 'employee.data_exported', 'employee', id, 'data-subject access export');
  if (data.background_verification) audit(req, 'bgv.exported', 'bgv', id, 'included in personal-data export');
  res.set({ 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="employee-${e.code}-export.json"` }).send(JSON.stringify(data, null, 2));
});

/* ---------- org chart ---------- */
directoryRouter.get('/org', needPerm('org.view'), (req, res) => {
  res.send(render(req, 'Organisation chart', html`<p class="muted">The company's organisation chart is issued in numbered versions. The latest version is shown below; earlier versions are kept under Details.</p>${orgLatest()}${orgHistory(req)}`));
});
void esc; void raw; void isManagerOf; void nextEmpCode;
