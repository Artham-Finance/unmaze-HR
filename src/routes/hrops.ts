// Registers that come from the company's "Employee Database" workbook: HR record checklist, employee-file compliance, clients & staffing,
// conduct records, exits, job descriptions, IT escalation matrix, training feedback and plan, plus the profile card shown to HR.
import { Router } from 'express';
import { all, get, run, tx } from '../db.ts';
import { syncMatrixLevel } from '../opsimport.ts';
import { audit } from '../audit.ts';
import { can, isHR } from '../rbac.ts';
import { needPerm, render, back, S, I, oneOf, body } from '../http.ts';
import { html, table, form, input, select, textarea, button, statusBadge, fmtDate } from '../views.ts';
import { fullName, activeEmployees } from '../lib.ts';
import { today, isDate, iso, addMonths } from '../clock.ts';
import type { Request } from 'express';

export const hropsRouter = Router();
const n = (sql: string) => get<{ c: number }>(sql)!.c;
const nl2br = (t: unknown) => String(t ?? '').split('\n').map((l, i) => html`${i ? html`<br>` : ''}${l}`);

/* ---------- every sheet of the workbook and where it lives in the app ---------- */
const SHEETS: Array<[string, string, string, () => number]> = [
  ['Master Checklist', 'HR record checklist', '/hr-records', () => n('SELECT COUNT(*) c FROM hr_registers')],
  ['Emp List', 'Directory (profile, documents card)', '/directory', () => n("SELECT COUNT(*) c FROM employees")],
  ['BGV Check status', 'Employee file compliance', '/compliance', () => n('SELECT COUNT(*) c FROM employee_extra WHERE bgv_date IS NOT NULL OR bgv_signed IS NOT NULL')],
  ['Emp Induction Checklist', 'Onboarding & tasks (induction cases)', '/onboarding', () => n("SELECT COUNT(*) c FROM checklist_cases WHERE kind = 'onboarding'")],
  ['Recruitment Tracker', 'Clients & staffing', '/clients', () => n('SELECT COUNT(*) c FROM client_staff WHERE assigned = 1')],
  ['NDA Status', 'Employee file compliance', '/compliance', () => n('SELECT COUNT(*) c FROM employee_extra WHERE nda_prepared IS NOT NULL OR nda_emp_signed IS NOT NULL')],
  ['Exit Checklist status', 'Exits (offboarding cases)', '/exits', () => n("SELECT COUNT(*) c FROM checklist_cases WHERE kind = 'offboarding' AND status != 'cancelled'")],
  ['Exit Interview Analysis', 'Exits (interview analysis)', '/exits', () => n('SELECT COUNT(*) c FROM exit_analysis')],
  ['System Access (hidden)', 'Clients & staffing · tool access on profile', '/clients', () => n('SELECT COUNT(*) c FROM tool_access')],
  ['System access - new', 'Clients & staffing (access levels, teams)', '/clients', () => n('SELECT COUNT(*) c FROM client_staff WHERE access_level IS NOT NULL')],
  ['Training Tracker', 'Training (sessions, attendance) and training plan', '/training', () => n('SELECT COUNT(*) c FROM trainings')],
  ['Training Assessment Tracker', 'Training (assessment score per attendee)', '/training', () => n('SELECT COUNT(*) c FROM training_attendees WHERE score IS NOT NULL')],
  ['Emp training feedback tracker', 'Training feedback (status per attendee)', '/training/feedback', () => n('SELECT COUNT(*) c FROM training_feedback_status')],
  ['Form Responses 1', 'Training feedback (responses)', '/training/feedback', () => n('SELECT COUNT(*) c FROM training_feedback')],
  ['Disciplinary tracker', 'Conduct records', '/conduct', () => n("SELECT COUNT(*) c FROM conduct_reviews WHERE kind = 'disciplinary'") + n("SELECT COUNT(*) c FROM conduct_records WHERE kind = 'disciplinary'")],
  ['List of absconding emp', 'Conduct records', '/conduct', () => n("SELECT COUNT(*) c FROM conduct_reviews WHERE kind = 'absconding'") + n("SELECT COUNT(*) c FROM conduct_records WHERE kind = 'absconding'")],
  ['Perf Assessment Tracker', 'Appraisals (cycle FY 2025-26)', '/appraisals', () => n('SELECT COUNT(*) c FROM appraisals')],
  ['Skill matrix', 'Skills (skill matrix)', '/skills', () => n('SELECT COUNT(*) c FROM employee_skills')],
  ['IT Escalation Matrix', 'ISMS · IT escalation matrix', '/isms/escalation', () => n('SELECT COUNT(*) c FROM escalation_matrix')],
  ['Job Description', 'Job descriptions', '/job-descriptions', () => n('SELECT COUNT(*) c FROM job_descriptions')],
];

