import { Router } from 'express';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { can, isHR } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, statusBadge, fmtDate, nl2br, raw } from '../views.ts';
import { fullName, activeEmployees } from '../lib.ts';
import { today, isDate, iso } from '../clock.ts';
import { ensureScores } from '../appraisal/load.ts';

export const appraisalRouter = Router();
// Four-level scale used in the company's completed Performance Documents (the blank format listed the first three)
export const RATINGS: Array<[number, string]> = [[1, 'Needs Improvement'], [2, 'Meet Expectations'], [3, 'Exceeded Expectations'], [4, 'Superior Performance']];
const rate = (v: unknown): number | null => { const n = Number(String(v ?? '').trim()); return Number.isInteger(n) && n >= 1 && n <= 4 ? n : null; };
const label = (n: number | null | undefined) => (n ? RATINGS.find((r) => r[0] === n)![1] : '—');
const STAGES = ['draft', 'self', 'manager', 'calibration', 'closed'] as const;
const STAGE_NAME: Record<string, string> = { draft: 'Draft', self: 'Self-review open', manager: 'Manager review open', calibration: 'HR calibration', closed: 'Closed (results released)' };

const canManagerReview = (u: any, a: any) => a.employee_id !== u.id && (a.manager_id === u.id || (a.manager_id === null && isHR(u)));

appraisalRouter.get('/appraisals', needPerm('appraisal.self'), (req, res) => {
  const u = req.user!;
  const mine = all('SELECT a.*, c.name cname, c.status cstatus, c.period_start, c.period_end FROM appraisals a JOIN appraisal_cycles c ON c.id = a.cycle_id WHERE a.employee_id = ? AND c.status != \'draft\' ORDER BY c.period_end DESC', u.id);
  const team = can(u, 'appraisal.review') ? all(`SELECT a.*, c.name cname, c.status cstatus, e.first_name, e.last_name FROM appraisals a JOIN appraisal_cycles c ON c.id = a.cycle_id JOIN employees e ON e.id = a.employee_id
    WHERE c.status IN ('self','manager','calibration') AND ((a.manager_id = ? ) OR (a.manager_id IS NULL AND ? = 1)) AND a.employee_id != ? ORDER BY e.first_name`, u.id, isHR(u) ? 1 : 0, u.id) : [];
  const cycles = isHR(u) ? all('SELECT c.*, (SELECT COUNT(*) FROM appraisals WHERE cycle_id = c.id) n FROM appraisal_cycles c ORDER BY period_end DESC') : [];
  const need = (a: any) => a.cstatus === 'self' && !a.self_submitted_at ? html`<span class="badge warn">Self-review due</span>` : a.cstatus === 'closed' && !a.acknowledged_at ? html`<span class="badge warn">Please acknowledge</span>` : '';
  res.send(render(req, 'Performance appraisals', html`
  ${historyPicker(req)}
  <div class="card"><h2>My appraisals</h2>${table(['Cycle', 'Period', 'Stage', 'My rating', 'Final rating', ''], mine.map((a) => [html`<a href="/appraisals/${a.id}">${a.cname}</a>`, `${fmtDate(a.period_start)} – ${fmtDate(a.period_end)}`, STAGE_NAME[a.cstatus], a.self_rating ? label(a.self_rating) : '—', a.cstatus === 'closed' ? label(a.final_rating) : 'Released after calibration', need(a)]), { empty: 'No appraisal cycles yet.' })}</div>
  ${can(u, 'appraisal.review') ? html`<div class="card"><h2>Team reviews (${team.length})</h2>${table(['Employee', 'Cycle', 'Stage', 'Self-review', 'My review', ''], team.map((a) => [fullName(a), a.cname, STAGE_NAME[a.cstatus], a.self_submitted_at ? 'Submitted' : 'Pending', a.mgr_submitted_at ? 'Submitted' : 'Pending', html`<a class="btn" href="/appraisals/${a.id}">Open</a>`]), { empty: 'Nothing to review right now.' })}</div>` : ''}
  ${isHR(u) ? html`<div class="card"><h2>Cycles (HR)</h2>${table(['Cycle', 'Period', 'Stage', 'Appraisals', ''], cycles.map((c) => [html`<a href="/appraisals/cycles/${c.id}">${c.name}</a>`, `${fmtDate(c.period_start)} – ${fmtDate(c.period_end)}`, STAGE_NAME[c.status], c.n, html`<a class="btn" href="/appraisals/cycles/${c.id}">Manage</a>`]), { empty: 'No cycles.' })}
  <p><a href="/appraisals/format">Assessment format by designation</a> — the parameters, expectations and measures each designation is assessed on.</p>
  <h3>New cycle</h3>${form(req.sess!.csrf, '/appraisals/cycles', html`<div class="grid2">${input('name', 'Name', '', { required: true })}${input('period_start', 'Period start', '', { type: 'date', required: true })}${input('period_end', 'Period end', '', { type: 'date', required: true })}
  ${input('self_due', 'Self-review due', '', { type: 'date' })}${input('manager_due', 'Manager review due', '', { type: 'date' })}${input('calibration_due', 'Calibration due', '', { type: 'date' })}</div>${button('Create (draft)', 'primary')}`)}</div>` : ''}
  <p class="muted small">Appraisals are classified <b>Restricted</b>. Your manager's rating and the final rating are released to you only after HR closes the cycle.</p>`, { classification: 'Restricted' }));
});

