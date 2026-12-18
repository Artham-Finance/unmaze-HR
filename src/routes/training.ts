import { Router } from 'express';
import path from 'node:path';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { can, isHR, isManagerOf } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, N, B, oneOf, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, statusBadge, checkbox, fmtDate, opts, raw } from '../views.ts';
import { fullName, activeEmployees } from '../lib.ts';
import { today, isDate, iso } from '../clock.ts';
import { storeFile, readFile } from '../crypto.ts';
import { validateUpload, safeName, allowedExtensions } from '../uploads.ts';
import { config } from '../config.ts';

export const trainingRouter = Router();
export const TRAINING_CATEGORIES = ['Security Awareness', 'Compliance', 'Technical', 'Soft Skills', 'Onboarding', 'Other'] as const;
const MIME: Record<string, string> = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.docx': 'application/octet-stream', '.xlsx': 'application/octet-stream', '.txt': 'text/plain', '.md': 'text/plain' };
export const certNo = (tid: number, code: string) => `UH-CERT-${new Date().getUTCFullYear()}-${String(tid).padStart(3, '0')}-${code.replace('UH-', '')}`;

/** Share of active employees that completed each mandatory session (ISMS awareness KPI, A.6.3). */
export function awarenessStats() {
  const total = get<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE status != 'left' AND is_active = 1")!.n;
  const done = get<{ n: number }>(`SELECT COUNT(DISTINCT ta.employee_id) n FROM training_attendees ta JOIN trainings t ON t.id = ta.training_id JOIN employees e ON e.id = ta.employee_id
    WHERE t.category = 'Security Awareness' AND ta.completion = 'completed' AND e.status != 'left' AND e.is_active = 1 AND t.session_date >= date(?, '-12 months')`, today())!.n;
  return { total, done, pct: total ? Math.round((done / total) * 100) : 0 };
}

trainingRouter.get('/training', needPerm('training.self'), (req, res) => {
  const u = req.user!; const hr = can(u, 'training.manage');
  const mine = all(`SELECT ta.*, t.title, t.category, t.session_date, t.trainer, t.mandatory, t.status tstatus, t.duration_hours FROM training_attendees ta JOIN trainings t ON t.id = ta.training_id WHERE ta.employee_id = ? ORDER BY t.session_date DESC`, u.id);
  const sessions = hr ? all('SELECT t.*, (SELECT COUNT(*) FROM training_attendees WHERE training_id = t.id) n, (SELECT COUNT(*) FROM training_attendees WHERE training_id = t.id AND completion = \'completed\') c FROM trainings t ORDER BY session_date DESC') : [];
  res.send(render(req, 'Training', html`
  <div class="card"><h2>My training record</h2>${table(['Session', 'Category', 'Date', 'Trainer', 'Attendance', 'Completion', 'Certificate'], mine.map((m) => [html`<a href="/training/${m.training_id}">${m.title}</a>${m.mandatory ? html` <span class="badge warn">mandatory</span>` : ''}`, m.category, fmtDate(m.session_date), m.trainer, statusBadge(m.attendance), statusBadge(m.completion),
    m.completion === 'completed' ? html`<a href="/training/${m.training_id}/certificate/${u.id}">${m.certificate_no ?? 'view'}</a>` : '']), { empty: 'No training records yet.' })}</div>
  <p>${can(u, 'training.team') ? html`<a class="btn" href="/training/team">Team compliance</a> ` : ''}</p>
  ${hr ? html`<div class="card"><h2>All training sessions</h2><p><a class="btn" href="/training/export.xlsx">Download template / current data (Excel)</a> <a class="btn" href="/training/import">Upload Excel</a></p>${table(['Date', 'Title', 'Category', 'Trainer', 'Status', 'Attendees', 'Completed'], sessions.map((s) => [fmtDate(s.session_date), html`<a href="/training/${s.id}">${s.title}</a>`, s.category, s.trainer, statusBadge(s.status), s.n, s.c]))}
  <h3>Record a training session</h3>${form(req.sess!.csrf, '/training', html`<div class="grid2">${input('title', 'Title', '', { required: true })}${select('category', 'Category', opts(TRAINING_CATEGORIES), 'Security Awareness')}
  ${input('session_date', 'Date', today(), { type: 'date', required: true })}${input('duration_hours', 'Duration (hours)', '1', { type: 'number', attrs: 'step="0.25" min="0.25"' })}${input('trainer', 'Trainer', '', { required: true })}
  ${select('trainer_type', 'Trainer type', opts(['Internal', 'External']), 'Internal')}${select('mode', 'Mode', opts(['In person', 'Online', 'Self-paced']), 'In person')}</div>${textarea('description', 'Description / agenda', '', { rows: 2 })}${checkbox('mandatory', 'Mandatory for invitees')} ${button('Create', 'primary')}`)}</div>` : ''}`));
});