const FREQ_MONTHS: Record<string, number> = { Monthly: 1, Quarterly: 3, Yearly: 12 };

hropsRouter.get('/hr-records', needPerm('hrops.manage'), (req, res) => {
  const rows = all('SELECT * FROM hr_registers ORDER BY sno');
  res.send(render(req, 'HR record checklist', html`
  <p class="muted">The register of HR records kept by the company (the workbook's "Master Checklist"). Marking a register as reviewed stamps today's date and moves the next-due date by its frequency.</p>
  <div class="card">${table(['#', 'Register', 'Where in the app', 'Last updated', 'Frequency', 'Next due', 'Comments', ''], rows.map((r) => [r.sno, r.name,
    r.module_path ? html`<a href="${r.module_path}">${r.module_path}</a>` : '—', fmtDate(r.last_updated), r.frequency ?? '—',
    FREQ_MONTHS[r.frequency] ? (r.next_due && r.next_due < today() ? html`<span class="badge bad">${fmtDate(r.next_due)} · overdue</span>` : fmtDate(r.next_due)) : (r.next_due && /^\d{4}-/.test(r.next_due) ? fmtDate(r.next_due) : (r.next_due ?? '—')),
    r.comments ?? '', FREQ_MONTHS[r.frequency] ? form(req.sess!.csrf, `/hr-records/${r.id}/reviewed`, button('Mark reviewed'), { cls: 'inline' }) : ''] ), { empty: 'No registers.' })}</div>
  <div class="card"><h2>Workbook to app mapping</h2><p class="muted">Every sheet of the company's Employee Database workbook and where its data now lives.</p>
  ${table(['Workbook sheet', 'App module', 'Records loaded'], SHEETS.map(([sheet, mod, href, count]) => [sheet, html`<a href="${href}">${mod}</a>`, count()]))}</div>`, { classification: 'Confidential' }));
});
hropsRouter.post('/hr-records/:id/reviewed', needPerm('hrops.manage'), (req, res) => {
  const r = get('SELECT * FROM hr_registers WHERE id = ?', Number(req.params.id)); if (!r) return back(req, res, '/hr-records', 'Not found.', 'err');
  const m = FREQ_MONTHS[r.frequency]; if (!m) return back(req, res, '/hr-records', 'This register is updated as and when events occur.', 'err');
  run('UPDATE hr_registers SET last_updated = ?, next_due = ? WHERE id = ?', today(), addMonths(today(), m), r.id);
  audit(req, 'hrops.register_reviewed', 'hr_register', r.id, { name: r.name }); back(req, res, '/hr-records', 'Marked as reviewed.');
});