appraisalRouter.post('/appraisals/cycles', needPerm('appraisal.admin'), (req, res) => {
  const b = body(req); const name = S(b.name, 80), ps = S(b.period_start, 10), pe = S(b.period_end, 10);
  if (!name || !isDate(ps) || !isDate(pe) || pe < ps) return back(req, res, '/appraisals', 'Name and a valid period are required.', 'err');
  const d = (k: string) => (isDate(S(b[k], 10)) ? S(b[k], 10) : null);
  const r = run('INSERT INTO appraisal_cycles (name, period_start, period_end, self_due, manager_due, calibration_due, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)', name, ps, pe, d('self_due'), d('manager_due'), d('calibration_due'), 'draft', req.user!.id, iso());
  audit(req, 'appraisal.cycle_created', 'appraisal_cycle', r.id, { name }); back(req, res, `/appraisals/cycles/${r.id}`, 'Cycle created. Launch it when ready.');
});

appraisalRouter.get('/appraisals/cycles/:id', needPerm('appraisal.admin'), (req, res) => {
  const id = idParam(req); const c = get('SELECT * FROM appraisal_cycles WHERE id = ?', id); if (!c) return notFound(req, res);
  const rows = all('SELECT a.*, e.first_name, e.last_name FROM appraisals a JOIN employees e ON e.id = a.employee_id WHERE a.cycle_id = ? ORDER BY e.first_name', id);
  const dist = [1, 2, 3, 4].map((n) => [label(n), rows.filter((r) => (r.final_rating ?? r.mgr_rating) === n).length]);
  const idx = STAGES.indexOf(c.status); const nextStage = STAGES[idx + 1];
  const depts = [...new Set(rows.map((r) => r.department))].map((d) => { const xs = rows.filter((r) => r.department === d && (r.final_rating ?? r.mgr_rating)); return [d, xs.length, xs.length ? (xs.reduce((a, r) => a + (r.final_rating ?? r.mgr_rating), 0) / xs.length).toFixed(2) : '—']; });
  res.send(render(req, `Cycle: ${c.name}`, html`${picker(req, id)}<div class="card"><p>${fmtDate(c.period_start)} – ${fmtDate(c.period_end)} · <b>${STAGE_NAME[c.status]}</b></p>
  ${nextStage ? form(req.sess!.csrf, `/appraisals/cycles/${id}/advance`, button(`Advance to: ${STAGE_NAME[nextStage]}`, 'primary'), { confirm: `Move this cycle to "${STAGE_NAME[nextStage]}"? This cannot be undone.` }) : ''}
  <p class="muted small">Stages: ${STAGES.map((s) => STAGE_NAME[s]).join(' → ')}. Launching creates an appraisal for every active employee, snapshotting their manager.</p></div>
  <div class="card"><h2>Rating distribution (final, else manager)</h2>${table(['Rating', 'Employees'], dist)}<h3>By department</h3>${table(['Department', 'Rated', 'Average'], depts)}</div>
  <div class="card"><h2>Appraisals</h2>${table(['Employee', 'Department', 'Self', 'Manager', 'Final (calibrated)', ''], rows.map((a) => [fullName(a), a.department, a.self_submitted_at ? a.self_rating : '—', a.mgr_submitted_at ? a.mgr_rating : '—', a.final_rating ?? '—', html`<a href="/appraisals/${a.id}">Open</a>`]))}</div>`, { classification: 'Restricted' }));
});
appraisalRouter.post('/appraisals/cycles/:id/advance', needPerm('appraisal.admin'), (req, res) => {
  const id = idParam(req); const c = get('SELECT * FROM appraisal_cycles WHERE id = ?', id); if (!c) return notFound(req, res);
  const next = STAGES[STAGES.indexOf(c.status) + 1]; if (!next) return back(req, res, `/appraisals/cycles/${id}`, 'Cycle already closed.', 'err');
  tx(() => {
    if (next === 'self') for (const e of activeEmployees()) run('INSERT OR IGNORE INTO appraisals (cycle_id, employee_id, manager_id, department, designation) VALUES (?,?,?,?,?)', id, e.id, e.manager_id, e.department, e.designation);
    if (next === 'self') for (const a of all<any>('SELECT id, designation FROM appraisals WHERE cycle_id = ?', id)) ensureScores(a.id, a.designation);
    if (next === 'closed') run('UPDATE appraisals SET final_rating = COALESCE(final_rating, mgr_rating) WHERE cycle_id = ?', id);
    run('UPDATE appraisal_cycles SET status = ? WHERE id = ?', next, id);
  });
  audit(req, 'appraisal.cycle_advanced', 'appraisal_cycle', id, { from: c.status, to: next }); back(req, res, `/appraisals/cycles/${id}`, `Cycle moved to: ${STAGE_NAME[next]}.`);
});