trainingRouter.get('/training/team', needPerm('training.team'), (req, res) => {
  const u = req.user!; const team = isHR(u) ? activeEmployees() : all("SELECT * FROM employees WHERE manager_id = ? AND status != 'left' ORDER BY first_name", u.id);
  const sessions = all("SELECT * FROM trainings WHERE mandatory = 1 AND status != 'cancelled' ORDER BY session_date DESC LIMIT 6");
  const recs = all('SELECT * FROM training_attendees');
  res.send(render(req, 'Team training compliance', html`<p class="muted">Mandatory sessions (latest 6). ✔ completed · ◔ invited/pending · ✘ failed/absent · – not invited.</p>
  ${table(['Employee', ...sessions.map((s) => s.title)], team.map((e) => [fullName(e), ...sessions.map((s) => { const r = recs.find((x) => x.training_id === s.id && x.employee_id === e.id); return !r ? '–' : r.completion === 'completed' ? '✔' : r.completion === 'failed' || r.attendance === 'absent' ? '✘' : '◔'; })]))}`, { classification: 'Confidential' }));
});

trainingRouter.post('/training', needPerm('training.manage'), (req, res) => {
  const b = body(req); const title = S(b.title, 150), cat = oneOf(b.category, TRAINING_CATEGORIES), date = S(b.session_date, 10), trainer = S(b.trainer, 100);
  if (!title || !cat || !isDate(date) || !trainer) return back(req, res, '/training', 'Title, category, date and trainer are required.', 'err');
  const r = run('INSERT INTO trainings (title, category, description, trainer, trainer_type, mode, session_date, duration_hours, mandatory, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    title, cat, S(b.description, 500), trainer, oneOf(b.trainer_type, ['Internal', 'External'] as const) ?? 'Internal', oneOf(b.mode, ['In person', 'Online', 'Self-paced'] as const) ?? 'In person', date, N(b.duration_hours) ?? 1, B(b.mandatory), date <= today() ? 'completed' : 'planned', req.user!.id, iso());
  audit(req, 'training.created', 'training', r.id, { title, category: cat }); back(req, res, `/training/${r.id}`, 'Session created. Add attendees next.');
});

trainingRouter.get('/training/:id', needPerm('training.self'), (req, res) => {
  const u = req.user!; const id = idParam(req); const t = get('SELECT * FROM trainings WHERE id = ?', id); if (!t) return notFound(req, res);
  const hr = can(u, 'training.manage');
  const att = all('SELECT ta.*, e.first_name, e.last_name, e.code, e.department, e.manager_id FROM training_attendees ta JOIN employees e ON e.id = ta.employee_id WHERE ta.training_id = ? ORDER BY e.first_name', id)
    .filter((a) => hr || a.employee_id === u.id || a.manager_id === u.id);
  if (!hr && !att.length) return forbidden(req, res, 'not an attendee');
  const invited = new Set(att.map((a) => a.employee_id));
  res.send(render(req, t.title, html`<div class="card"><dl class="kv"><dt>Category</dt><dd>${t.category}${t.mandatory ? html` <span class="badge warn">mandatory</span>` : ''}</dd><dt>Date</dt><dd>${fmtDate(t.session_date)} · ${t.duration_hours} h · ${t.mode}</dd><dt>Trainer</dt><dd>${t.trainer} (${t.trainer_type})</dd><dt>Status</dt><dd>${statusBadge(t.status)}</dd><dt>Description</dt><dd>${t.description ?? ''}</dd></dl></div>
  ${hr ? html`<div class="card"><h2>Attendance &amp; completion</h2>${form(req.sess!.csrf, `/training/${id}/record`, html`${table(['Employee', 'Attendance', 'Completion', 'Score', 'Certificate'], att.map((a) => [html`${fullName(a)} <small class="muted">${a.department}</small>`,
    select(`attendance_${a.id}`, '', opts(['invited', 'attended', 'absent']), a.attendance), select(`completion_${a.id}`, '', opts(['pending', 'completed', 'failed']), a.completion), input(`score_${a.id}`, '', a.score ?? '', { type: 'number', attrs: 'min="0" max="100" step="0.5"' }),
    a.completion === 'completed' ? html`<a href="/training/${id}/certificate/${a.employee_id}">${a.certificate_no}</a>${a.cert_file_name ? html` · <a href="/training/${id}/certificate/${a.employee_id}/file">uploaded file</a>` : ''}` : '']), { empty: 'No attendees yet.' })}
    ${att.length ? button('Save records', 'primary') : ''}`)}
  <p class="muted small">Marking someone "completed" requires attendance "attended" and issues a numbered certificate. Edits are audited.</p>
  <h3>Add attendees</h3>${form(req.sess!.csrf, `/training/${id}/attendees`, html`<div class="checks">${activeEmployees().filter((e) => !invited.has(e.id)).map((e) => html`<label class="chk"><input type="checkbox" name="employee_ids" value="${e.id}"> ${fullName(e)}</label>`)}</div>${checkbox('all', 'Invite everyone not yet invited')} ${button('Add')}`)}
  <h3>Upload an external certificate</h3>${form(req.sess!.csrf, `/training/${id}/cert-upload`, html`<div class="grid2">${select('employee_id', 'Attendee', att.map((a) => [a.employee_id, fullName(a)] as [number, string]), '', { required: true })}<label class="f"><span>File (${allowedExtensions})</span><input type="file" name="file" required></label></div>${button('Upload')}`, { multipart: true })}</div>`
  : html`<div class="card"><h2>${att.length > 1 ? 'Team attendance' : 'My status'}</h2>${table(['Employee', 'Attendance', 'Completion', 'Certificate'], att.map((a) => [fullName(a), statusBadge(a.attendance), statusBadge(a.completion), a.completion === 'completed' ? html`<a href="/training/${id}/certificate/${a.employee_id}">${a.certificate_no}</a>` : '']))}</div>`}`, { classification: 'Confidential' }));
});
trainingRouter.post('/training/:id/attendees', needPerm('training.manage'), (req, res) => {
  const id = idParam(req), b = body(req); if (!get('SELECT 1 FROM trainings WHERE id = ?', id)) return notFound(req, res);
  let ids: number[] = B(b.all) ? activeEmployees().map((e) => e.id) : ([] as unknown[]).concat(b.employee_ids ?? []).map((x) => I(x)).filter((x): x is number => !!x);
  let n = 0; tx(() => { for (const e of ids) if (get("SELECT 1 FROM employees WHERE id = ? AND status != 'left'", e)) n += run('INSERT OR IGNORE INTO training_attendees (training_id, employee_id) VALUES (?,?)', id, e).changes; });
  audit(req, 'training.attendees_added', 'training', id, { count: n }); back(req, res, `/training/${id}`, `${n} attendee(s) added.`);
});
trainingRouter.post('/training/:id/record', needPerm('training.manage'), (req, res) => {
  const id = idParam(req), b = body(req); const t = get('SELECT * FROM trainings WHERE id = ?', id); if (!t) return notFound(req, res);
  let upd = 0, bad = 0;
  tx(() => { for (const a of all('SELECT ta.*, e.code FROM training_attendees ta JOIN employees e ON e.id = ta.employee_id WHERE ta.training_id = ?', id)) {
    const att = oneOf(b[`attendance_${a.id}`], ['invited', 'attended', 'absent'] as const) ?? a.attendance, comp = oneOf(b[`completion_${a.id}`], ['pending', 'completed', 'failed'] as const) ?? a.completion;
    const score = N(b[`score_${a.id}`]);
    if (comp === 'completed' && att !== 'attended') { bad++; continue; }
    if (att === a.attendance && comp === a.completion && (score ?? null) === (a.score ?? null)) continue;
    run('UPDATE training_attendees SET attendance = ?, completion = ?, score = ?, completed_on = ?, certificate_no = ? WHERE id = ?', att, comp, score, comp === 'completed' ? (a.completed_on ?? t.session_date) : null, comp === 'completed' ? (a.certificate_no ?? certNo(id, a.code)) : null, a.id);
    audit(req, 'training.record_updated', 'training_attendee', a.id, { employee: a.employee_id, attendance: att, completion: comp }); upd++;
  } if (t.status === 'planned' && t.session_date <= today()) run("UPDATE trainings SET status = 'completed' WHERE id = ?", id); });
  back(req, res, `/training/${id}`, `${upd} record(s) updated.${bad ? ` ${bad} skipped: completion needs attendance "attended".` : ''}`, bad ? 'err' : 'ok');
});
trainingRouter.get('/training/:id/certificate/:eid', needPerm('training.self'), (req, res) => {
  const u = req.user!; const id = idParam(req), eid = idParam(req, 'eid');
  const r = get('SELECT ta.*, t.title, t.session_date, t.trainer, t.duration_hours, e.first_name, e.last_name, e.manager_id FROM training_attendees ta JOIN trainings t ON t.id = ta.training_id JOIN employees e ON e.id = ta.employee_id WHERE ta.training_id = ? AND ta.employee_id = ?', id, eid);
  if (!r || r.completion !== 'completed') return notFound(req, res);
  if (!(u.id === eid || r.manager_id === u.id || can(u, 'training.manage'))) return forbidden(req, res, 'certificate of another employee');
  res.send(render(req, 'Certificate of completion', html`<div class="cert"><p class="muted">${config.company}</p><h2>Certificate of Completion</h2><p>This certifies that</p><p class="name">${fullName(r)}</p><p>has successfully completed</p><p class="course">${r.title}</p>
  <p>on ${fmtDate(r.completed_on ?? r.session_date)} (${r.duration_hours} hours)${r.score !== null ? html` · score ${r.score}` : ''}</p><p>Trainer: ${r.trainer}</p><p class="muted">Certificate no. ${r.certificate_no}</p></div><p class="noprint"><a class="btn" href="/training">Back</a></p>`));
});
trainingRouter.post('/training/:id/cert-upload', needPerm('training.manage'), (req, res) => {
  const id = idParam(req), eid = I(body(req).employee_id); const f = (req as any).file as Express.Multer.File | undefined;
  const bad = f ? validateUpload(f) : 'Choose a file.'; if (bad) return back(req, res, `/training/${id}`, bad, 'err');
  const a = get('SELECT * FROM training_attendees WHERE training_id = ? AND employee_id = ?', id, eid); if (!a) return notFound(req, res);
  const sf = storeFile(f!.buffer); run('UPDATE training_attendees SET cert_file_name = ?, cert_file_path = ? WHERE id = ?', safeName(f!.originalname), sf.path, a.id);
  audit(req, 'training.certificate_uploaded', 'training_attendee', a.id, { employee: eid }); back(req, res, `/training/${id}`, 'Certificate file stored (encrypted).');
});
trainingRouter.get('/training/:id/certificate/:eid/file', needPerm('training.self'), (req, res) => {
  const u = req.user!; const id = idParam(req), eid = idParam(req, 'eid'); const a = get('SELECT ta.*, e.manager_id FROM training_attendees ta JOIN employees e ON e.id = ta.employee_id WHERE ta.training_id = ? AND ta.employee_id = ?', id, eid);
  if (!a?.cert_file_path) return notFound(req, res);
  if (!(u.id === eid || a.manager_id === u.id || can(u, 'training.manage'))) return forbidden(req, res, 'certificate file');
  audit(req, 'training.certificate_downloaded', 'training_attendee', a.id);
  res.set({ 'Content-Type': MIME[path.extname(a.cert_file_name).toLowerCase()] ?? 'application/octet-stream', 'Content-Disposition': `attachment; filename="${safeName(a.cert_file_name)}"` }).send(readFile(a.cert_file_path));
});
void isManagerOf; void raw; void textarea;