/* ---------- employee-file compliance ---------- */
hropsRouter.get('/compliance', needPerm('hrops.manage'), (req, res) => {
  const emps = all(`SELECT e.*, x.team, x.bgv_date, x.bgv_prepared, x.bgv_signed, x.nda_prepared, x.nda_emp_signed, x.nda_witness_signed, x.nda_scanned
    FROM employees e LEFT JOIN employee_extra x ON x.employee_id = e.id WHERE e.status != 'left' ORDER BY e.first_name, e.last_name`);
  const docs = all('SELECT * FROM employee_docs');
  const ok = (v: unknown) => /^(done|yes|completed|available|prepared)$/i.test(String(v ?? '').trim());
  const yn = (v: unknown) => v == null ? html`<span class="muted">—</span>` : ok(v) ? html`<span class="badge ok">${v}</span>` : html`<span class="badge warn">${v}</span>`;
  res.send(render(req, 'Employee file compliance', html`
  <p class="muted">Background verification, NDA and personnel-file document status per employee (checklists only; the documents themselves are not stored here and ID numbers are never recorded).</p>
  <div class="card">${table(['Employee', 'Team', 'BGV date', 'BGV checklist', 'BGV signed', 'NDA prepared', 'NDA employee', 'NDA witness', 'NDA scanned', 'File documents'], emps.map((e) => {
    const mine = docs.filter((d) => d.employee_id === e.id), have = mine.filter((d) => ok(d.status)).length, gaps = mine.filter((d) => !ok(d.status) && !/^(na|not applicable)$/i.test(d.status));
    return [html`<a href="/directory/${e.id}">${fullName(e)}</a>`, e.team ?? e.department, fmtDate(e.bgv_date), yn(e.bgv_prepared), yn(e.bgv_signed), yn(e.nda_prepared), yn(e.nda_emp_signed), yn(e.nda_witness_signed), yn(e.nda_scanned),
      mine.length ? html`${have} available${gaps.length ? html` · <span class="muted">to follow: ${gaps.map((g) => g.doc).join(', ')}</span>` : ''}` : '—'];
  }), { empty: 'No employees.' })}</div>`, { classification: 'Confidential', wide: true }));
});

/* ---------- clients, staffing and system access ---------- */
hropsRouter.get('/clients', needPerm('clients.view'), (req, res) => {
  const clients = all('SELECT * FROM clients ORDER BY status = \'Exit\', name');
  const staff = all('SELECT s.*, e.first_name, e.last_name FROM client_staff s LEFT JOIN employees e ON e.id = s.employee_id');
  const teams = [...new Set(clients.map((c) => c.team ?? 'Unassigned'))].sort((a, b) => (a === 'Unassigned' ? 1 : b === 'Unassigned' ? -1 : a.localeCompare(b)));
  const roster = all("SELECT e.*, x.team FROM employees e LEFT JOIN employee_extra x ON x.employee_id = e.id WHERE e.status != 'left' ORDER BY e.first_name");
  const hr = isHR(req.user);
  res.send(render(req, 'Clients & staffing', html`
  <p class="muted">Which team serves which client, who is assigned (● = assigned in the recruitment tracker) and each person's access level on the client's Unmaze site (L1–L6).</p>
  ${can(req.user, 'ops.manage') ? html`<div class="card"><h2>Staff a client</h2>${form(req.sess!.csrf, '/clients/staff', html`<div class="grid2">
    ${select('client_id', 'Client', clients.filter((c) => c.status !== 'Exit').map((c) => [c.id, c.name] as [number, string]), I(req.query.client) ?? '', { blank: '—', required: true })}
    ${select('employee_id', 'Employee (from the directory)', activeEmployees().map((e) => [e.id, `${fullName(e)} · ${e.designation} · ${e.code}`] as [number, string]), '', { blank: '—', required: true })}
    ${select('level', 'Unmaze access level', [['none', 'No access'], ...[1, 2, 3, 4, 5, 6].map((n) => [String(n), `Level ${n}`] as [string, string])], '', { blank: 'Leave as it is' })}
    ${select('assigned', 'Assigned to the client', [['yes', 'Yes'], ['no', 'No']], '', { blank: 'Leave as it is' })}</div>${button('Save', 'primary')}`)}</div>` : ''}
  ${teams.map((t) => {
    const cs = clients.filter((c) => (c.team ?? 'Unassigned') === t);
    const cols = new Map<string, string>();
    for (const c of cs) for (const s of staff.filter((x) => x.client_id === c.id)) cols.set(s.employee_id ? 'e' + s.employee_id : 'r' + s.resource, s.employee_id ? fullName(s) : String(s.resource));
    const keys = [...cols.keys()].sort((a, b) => cols.get(a)!.localeCompare(cols.get(b)!));
    const members = roster.filter((e) => e.team === t);
    const heading = (k: string) => (k[0] === 'e' ? html`<a href="/directory/${k.slice(1)}">${cols.get(k)!}</a>` : cols.get(k)!);
    return html`<div class="card"><h2>${t === 'Unassigned' ? 'Clients without a team' : `Team ${t}`} <small class="muted">${cs.length} client(s)${members.length ? ` · members: ${members.map((m) => fullName(m)).join(', ')}` : ''}</small></h2>
    ${table(['Client', 'Status', ...(hr ? ['Site'] : []), ...keys.map(heading)], cs.map((c) => [c.name, statusBadge(c.status === 'Existing' ? 'active' : c.status === 'Exit' ? 'closed' : 'pending'), ...(hr ? [c.url ? html`<small>${c.url}</small>` : '—'] : []),
      ...keys.map((k) => { const s = staff.find((x) => x.client_id === c.id && (k[0] === 'e' ? x.employee_id === Number(k.slice(1)) : x.employee_id == null && x.resource === k.slice(1)));
        return s ? `${s.assigned ? '●' : ''}${s.access_level != null ? ` L${s.access_level}` : s.access_granted && !s.assigned ? '✓' : ''}`.trim() : ''; })]), { empty: 'No clients.' })}</div>`;
  })}`, { classification: 'Confidential', wide: true }));
});