/* Appraisal history by employee: HR picks anyone, a manager their direct reports. */
function historyPicker(req: any) {
  const u = req.user!;
  if (!can(u, 'appraisal.review')) return '';
  const emps = isHR(u) ? all<any>('SELECT id, first_name, last_name, designation, status FROM employees ORDER BY first_name, last_name')
    : all<any>('SELECT id, first_name, last_name, designation, status FROM employees WHERE manager_id = ? ORDER BY first_name, last_name', u.id);
  if (!emps.length) return '';
  return html`<div class="card"><h2>Appraisal history by employee</h2><p class="muted small">Choose an employee to see all their appraisals so far.</p>
    <form method="get" action="/appraisals/employee" class="picker">${select('id', 'Employee', emps.map((e) => [e.id, `${fullName(e)} · ${e.designation ?? '—'}${e.status === 'left' ? ' (left)' : ''}`] as [number, string]), '', { blank: '— choose an employee —', required: true })}
    <button type="submit" class="btn primary">Show appraisals</button></form></div>`;
}
appraisalRouter.get('/appraisals/employee', needPerm('appraisal.self'), (req, res) => {
  const u = req.user!; const eid = Number(String(req.query.id ?? ''));
  if (!Number.isInteger(eid) || eid < 1) return back(req, res, '/appraisals', 'Choose an employee first.', 'err');
  const e = get<any>('SELECT id, first_name, last_name, designation, department, manager_id, status FROM employees WHERE id = ?', eid);
  if (!e) return notFound(req, res);
  const hr = isHR(u), own = e.id === u.id, mine = can(u, 'appraisal.review') && e.manager_id === u.id;
  if (!(hr || own || mine)) return forbidden(req, res, 'appraisal history of another employee');
  // every cycle that covers a time the person was employed; a cycle not yet launched (or with no record for them) reads "Not done"
  const joined = get<any>('SELECT join_date FROM employees WHERE id = ?', eid)?.join_date ?? '0000-00-00';
  const rows = all<any>("SELECT a.*, c.id cid, c.name cname, c.status cstatus, c.period_start, c.period_end FROM appraisal_cycles c LEFT JOIN appraisals a ON a.cycle_id = c.id AND a.employee_id = ? WHERE a.id IS NOT NULL OR (c.period_end >= ? AND c.status IN ('draft','self','manager','calibration')) ORDER BY c.period_end DESC", eid, joined);
  const notDone = (a: any) => !a.id || a.cstatus === 'draft';
  audit(req, 'appraisal.history_viewed', 'employee', eid);
  const showMgr = (a: any) => hr || mine || a.cstatus === 'closed'; // an employee sees the manager/final rating only once released
  res.send(render(req, `Appraisals: ${fullName(e)}`, html`
  <div class="card"><p><b>${fullName(e)}</b> · ${e.designation ?? '—'}, ${e.department ?? '—'}${e.status === 'left' ? ' · left the company' : ''}</p>
  ${table(['Cycle', 'Period', 'Designation then', 'Stage', 'Self-assessment', 'Manager assessment', 'Final (calibrated)', ''],
    rows.map((a) => notDone(a) ? [a.cname, `${fmtDate(a.period_start)} – ${fmtDate(a.period_end)}`, a.designation ?? e.designation ?? '—', html`<span class="badge">Not done</span>`, '—', '—', '—', a.id ? html`<a href="/appraisals/${a.id}">Open</a>` : '']
      : [a.cname, `${fmtDate(a.period_start)} – ${fmtDate(a.period_end)}`, a.designation ?? '—', STAGE_NAME[a.cstatus],
      a.self_submitted_at ? label(a.self_rating) : '—', showMgr(a) && a.mgr_submitted_at ? label(a.mgr_rating) : '—', showMgr(a) ? (a.final_rating ? label(a.final_rating) : '—') : 'Released after calibration',
      html`<a href="/appraisals/${a.id}">Open</a>`]), { empty: 'No appraisal has been started for this employee yet.' })}
  <p class="muted small">${rows.filter((a) => a.cstatus === 'closed').length} completed · ${rows.filter((a) => a.cstatus !== 'closed' && !notDone(a)).length} in progress · ${rows.filter(notDone).length} not done (cycle not launched yet).</p></div>
  <p><a href="/appraisals">← Back to appraisals</a></p>`, { classification: 'Restricted' }));
});

/* Employee picker: HR can open anyone's appraisal in a cycle, a manager their direct reports'. Access to the appraisal itself is still checked by /appraisals/:id. */
function picker(req: any, cycleId: number, currentId?: number) {
  const u = req.user!;
  const rows = isHR(u)
    ? all<any>('SELECT a.id, a.designation, a.self_submitted_at, a.mgr_submitted_at, e.first_name, e.last_name FROM appraisals a JOIN employees e ON e.id = a.employee_id WHERE a.cycle_id = ? ORDER BY e.first_name, e.last_name', cycleId)
    : can(u, 'appraisal.review') ? all<any>('SELECT a.id, a.designation, a.self_submitted_at, a.mgr_submitted_at, e.first_name, e.last_name FROM appraisals a JOIN employees e ON e.id = a.employee_id WHERE a.cycle_id = ? AND a.manager_id = ? AND a.employee_id != ? ORDER BY e.first_name, e.last_name', cycleId, u.id, u.id) : [];
  if (!rows.length) return '';
  const st = (r: any) => (r.mgr_submitted_at ? 'manager review done' : r.self_submitted_at ? 'self-review done' : 'not started');
  return html`<div class="card"><form method="get" action="/appraisals/go" class="picker"><input type="hidden" name="cycle" value="${cycleId}">
    ${select('id', 'Employee', rows.map((r) => [r.id, `${fullName(r)} · ${r.designation ?? '—'} · ${st(r)}`] as [number, string]), currentId ?? '', { blank: '— choose an employee —', required: true })}
    <button type="submit" class="btn">Open appraisal</button></form></div>`;
}
appraisalRouter.get('/appraisals/go', needPerm('appraisal.self'), (req, res) => {
  const n = Number(String(req.query.id ?? ''));
  if (!Number.isInteger(n) || n < 1) return back(req, res, '/appraisals', 'Choose an employee first.', 'err');
  res.redirect(`/appraisals/${n}`);
});