/** One person on one client. A level or "assigned" left as it is keeps the saved value; a line with neither is removed. The Unmaze access matrix follows the level. */
hropsRouter.post('/clients/staff', needPerm('ops.manage'), (req, res) => {
  const b = body(req), c = get("SELECT id, name FROM clients WHERE id = ? AND status != 'Exit'", I(b.client_id)), e = get("SELECT id, first_name, last_name FROM employees WHERE id = ? AND status != 'left'", I(b.employee_id));
  if (!c || !e) return back(req, res, '/clients', 'Choose a client and an employee.', 'err');
  const page = `/clients?client=${c.id}`, level = oneOf(b.level, ['none', '1', '2', '3', '4', '5', '6'] as const), assigned = oneOf(b.assigned, ['yes', 'no'] as const);
  if (!level && !assigned) return back(req, res, page, 'Choose an access level or whether the person is assigned.', 'err');
  const cur = get('SELECT * FROM client_staff WHERE client_id = ? AND employee_id = ?', c.id, e.id);
  const nextLevel = level ? (level === 'none' ? null : Number(level)) : cur?.access_level ?? null;
  const nextAssigned = assigned ? (assigned === 'yes' ? 1 : 0) : cur?.assigned ?? 0;
  const granted = level ? (nextLevel === null ? 0 : 1) : cur?.access_granted ?? 0;
  tx(() => {
    if (!nextAssigned && nextLevel === null && !granted) run('DELETE FROM client_staff WHERE client_id = ? AND employee_id = ?', c.id, e.id);
    else if (cur) run('UPDATE client_staff SET assigned = ?, access_level = ?, access_granted = ? WHERE id = ?', nextAssigned, nextLevel, granted, cur.id);
    else run('INSERT INTO client_staff (client_id, employee_id, assigned, access_level, access_granted) VALUES (?,?,?,?,?)', c.id, e.id, nextAssigned, nextLevel, granted);
    if (level) syncMatrixLevel(c.id, e.id, fullName(e), nextLevel);
    audit(req, 'ops.client_staffed', 'client', c.id, { employee: e.id, level: level ?? null, assigned: assigned ?? null });
  });
  back(req, res, page, `${fullName(e)} saved for ${c.name}.`);
});