appraisalRouter.get('/appraisals/format', needPerm('appraisal.admin'), (req, res) => {
  const rows = all<any>('SELECT * FROM appraisal_params WHERE active = 1 ORDER BY designation, sort');
  const designations = [...new Set(rows.map((r) => r.designation))];
  const staff = all<any>("SELECT designation, COUNT(*) n FROM employees WHERE status != 'left' AND designation IS NOT NULL GROUP BY designation ORDER BY designation");
  const without = staff.filter((d) => !designations.includes(d.designation));
  res.send(render(req, 'Assessment format by designation', html`
  <div class="card"><p>The company's Performance Assessment Format. When an appraisal cycle is launched, each person gets the parameters for their designation. They rate themselves, their manager rates them, each against the expectation and measure, on the scale <b>${RATINGS.map((r) => r[1]).join(' / ')}</b>. The manager then gives an overall assessment.</p>
  ${without.length ? html`<p class="muted small"><b>No format for:</b> ${without.map((d) => `${d.designation} (${d.n})`).join(', ')}. These people get a simple overall rating and comments instead.</p>` : ''}</div>
  ${designations.map((d) => html`<div class="card"><h2>${d}</h2>${table(['#', 'Parameter', 'Expectation', 'Measurement'], rows.filter((r) => r.designation === d).map((r) => [r.sort, html`<b>${r.parameter}</b>`, nl2br(r.expectation), nl2br(r.measurement)]))}</div>`)}
  <p><a href="/appraisals">← Back to appraisals</a></p>`, { classification: 'Internal' }));
});

appraisalRouter.get('/appraisals/:id', needPerm('appraisal.self'), (req, res) => {
  const u = req.user!; const id = idParam(req);
  const a = get('SELECT a.*, c.name cname, c.status cstatus, c.period_start, c.period_end, e.first_name, e.last_name FROM appraisals a JOIN appraisal_cycles c ON c.id = a.cycle_id JOIN employees e ON e.id = a.employee_id WHERE a.id = ?', id);
  if (!a) return notFound(req, res);
  const isOwner = a.employee_id === u.id, isMgr = canManagerReview(u, a), hr = isHR(u);
  if (!(isOwner || isMgr || hr)) return forbidden(req, res, 'appraisal of another employee');
  if (['self', 'manager', 'calibration'].includes(a.cstatus)) ensureScores(id, a.designation);
  const scores = all<any>('SELECT * FROM appraisal_scores WHERE appraisal_id = ? ORDER BY sort', id);
  audit(req, 'appraisal.viewed', 'appraisal', id);
  const released = a.cstatus === 'closed'; const seeMgr = !isOwner || released || hr; // employees never see manager rating before release
  const history = all("SELECT a2.*, c.name cname FROM appraisals a2 JOIN appraisal_cycles c ON c.id = a2.cycle_id WHERE a2.employee_id = ? AND c.status = 'closed' ORDER BY c.period_end DESC", a.employee_id);
  const ratingSel = (name: string, v: unknown) => select(name, 'Rating', RATINGS, v ?? '', { required: true });
  const scored = scores.length > 0; const selfEditing = isOwner && a.cstatus === 'self'; const mgrEditing = isMgr && a.cstatus === 'manager';
  const block = (sc: any, who: 'self' | 'mgr') => html`<div class="param"><h3>${sc.sort}. ${sc.parameter}</h3>
    ${sc.expectation ? html`<p class="small"><b>Expectation</b><br>${nl2br(sc.expectation)}</p>` : ''}<p class="small muted"><b>Measurement</b><br>${nl2br(sc.measurement)}</p>
    ${who === 'mgr' ? html`<p class="small"><b>Self assessment:</b> ${label(sc.self_rating)}${sc.self_comment ? html` — ${sc.self_comment}` : ''}</p>` : ''}
    ${select(who === 'self' ? 's_' + sc.sort : 'm_' + sc.sort, who === 'self' ? 'Self assessment' : 'Employer assessment', RATINGS, (who === 'self' ? sc.self_rating : sc.mgr_rating) ?? '', { required: sc.parameter !== 'Others', blank: '— select —' })}
    ${textarea(who === 'self' ? 'sc_' + sc.sort : 'mc_' + sc.sort, 'Comments (enter detailed comments with instances, if any)', who === 'self' ? sc.self_comment : sc.mgr_comment, { rows: 3 })}</div>`;
  const scoreCard = scored && !selfEditing && !mgrEditing ? html`<div class="card"><h2>Assessment by parameter</h2>${table(['Parameter', 'Expectation', 'Self assessment', ...(seeMgr ? ['Employer assessment'] : [])],
    scores.map((sc) => [html`<b>${sc.sort}. ${sc.parameter}</b>`, nl2br(sc.expectation), html`${label(sc.self_rating)}${sc.self_comment ? html`<br><span class="muted small">${nl2br(sc.self_comment)}</span>` : ''}`,
      ...(seeMgr ? [html`${label(sc.mgr_rating)}${sc.mgr_comment ? html`<br><span class="muted small">${nl2br(sc.mgr_comment)}</span>` : ''}`] : [])]))}</div>` : '';
  res.send(render(req, `${a.cname}: ${fullName(a)}`, html`
  ${picker(req, a.cycle_id, id)}
  <div class="card"><p>${fmtDate(a.period_start)} – ${fmtDate(a.period_end)} · <b>${STAGE_NAME[a.cstatus]}</b> · ${a.designation}, ${a.department}</p></div>
  ${scoreCard}
  <div class="card"><h2>Self-review</h2>${a.self_submitted_at ? html`<p>${scored ? 'Overall (average of the parameters)' : 'Rating'}: <b>${label(a.self_rating)}</b></p><p>${nl2br(a.self_comments)}</p><p class="muted small">Submitted ${a.self_submitted_at.slice(0, 10)}</p>` : html`<p class="muted">Not submitted.</p>`}
  ${selfEditing && scored ? form(req.sess!.csrf, `/appraisals/${id}/self`, html`${scores.map((sc) => block(sc, 'self'))}${textarea('comments', 'Overall comments (optional)', a.self_comments, { rows: 4 })}${button(a.self_submitted_at ? 'Update self-review' : 'Submit self-review', 'primary')}`) : ''}
  ${selfEditing && !scored ? form(req.sess!.csrf, `/appraisals/${id}/self`, html`${ratingSel('rating', a.self_rating)}${textarea('comments', 'Achievements, challenges and development needs', a.self_comments, { required: true, rows: 5 })}${button(a.self_submitted_at ? 'Update self-review' : 'Submit self-review', 'primary')}`) : ''}</div>
  <div class="card"><h2>Manager review</h2>${seeMgr ? (a.mgr_submitted_at ? html`<p>${scored ? 'Overall assessment' : 'Rating'}: <b>${label(a.mgr_rating)}</b></p><p>${nl2br(a.mgr_comments)}</p>` : html`<p class="muted">Not submitted.</p>`) : html`<p class="muted">Released to you when HR closes the cycle.</p>`}
  ${mgrEditing && scored ? form(req.sess!.csrf, `/appraisals/${id}/manager`, html`${scores.map((sc) => block(sc, 'mgr'))}${select('rating', 'Overall assessment', RATINGS, a.mgr_rating ?? '', { required: true, blank: '— select —' })}${textarea('comments', 'Overall comments (optional)', a.mgr_comments, { rows: 4 })}${button('Submit manager review', 'primary')}`) : ''}
  ${mgrEditing && !scored ? form(req.sess!.csrf, `/appraisals/${id}/manager`, html`${ratingSel('rating', a.mgr_rating)}${textarea('comments', 'Assessment and feedback', a.mgr_comments, { required: true, rows: 5 })}${button('Submit manager review', 'primary')}`) : ''}</div>
  <div class="card"><h2>HR calibration &amp; final rating</h2>${(hr || released) ? html`<p>Final rating: <b>${label(a.final_rating)}</b></p>${hr && a.calibration_note ? html`<p>Calibration note: ${a.calibration_note}</p>` : ''}` : html`<p class="muted">Released after calibration.</p>`}
  ${hr && a.employee_id !== u.id && a.cstatus === 'calibration' ? form(req.sess!.csrf, `/appraisals/${id}/calibrate`, html`${ratingSel('rating', a.final_rating ?? a.mgr_rating)}${textarea('note', 'Calibration rationale (required if different from the manager rating)', a.calibration_note, { rows: 3 })}${button('Save final rating', 'primary')}`) : ''}
  ${hr && a.employee_id === u.id && a.cstatus === 'calibration' ? html`<p class="muted">You cannot calibrate your own appraisal; another HR user must (segregation of duties).</p>` : ''}</div>
  ${isOwner && released ? (a.acknowledged_at ? html`<p>You acknowledged this result on ${a.acknowledged_at.slice(0, 10)}.</p>` : form(req.sess!.csrf, `/appraisals/${id}/acknowledge`, button('Acknowledge result', 'primary'))) : ''}
  <div class="card"><h2>Rating history</h2>${table(['Cycle', 'Final rating'], history.filter((h) => hr || isMgr || h.employee_id === u.id).map((h) => [h.cname, label(h.final_rating)]), { empty: 'No closed cycles yet.' })}</div>`, { classification: 'Restricted' }));
});
appraisalRouter.post('/appraisals/:id/self', needPerm('appraisal.self'), (req, res) => {
  const id = idParam(req), b = body(req); const a = get('SELECT a.*, c.status cstatus FROM appraisals a JOIN appraisal_cycles c ON c.id = a.cycle_id WHERE a.id = ?', id);
  if (!a || a.employee_id !== req.user!.id) return notFound(req, res);
  const sc = all<any>('SELECT * FROM appraisal_scores WHERE appraisal_id = ? ORDER BY sort', id);
  if (sc.length) {
    if (a.cstatus !== 'self') return back(req, res, `/appraisals/${id}`, 'Self-review is closed.', 'err');
    const given = sc.map((x) => ({ x, r: rate(b['s_' + x.sort]), c: S(b['sc_' + x.sort], 1500) }));
    if (given.some((g) => g.r === null && g.x.parameter !== 'Others')) return back(req, res, `/appraisals/${id}`, 'Please rate every parameter.', 'err');
    const rated = given.filter((g) => g.r !== null); const avg = Math.round(rated.reduce((t, g) => t + g.r!, 0) / rated.length);
    tx(() => {
      for (const g of given) run('UPDATE appraisal_scores SET self_rating = ?, self_comment = ? WHERE id = ?', g.r, g.c || null, g.x.id);
      run('UPDATE appraisals SET self_rating = ?, self_comments = ?, self_submitted_at = ? WHERE id = ?', avg, S(b.comments, 3000) || null, iso(), id);
    });
    audit(req, 'appraisal.self_submitted', 'appraisal', id); return back(req, res, `/appraisals/${id}`, 'Self-review submitted.');
  }
  const rating = I(b.rating), comments = S(b.comments, 3000);
  if (a.cstatus !== 'self' || !rating || rating < 1 || rating > 4 || !comments) return back(req, res, `/appraisals/${id}`, 'Self-review is closed or incomplete.', 'err');
  run('UPDATE appraisals SET self_rating = ?, self_comments = ?, self_submitted_at = ? WHERE id = ?', rating, comments, iso(), id);
  audit(req, 'appraisal.self_submitted', 'appraisal', id); back(req, res, `/appraisals/${id}`, 'Self-review submitted.');
});
appraisalRouter.post('/appraisals/:id/manager', needPerm('appraisal.review'), (req, res) => {
  const id = idParam(req), b = body(req), u = req.user!; const a = get('SELECT a.*, c.status cstatus FROM appraisals a JOIN appraisal_cycles c ON c.id = a.cycle_id WHERE a.id = ?', id);
  if (!a) return notFound(req, res); if (!canManagerReview(u, a)) return forbidden(req, res, 'not the reviewing manager');
  const sc = all<any>('SELECT * FROM appraisal_scores WHERE appraisal_id = ? ORDER BY sort', id);
  if (sc.length) {
    if (a.cstatus !== 'manager') return back(req, res, `/appraisals/${id}`, 'Manager review is closed.', 'err');
    const given = sc.map((x) => ({ x, r: rate(b['m_' + x.sort]), c: S(b['mc_' + x.sort], 1500) })); const overall = rate(b.rating);
    if (given.some((g) => g.r === null && g.x.parameter !== 'Others') || overall === null) return back(req, res, `/appraisals/${id}`, 'Please rate every parameter and give the overall assessment.', 'err');
    tx(() => {
      for (const g of given) run('UPDATE appraisal_scores SET mgr_rating = ?, mgr_comment = ? WHERE id = ?', g.r, g.c || null, g.x.id);
      run('UPDATE appraisals SET mgr_rating = ?, mgr_comments = ?, mgr_submitted_at = ? WHERE id = ?', overall, S(b.comments, 3000) || null, iso(), id);
    });
    audit(req, 'appraisal.manager_submitted', 'appraisal', id, { employee: a.employee_id }); return back(req, res, `/appraisals/${id}`, 'Manager review submitted.');
  }
  const rating = I(b.rating), comments = S(b.comments, 3000);
  if (a.cstatus !== 'manager' || !rating || rating < 1 || rating > 4 || !comments) return back(req, res, `/appraisals/${id}`, 'Manager review is closed or incomplete.', 'err');
  run('UPDATE appraisals SET mgr_rating = ?, mgr_comments = ?, mgr_submitted_at = ? WHERE id = ?', rating, comments, iso(), id);
  audit(req, 'appraisal.manager_submitted', 'appraisal', id, { employee: a.employee_id }); back(req, res, `/appraisals/${id}`, 'Manager review submitted.');
});
appraisalRouter.post('/appraisals/:id/calibrate', needPerm('appraisal.admin'), (req, res) => {
  const id = idParam(req), b = body(req), u = req.user!; const a = get('SELECT a.*, c.status cstatus FROM appraisals a JOIN appraisal_cycles c ON c.id = a.cycle_id WHERE a.id = ?', id);
  if (!a) return notFound(req, res);
  if (a.employee_id === u.id) return forbidden(req, res, 'self-calibration');
  const rating = I(b.rating), note = S(b.note, 1000);
  if (a.cstatus !== 'calibration' || !rating || rating < 1 || rating > 4) return back(req, res, `/appraisals/${id}`, 'Calibration is not open or rating invalid.', 'err');
  if (a.mgr_rating && rating !== a.mgr_rating && !note) return back(req, res, `/appraisals/${id}`, 'Explain why the final rating differs from the manager rating.', 'err');
  run('UPDATE appraisals SET final_rating = ?, calibration_note = ?, calibrated_by = ?, calibrated_at = ? WHERE id = ?', rating, note || null, u.id, iso(), id);
  audit(req, 'appraisal.calibrated', 'appraisal', id, { employee: a.employee_id, from: a.mgr_rating, to: rating }); back(req, res, `/appraisals/${id}`, 'Final rating saved.');
});
appraisalRouter.post('/appraisals/:id/acknowledge', needPerm('appraisal.self'), (req, res) => {
  const id = idParam(req); const a = get('SELECT a.*, c.status cstatus FROM appraisals a JOIN appraisal_cycles c ON c.id = a.cycle_id WHERE a.id = ?', id);
  if (!a || a.employee_id !== req.user!.id || a.cstatus !== 'closed') return notFound(req, res);
  run('UPDATE appraisals SET acknowledged_at = COALESCE(acknowledged_at, ?) WHERE id = ?', iso(), id); audit(req, 'appraisal.acknowledged', 'appraisal', id); back(req, res, `/appraisals/${id}`, 'Acknowledged.');
});
void statusBadge; void raw; void today;