/* ---------- conduct records (disciplinary, absconding) ---------- */
hropsRouter.get('/conduct', needPerm('hrops.manage'), (req, res) => {
  const recs = all('SELECT c.*, e.first_name, e.last_name FROM conduct_records c LEFT JOIN employees e ON e.id = c.employee_id ORDER BY c.incident_date DESC');
  const reviews = all('SELECT * FROM conduct_reviews ORDER BY review_date DESC');
  const emps = all("SELECT id, first_name, last_name FROM employees ORDER BY first_name").map((e) => [e.id, fullName(e)] as [number, string]);
  const section = (kind: 'disciplinary' | 'absconding', title: string) => {
    const mine = recs.filter((r) => r.kind === kind), rv = reviews.filter((r) => r.kind === kind);
    return html`<div class="card"><h2>${title}</h2>
    ${table(['Employee', 'Date', 'Type', 'Description', 'Action taken', 'Manager', 'Status', 'Remarks'], mine.map((r) => [r.employee_id ? fullName(r) : r.name, fmtDate(r.incident_date), r.type ?? '', r.description ?? '', r.action ?? '', r.manager ?? '', r.status, r.remarks ?? '']), { empty: 'No instances recorded.' })}
    <h3>Monthly review log</h3>${table(['Review date', 'Comments'], rv.map((r) => [fmtDate(r.review_date), r.comments ?? '']), { empty: 'No reviews logged.' })}
    ${form(req.sess!.csrf, '/conduct/review', html`<input type="hidden" name="kind" value="${kind}"><div class="grid2">${input('review_date', 'Review date', today(), { type: 'date', required: true })}${input('comments', 'Comments', 'None')}</div>${button('Log review', 'primary')}`)}
    <h3>Record an instance</h3>${form(req.sess!.csrf, '/conduct', html`<input type="hidden" name="kind" value="${kind}"><div class="grid2">${select('employee_id', 'Employee', emps, '', { blank: '—' })}${input('incident_date', kind === 'absconding' ? 'Date of absconding' : 'Date of incident', today(), { type: 'date', required: true })}
    ${kind === 'disciplinary' ? html`${input('type', 'Type of violation')}${input('action', 'Action taken')}${input('manager', 'Responsible manager')}` : ''}</div>${textarea('description', kind === 'absconding' ? 'Remarks' : 'Description of incident', '', { rows: 2 })}${button('Add record', 'primary')}`)}</div>`;
  };
  res.send(render(req, 'Conduct records', html`<p class="muted">Restricted: visible to HR only. Disciplinary and absconding registers with the monthly "no instances" review log.</p>${section('disciplinary', 'Disciplinary tracker')}${section('absconding', 'Absconding employees')}`, { classification: 'Restricted' }));
});
hropsRouter.post('/conduct', needPerm('hrops.manage'), (req, res) => {
  const b = body(req); const kind = oneOf(b.kind, ['disciplinary', 'absconding'] as const), d = S(b.incident_date, 10);
  if (!kind || !isDate(d)) return back(req, res, '/conduct', 'Date is required.', 'err');
  const r = run('INSERT INTO conduct_records (kind, employee_id, incident_date, type, description, action, manager, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)', kind, I(b.employee_id), d, S(b.type, 100), S(b.description, 1000), S(b.action, 200), S(b.manager, 100), 'open', iso());
  audit(req, 'conduct.record_created', 'conduct_record', r.id, { kind }); back(req, res, '/conduct', 'Recorded.');
});
hropsRouter.post('/conduct/review', needPerm('hrops.manage'), (req, res) => {
  const b = body(req); const kind = oneOf(b.kind, ['disciplinary', 'absconding'] as const), d = S(b.review_date, 10);
  if (!kind || !isDate(d)) return back(req, res, '/conduct', 'Review date is required.', 'err');
  const r = run('INSERT INTO conduct_reviews (kind, review_date, comments) VALUES (?,?,?)', kind, d, S(b.comments, 500)); audit(req, 'conduct.review_logged', 'conduct_review', r.id, { kind }); back(req, res, '/conduct', 'Review logged.');
});

/* ---------- exits ---------- */
hropsRouter.get('/exits', needPerm('hrops.manage'), (req, res) => {
  const cases = all(`SELECT c.id, c.anchor_date, c.status, e.id emp_id, e.first_name, e.last_name, e.designation, e.join_date FROM checklist_cases c JOIN employees e ON e.id = c.employee_id WHERE c.kind = 'offboarding' AND c.status != 'cancelled' ORDER BY c.anchor_date DESC`);
  const tasks = all("SELECT t.case_id, t.title, t.status FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id WHERE c.kind = 'offboarding' AND c.status != 'cancelled'");
  const cell = (id: number, key: string) => { const t = tasks.find((x) => x.case_id === id && x.title.toLowerCase().includes(key)); return t ? (t.status === 'done' ? html`<span class="badge ok">Done</span>` : html`<span class="badge warn">Pending</span>`) : '—'; };
  const an = all('SELECT * FROM exit_analysis ORDER BY review_date DESC');
  res.send(render(req, 'Exits', html`
  <div class="card"><h2>Exit tracker</h2>${table(['Employee', 'Designation', 'Last working day', 'Exit form prepared', 'Signed exit form', 'Exit interview'], cases.map((c) => [html`<a href="/directory/${c.emp_id}">${fullName(c)}</a>`, c.designation, fmtDate(c.anchor_date), cell(c.id, 'preparation'), cell(c.id, 'signed'), cell(c.id, 'interview')]), { empty: 'No exits recorded.' })}</div>
  <div class="card"><h2>Exit interview analysis</h2>${table(['Date', 'Quarter', 'Exit employees', 'Comments'], an.map((a) => [fmtDate(a.review_date), a.quarter ?? '', a.employees ?? '', nl2br(a.comments)]), { empty: 'No analysis recorded.' })}
  <h3>Add analysis</h3>${form(req.sess!.csrf, '/exits/analysis', html`<div class="grid2">${input('review_date', 'Date', today(), { type: 'date', required: true })}${input('quarter', 'Analysis for quarter')}${input('employees', 'Exit employees')}</div>${textarea('comments', 'Comments', '', { rows: 3 })}${button('Add', 'primary')}`)}</div>`, { classification: 'Confidential' }));
});
hropsRouter.post('/exits/analysis', needPerm('hrops.manage'), (req, res) => {
  const b = body(req), d = S(b.review_date, 10); if (!isDate(d)) return back(req, res, '/exits', 'Date is required.', 'err');
  const r = run('INSERT INTO exit_analysis (review_date, quarter, employees, comments) VALUES (?,?,?,?)', d, S(b.quarter, 40), S(b.employees, 200), S(b.comments, 1500)); audit(req, 'exit.analysis_added', 'exit_analysis', r.id); back(req, res, '/exits', 'Added.');
});

/* ---------- job descriptions ---------- */
hropsRouter.get('/job-descriptions', needPerm('hrops.manage'), (req, res) => {
  const jds = all('SELECT * FROM job_descriptions ORDER BY sort');
  res.send(render(req, 'Job descriptions', html`<p class="muted">Role profiles by designation. Salary bands are confidential and shown to HR only.</p>
  ${jds.map((j) => html`<div class="card"><h2>${j.role}</h2><dl class="kv"><dt>Educational qualification</dt><dd>${nl2br(j.qualification)}</dd><dt>Years of experience</dt><dd>${nl2br(j.experience)}</dd><dt>Other key requirements</dt><dd>${nl2br(j.requirements)}</dd><dt>Salary band</dt><dd>${j.salary ?? '—'}</dd><dt>Job responsibilities</dt><dd>${nl2br(j.responsibilities)}</dd></dl></div>`)}`, { classification: 'Confidential' }));
});

/* ---------- IT / information-security escalation matrix ---------- */
hropsRouter.get('/isms/escalation', needPerm('isms.docs.view'), (req, res) => {
  const rows = all('SELECT * FROM escalation_matrix ORDER BY sno');
  const sev = (s: string) => html`<span class="badge ${s === 'Critical' ? 'bad' : s === 'High' ? 'warn' : 'ok'}">${s}</span>`;
  res.send(render(req, 'IT escalation matrix', html`<p class="muted">Who to call and how fast for each class of information-security incident (A.5.24–A.5.26). Report incidents through <a href="/isms/incidents">Report / incidents</a>.</p>
  <div class="card">${table(['#', 'Incident / issue', 'Severity', 'Initial escalation', 'Level 2', 'Target response', 'Target resolution', 'Escalation trigger', 'Channel', 'Owner'], rows.map((r) => [r.sno, r.issue, sev(r.severity), r.initial, r.level2, r.response, r.resolution, r.trigger_cond, r.channel, r.owner]), { empty: 'None.' })}</div>`, { wide: true }));
});

/* ---------- training feedback and plan ---------- */
hropsRouter.get('/training/feedback', needPerm('training.manage'), (req, res) => {
  const sessions = all('SELECT * FROM trainings ORDER BY session_date DESC');
  const fb = all('SELECT f.*, e.first_name, e.last_name FROM training_feedback f LEFT JOIN employees e ON e.id = f.employee_id ORDER BY f.submitted_at');
  const stat = all('SELECT s.*, e.first_name, e.last_name FROM training_feedback_status s JOIN employees e ON e.id = s.employee_id');
  const plan = all('SELECT * FROM training_plan ORDER BY target_date IS NULL, target_date, id');
  res.send(render(req, 'Training feedback & plan', html`
  ${sessions.map((t) => {
    const mine = fb.filter((f) => f.training_id === t.id), st = stat.filter((s) => s.training_id === t.id);
    if (!mine.length && !st.length) return '';
    const q = new Map<string, number[]>();
    for (const f of mine) for (const [k, v] of Object.entries(JSON.parse(f.ratings) as Record<string, number>)) if (typeof v === 'number') (q.get(k) ?? q.set(k, []).get(k)!).push(v);
    const counts = st.reduce<Record<string, number>>((a, s) => ((a[s.status] = (a[s.status] ?? 0) + 1), a), {});
    return html`<div class="card"><h2>${t.title} <small class="muted">${fmtDate(t.session_date)}</small></h2>
    ${st.length ? html`<p class="muted">Feedback tracker: ${Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(' · ')}</p>` : ''}
    ${mine.length ? html`${table(['Question (rating 1–5)', 'Average', 'Responses'], [...q].map(([k, v]) => [k.replace(/\s+/g, ' ').trim(), (v.reduce((a, b) => a + b, 0) / v.length).toFixed(2), v.length]))}
    <h3>Comments</h3>${table(['Date', 'Respondent', 'Comments'], mine.filter((f) => f.comments).map((f) => [fmtDate(f.submitted_at), f.employee_id ? fullName(f) : f.respondent, f.comments]), { empty: 'No comments.' })}` : ''}</div>`;
  })}
  <div class="card"><h2>Training plan (topics to schedule)</h2>${table(['Topic', 'Target date', 'Note'], plan.map((p) => [p.topic, fmtDate(p.target_date), p.note ?? '']), { empty: 'Nothing planned.' })}</div>`, { classification: 'Confidential' }));
});

/* ---------- profile card (HR only) ---------- */
export function profileExtras(req: Request, empId: number) {
  if (!can(req.user, 'hrops.manage')) return '';
  const x = get('SELECT * FROM employee_extra WHERE employee_id = ?', empId);
  const docs = all('SELECT * FROM employee_docs WHERE employee_id = ? ORDER BY rowid', empId);
  const tools = all('SELECT * FROM tool_access WHERE employee_id = ? ORDER BY tool', empId);
  const cl = all('SELECT c.name, c.team, s.assigned, s.access_level FROM client_staff s JOIN clients c ON c.id = s.client_id WHERE s.employee_id = ? ORDER BY c.name', empId);
  if (!x && !docs.length && !tools.length && !cl.length) return '';
  return html`<div class="card"><h2>Employee file <small class="muted">HR only</small></h2><dl class="kv">
    <dt>Team</dt><dd>${x?.team ?? '—'}${x?.group_label ? ` (group: ${x.group_label})` : ''}</dd><dt>Qualification</dt><dd>${x?.qualification ?? '—'}</dd><dt>Prior experience</dt><dd>${nl2br(x?.experience ?? '—')}</dd>
    <dt>Work device</dt><dd>${x?.device ?? '—'}</dd><dt>BGV</dt><dd>${x?.bgv_date ? fmtDate(x.bgv_date) : '—'} · checklist ${x?.bgv_prepared ?? '—'} · signed ${x?.bgv_signed ?? '—'}</dd>
    <dt>NDA</dt><dd>prepared ${x?.nda_prepared ?? '—'} · employee ${x?.nda_emp_signed ?? '—'} · witness ${x?.nda_witness_signed ?? '—'} · scanned ${x?.nda_scanned ?? '—'}</dd>
    ${x?.remarks ? html`<dt>Remarks</dt><dd>${nl2br(x.remarks)}</dd>` : ''}</dl>
    ${docs.length ? html`<h3>Personnel-file documents</h3>${table(['Document', 'Status'], docs.map((d) => [d.doc, d.status]))}` : ''}
    ${tools.length ? html`<h3>Tool access</h3><p>${tools.map((t) => `${t.tool}: ${t.granted ? 'yes' : 'no'}`).join(' · ')}</p>` : ''}
    ${cl.length ? html`<h3>Clients</h3>${table(['Client', 'Team', 'Assigned', 'Access level'], cl.map((c) => [c.name, c.team ?? '—', c.assigned ? 'yes' : '', c.access_level != null ? `L${c.access_level}` : '']))}` : ''}</div>`;
}
