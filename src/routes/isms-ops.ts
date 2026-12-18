import { Router } from 'express';
import { all, get, run, tx, setRef } from '../db.ts';
import { audit, changes } from '../audit.ts';
import { can, isHR } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, B, oneOf, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, statusBadge, checkbox, fmtDate, fmtTs, opts, nl2br } from '../views.ts';
import { fullName, empOptions, hrUsers } from '../lib.ts';
import { today, addDays, isDate, iso } from '../clock.ts';
import { kpis } from './isms.ts';

export const ismsOpsRouter = Router();
const KINDS = ['Security incident', 'Nonconformity', 'Near miss', 'Improvement'] as const;
const SEVERITIES = ['Low', 'Medium', 'High', 'Critical'] as const;
const STATUSES = ['reported', 'investigating', 'contained', 'closed'] as const;

/* ---------- incident & nonconformity register (A.5.24–A.5.27, A.6.8, clause 10.2) ---------- */
ismsOpsRouter.get('/isms/incidents', needPerm('incident.report'), (req, res) => {
  const u = req.user!; const hr = can(u, 'isms.manage');
  const st = oneOf(req.query.status, STATUSES);
  const rows = all(`SELECT i.*, r.first_name rf, r.last_name rl, o.first_name of, o.last_name ol FROM incidents i LEFT JOIN employees r ON r.id = i.reported_by LEFT JOIN employees o ON o.id = i.owner_id
    WHERE ${hr ? '1=1' : 'i.reported_by = ?'} ${st ? 'AND i.status = ?' : ''} ORDER BY i.id DESC`, ...(hr ? [] : [u.id]), ...(st ? [st] : []));
  res.send(render(req, hr ? 'Incident & nonconformity register' : 'Report a security event', html`
  <div class="card"><h2>Report an event</h2><p class="muted">Lost device, phishing, wrong recipient, suspected unauthorised access, policy breach, near miss, a process that is not working, or an idea for improvement. Report early — no blame.</p>
  ${form(req.sess!.csrf, '/isms/incidents', html`<div class="grid2">${select('kind', 'Type', opts(KINDS), 'Security incident', { required: true })}${select('severity', 'Your view of severity', opts(SEVERITIES), 'Low')}${input('title', 'Short title', '', { required: true })}</div>
  ${textarea('description', 'What happened? (do not paste passwords or personal data)', '', { required: true, rows: 4 })}${checkbox('personal_data_involved', 'Personal data may be involved')} ${button('Submit report', 'primary')}`)}</div>
  <div class="card"><h2>${hr ? 'Register' : 'My reports'}</h2>${hr ? html`<form method="get" class="filters">${select('status', 'Status', opts(STATUSES), st ?? '', { blank: 'All' })}${button('Filter')}</form>` : ''}
  ${table(['Ref', 'Type', 'Title', 'Severity', 'Status', 'Reported', ...(hr ? ['By', 'Owner'] : [])], rows.map((r) => [html`<a href="/isms/incidents/${r.id}">${r.ref}</a>`, r.kind, r.title, r.severity, statusBadge(r.status), fmtDate(r.reported_at), ...(hr ? [r.rf ? `${r.rf} ${r.rl}` : '—', r.of ? `${r.of} ${r.ol}` : '—'] : [])]), { empty: 'No reports.' })}</div>`, { classification: 'Confidential' }));
});
ismsOpsRouter.post('/isms/incidents', needPerm('incident.report'), (req, res) => {
  const b = body(req); const kind = oneOf(b.kind, KINDS), sev = oneOf(b.severity, SEVERITIES) ?? 'Low', title = S(b.title, 150), desc = S(b.description, 3000);
  if (!kind || !title || !desc) return back(req, res, '/isms/incidents', 'Type, title and description are required.', 'err');
  const r = run('INSERT INTO incidents (kind, title, description, severity, reported_by, reported_at, personal_data_involved) VALUES (?,?,?,?,?,?,?)', kind, title, desc, sev, req.user!.id, iso(), B(b.personal_data_involved));
  setRef('incidents', r.id, kind === 'Nonconformity' ? 'NC' : kind === 'Improvement' ? 'OFI' : 'INC'); audit(req, 'incident.reported', 'incident', r.id, { kind, severity: sev, personal_data: B(b.personal_data_involved) });
  back(req, res, `/isms/incidents/${r.id}`, 'Thank you — your report has been logged and HR/ISMS will triage it.');
});
ismsOpsRouter.get('/isms/incidents/:id', needPerm('incident.report'), (req, res) => {
  const u = req.user!; const i = get('SELECT i.*, r.first_name rf, r.last_name rl FROM incidents i LEFT JOIN employees r ON r.id = i.reported_by WHERE i.id = ?', idParam(req)); if (!i) return notFound(req, res);
  const hr = can(u, 'isms.manage'); if (!hr && i.reported_by !== u.id) return forbidden(req, res, 'incident of another employee');
  const cas = all('SELECT c.*, o.first_name, o.last_name FROM corrective_actions c LEFT JOIN employees o ON o.id = c.owner_id WHERE c.source_type = \'incident\' AND c.source_id = ? ORDER BY c.id', i.id);
  res.send(render(req, `${i.ref}: ${i.title}`, html`<div class="card"><p>${i.kind} · severity <b>${i.severity}</b> · ${statusBadge(i.status)} · reported ${fmtTs(i.reported_at)} by ${i.rf} ${i.rl}${i.personal_data_involved ? html` · <span class="badge bad">personal data involved</span>` : ''}</p><p>${nl2br(i.description)}</p></div>
  ${i.root_cause || i.containment || i.closure_note ? html`<div class="card"><h2>Investigation</h2><dl class="kv"><dt>Containment</dt><dd>${i.containment ?? '—'}</dd><dt>Root cause</dt><dd>${i.root_cause ?? '—'}</dd><dt>Closure note</dt><dd>${i.closure_note ?? '—'}</dd></dl></div>` : ''}
  ${hr ? html`<div class="card"><h2>Triage &amp; investigation</h2>${form(req.sess!.csrf, `/isms/incidents/${i.id}`, html`<div class="grid2">${select('severity', 'Severity', opts(SEVERITIES), i.severity)}${select('status', 'Status', opts(STATUSES), i.status)}${select('owner_id', 'Owner', empOptions(hrUsers()), i.owner_id ?? '', { blank: 'Unassigned' })}</div>
  ${textarea('containment', 'Containment / immediate action', i.containment, { rows: 2 })}${textarea('root_cause', 'Root cause (required to close)', i.root_cause, { rows: 2 })}${textarea('closure_note', 'Closure note (required to close)', i.closure_note, { rows: 2 })}${checkbox('personal_data_involved', 'Personal data involved (consider notifying the regulator / affected people per policy)', !!i.personal_data_involved)} ${button('Save', 'primary')}`)}</div>` : ''}
  <div class="card"><h2>Corrective actions</h2>${table(['Ref', 'Action', 'Owner', 'Due', 'Status'], cas.map((c) => [html`<a href="/isms/actions/${c.id}">${c.ref}</a>`, c.description, c.first_name ? `${c.first_name} ${c.last_name}` : '—', fmtDate(c.due_date), statusBadge(c.status)]), { empty: 'None yet.' })}
  ${hr ? form(req.sess!.csrf, '/isms/actions', html`<input type="hidden" name="source_type" value="incident"><input type="hidden" name="source_id" value="${i.id}"><input type="hidden" name="back" value="/isms/incidents/${i.id}"><div class="grid2">${textarea('description', 'Corrective / preventive action', '', { required: true, rows: 2 })}${select('owner_id', 'Owner', empOptions(hrUsers()), u.id)}${input('due_date', 'Due', addDays(today(), 30), { type: 'date', required: true })}</div>${button('Add action')}`) : ''}</div>`, { classification: 'Confidential' }));
});
ismsOpsRouter.post('/isms/incidents/:id', needPerm('isms.manage'), (req, res) => {
  const id = idParam(req), b = body(req); const i = get('SELECT * FROM incidents WHERE id = ?', id); if (!i) return notFound(req, res);
  const sev = oneOf(b.severity, SEVERITIES), st = oneOf(b.status, STATUSES); if (!sev || !st) return back(req, res, `/isms/incidents/${id}`, 'Invalid values.', 'err');
  const root = S(b.root_cause, 1500), close = S(b.closure_note, 1500);
  if (st === 'closed') {
    if (!root || !close) return back(req, res, `/isms/incidents/${id}`, 'Root cause and closure note are required to close.', 'err');
    if (i.kind === 'Nonconformity' && !get("SELECT 1 FROM corrective_actions WHERE source_type = 'incident' AND source_id = ?", id)) return back(req, res, `/isms/incidents/${id}`, 'A nonconformity needs at least one corrective action before it can be closed (clause 10.2).', 'err');
    if (get("SELECT 1 FROM corrective_actions WHERE source_type = 'incident' AND source_id = ? AND status IN ('open','in_progress')", id)) return back(req, res, `/isms/incidents/${id}`, 'Complete or re-plan the open corrective actions before closing.', 'err');
  }
  run('UPDATE incidents SET severity=?, status=?, owner_id=?, containment=?, root_cause=?, closure_note=?, personal_data_involved=?, closed_at = ? WHERE id=?', sev, st, I(b.owner_id), S(b.containment, 1500), root, close, B(b.personal_data_involved), st === 'closed' ? (i.closed_at ?? iso()) : null, id);
  audit(req, 'incident.updated', 'incident', id, changes(i, { severity: sev, status: st, owner_id: I(b.owner_id) })); back(req, res, `/isms/incidents/${id}`, 'Saved.');
});

/* ---------- corrective actions (10.2) ---------- */
ismsOpsRouter.get('/isms/actions', needPerm('isms.manage'), (req, res) => {
  const st = oneOf(req.query.status, ['open', 'in_progress', 'done', 'verified'] as const);
  const rows = all(`SELECT c.*, o.first_name, o.last_name FROM corrective_actions c LEFT JOIN employees o ON o.id = c.owner_id ${st ? 'WHERE c.status = ?' : ''} ORDER BY (c.status IN ('open','in_progress')) DESC, c.due_date`, ...(st ? [st] : []));
  res.send(render(req, 'Corrective actions', html`<form method="get" class="filters">${select('status', 'Status', opts(['open', 'in_progress', 'done', 'verified']), st ?? '', { blank: 'All' })}${button('Filter')}</form>
  ${table(['Ref', 'Source', 'Action', 'Owner', 'Due', 'Status'], rows.map((c) => [html`<a href="/isms/actions/${c.id}">${c.ref}</a>`, `${c.source_type}${c.source_id ? ' #' + c.source_id : ''}`, c.description, c.first_name ? `${c.first_name} ${c.last_name}` : '—', html`<span class="${c.due_date < today() && ['open', 'in_progress'].includes(c.status) ? 'overdue' : ''}">${fmtDate(c.due_date)}</span>`, statusBadge(c.status)]), { empty: 'No corrective actions.' })}
  <div class="card"><h2>New action</h2>${form(req.sess!.csrf, '/isms/actions', html`<input type="hidden" name="source_type" value="other"><div class="grid2">${textarea('description', 'Action', '', { required: true, rows: 2 })}${select('owner_id', 'Owner', empOptions(hrUsers()), req.user!.id)}${input('due_date', 'Due', addDays(today(), 30), { type: 'date', required: true })}</div>${button('Create', 'primary')}`)}</div>`, { classification: 'Confidential' }));
});
ismsOpsRouter.post('/isms/actions', needPerm('isms.manage'), (req, res) => {
  const b = body(req); const src = oneOf(b.source_type, ['incident', 'audit', 'review', 'risk', 'other'] as const) ?? 'other'; const desc = S(b.description, 1000), due = S(b.due_date, 10);
  const dest = S(b.back, 100).startsWith('/isms/') ? S(b.back, 100) : '/isms/actions';
  if (!desc || !isDate(due)) return back(req, res, dest, 'Description and due date are required.', 'err');
  const r = run('INSERT INTO corrective_actions (source_type, source_id, description, owner_id, due_date, created_at) VALUES (?,?,?,?,?,?)', src, I(b.source_id), desc, I(b.owner_id), due, iso());
  setRef('corrective_actions', r.id, 'CA'); audit(req, 'action.created', 'corrective_action', r.id, { source: src, due }); back(req, res, dest, 'Corrective action created.');
});
ismsOpsRouter.get('/isms/actions/:id', needPerm('isms.manage'), (req, res) => {
  const c = get('SELECT c.*, o.first_name, o.last_name FROM corrective_actions c LEFT JOIN employees o ON o.id = c.owner_id WHERE c.id = ?', idParam(req)); if (!c) return notFound(req, res);
  res.send(render(req, `${c.ref}`, html`<div class="card"><p>${c.description}</p><p>Source: ${c.source_type} ${c.source_id ?? ''} · Owner: ${c.first_name ? `${c.first_name} ${c.last_name}` : '—'} · Due ${fmtDate(c.due_date)} · ${statusBadge(c.status)}</p>
  ${c.status === 'open' || c.status === 'in_progress' ? form(req.sess!.csrf, `/isms/actions/${c.id}/progress`, html`${select('status', 'Update status', opts(['open', 'in_progress', 'done']), c.status)}${button('Update', 'primary')}`) : ''}
  ${c.status === 'done' ? form(req.sess!.csrf, `/isms/actions/${c.id}/verify`, html`${textarea('effectiveness_note', 'Effectiveness review: did the action eliminate the cause?', '', { required: true, rows: 3 })}${button('Verify effectiveness', 'ok')}<p class="muted small">The verifier must not be the action owner.</p>`) : ''}
  ${c.status === 'verified' ? html`<p>Verified ${fmtTs(c.verified_at)} — ${c.effectiveness_note}</p>` : ''}</div>`, { classification: 'Confidential' }));
});
ismsOpsRouter.post('/isms/actions/:id/progress', needPerm('isms.manage'), (req, res) => {
  const id = idParam(req); const c = get('SELECT * FROM corrective_actions WHERE id = ?', id); const st = oneOf(body(req).status, ['open', 'in_progress', 'done'] as const); if (!c || !st || c.status === 'verified') return notFound(req, res);
  run('UPDATE corrective_actions SET status = ?, completed_at = ? WHERE id = ?', st, st === 'done' ? iso() : null, id); audit(req, 'action.updated', 'corrective_action', id, { status: st }); back(req, res, `/isms/actions/${id}`, 'Updated.');
});
ismsOpsRouter.post('/isms/actions/:id/verify', needPerm('isms.manage'), (req, res) => {
  const id = idParam(req); const c = get('SELECT * FROM corrective_actions WHERE id = ?', id); if (!c || c.status !== 'done') return notFound(req, res);
  if (c.owner_id === req.user!.id) return forbidden(req, res, 'owner cannot verify own corrective action');
  const n = S(body(req).effectiveness_note, 1000); if (!n) return back(req, res, `/isms/actions/${id}`, 'An effectiveness note is required.', 'err');
  run("UPDATE corrective_actions SET status = 'verified', effectiveness_note = ?, verified_by = ?, verified_at = ? WHERE id = ?", n, req.user!.id, iso(), id); audit(req, 'action.verified', 'corrective_action', id); back(req, res, `/isms/actions/${id}`, 'Action verified as effective.');
});

/* ---------- internal audit (9.2) ---------- */
ismsOpsRouter.get('/isms/audits', needPerm('isms.manage'), (req, res) => {
  const rows = all('SELECT a.*, e.first_name, e.last_name, (SELECT COUNT(*) FROM audit_findings WHERE audit_id = a.id) n FROM audits a LEFT JOIN employees e ON e.id = a.auditor_id ORDER BY a.planned_date DESC');
  res.send(render(req, 'Internal audit programme', html`${table(['Ref', 'Audit', 'Clauses / controls', 'Planned', 'Auditor', 'Findings', 'Status'], rows.map((a) => [html`<a href="/isms/audits/${a.id}">${a.ref}</a>`, a.title, a.clause_refs ?? '', fmtDate(a.planned_date), a.first_name ? `${a.first_name} ${a.last_name}` : '—', a.n, statusBadge(a.status)]), { empty: 'No audits planned.' })}
  <div class="card"><h2>Plan an audit</h2>${form(req.sess!.csrf, '/isms/audits', html`<div class="grid2">${input('title', 'Title', '', { required: true })}${input('clause_refs', 'Clauses / controls covered', '', { attrs: 'placeholder="5.2, 7.2, A.6.3"' })}${input('planned_date', 'Planned date', addDays(today(), 30), { type: 'date', required: true })}${select('auditor_id', 'Auditor', empOptions(hrUsers()), req.user!.id)}</div>${textarea('scope', 'Scope and criteria', '', { required: true, rows: 2 })}${button('Plan', 'primary')}<p class="muted small">Auditors should be independent of the area audited (clause 9.2.2) — an organisational decision the app cannot enforce.</p>`)}</div>`, { classification: 'Confidential' }));
});
ismsOpsRouter.post('/isms/audits', needPerm('isms.manage'), (req, res) => {
  const b = body(req); const date = S(b.planned_date, 10); if (!S(b.title, 150) || !S(b.scope, 1000) || !isDate(date)) return back(req, res, '/isms/audits', 'Title, scope and date are required.', 'err');
  const r = run('INSERT INTO audits (title, scope, clause_refs, planned_date, auditor_id, created_at) VALUES (?,?,?,?,?,?)', S(b.title, 150), S(b.scope, 1000), S(b.clause_refs, 200), date, I(b.auditor_id), iso());
  setRef('audits', r.id, 'IA'); audit(req, 'audit.planned', 'audit', r.id); back(req, res, `/isms/audits/${r.id}`, 'Audit planned.');
});
ismsOpsRouter.get('/isms/audits/:id', needPerm('isms.manage'), (req, res) => {
  const a = get('SELECT a.*, e.first_name, e.last_name FROM audits a LEFT JOIN employees e ON e.id = a.auditor_id WHERE a.id = ?', idParam(req)); if (!a) return notFound(req, res);
  const f = all('SELECT f.*, c.ref caref FROM audit_findings f LEFT JOIN corrective_actions c ON c.id = f.ca_id WHERE f.audit_id = ? ORDER BY f.id', a.id);
  res.send(render(req, `${a.ref}: ${a.title}`, html`<div class="card"><p>${statusBadge(a.status)} · planned ${fmtDate(a.planned_date)} · auditor ${a.first_name ? `${a.first_name} ${a.last_name}` : '—'} · covers ${a.clause_refs ?? '—'}</p><p>${a.scope}</p>${a.summary ? html`<p><b>Summary:</b> ${a.summary}</p>` : ''}</div>
  <div class="card"><h2>Findings</h2>${table(['Type', 'Clause / control', 'Finding', 'Corrective action'], f.map((x) => [html`<span class="badge ${x.kind === 'major_nc' ? 'bad' : x.kind === 'minor_nc' ? 'warn' : 'ok'}">${x.kind.replace('_', ' ')}</span>`, x.clause ?? '', x.description, x.caref ? html`<a href="/isms/actions/${x.ca_id}">${x.caref}</a>` : '—']), { empty: 'No findings recorded.' })}
  ${a.status !== 'completed' ? form(req.sess!.csrf, `/isms/audits/${a.id}/finding`, html`<div class="grid2">${select('kind', 'Type', [['major_nc', 'Major nonconformity'], ['minor_nc', 'Minor nonconformity'], ['ofi', 'Opportunity for improvement'], ['conformity', 'Conformity / good practice']], 'minor_nc')}${input('clause', 'Clause / control')}</div>${textarea('description', 'Evidence and finding', '', { required: true, rows: 3 })}${button('Add finding')}<p class="muted small">Nonconformities automatically raise a corrective action (due in 30 days for major, 60 for minor).</p>`) : ''}</div>
  ${a.status !== 'completed' ? html`<div class="card"><h2>Complete audit</h2>${form(req.sess!.csrf, `/isms/audits/${a.id}/complete`, html`${input('conducted_on', 'Conducted on', today(), { type: 'date', required: true })}${textarea('summary', 'Summary / conclusion', '', { required: true, rows: 3 })}${button('Complete', 'primary')}`)}</div>` : ''}`, { classification: 'Confidential' }));
});
ismsOpsRouter.post('/isms/audits/:id/finding', needPerm('isms.manage'), (req, res) => {
  const id = idParam(req), b = body(req); const a = get('SELECT * FROM audits WHERE id = ?', id); const kind = oneOf(b.kind, ['major_nc', 'minor_nc', 'ofi', 'conformity'] as const); const d = S(b.description, 1500);
  if (!a || a.status === 'completed' || !kind || !d) return back(req, res, `/isms/audits/${id}`, 'Finding type and description required.', 'err');
  tx(() => {
    let ca: number | null = null;
    if (kind === 'major_nc' || kind === 'minor_nc') {
      const c = run('INSERT INTO corrective_actions (source_type, source_id, description, owner_id, due_date, created_at) VALUES (?,?,?,?,?,?)', 'audit', id, `Address ${kind === 'major_nc' ? 'major' : 'minor'} nonconformity: ${d.slice(0, 200)}`, a.auditor_id, addDays(today(), kind === 'major_nc' ? 30 : 60), iso());
      setRef('corrective_actions', c.id, 'CA'); ca = c.id;
    }
    const f = run('INSERT INTO audit_findings (audit_id, kind, clause, description, ca_id) VALUES (?,?,?,?,?)', id, kind, S(b.clause, 40), d, ca);
    run("UPDATE audits SET status = 'in_progress' WHERE id = ? AND status = 'planned'", id); audit(req, 'audit.finding_added', 'audit_finding', f.id, { kind, audit: id });
  });
  back(req, res, `/isms/audits/${id}`, 'Finding recorded.');
});
ismsOpsRouter.post('/isms/audits/:id/complete', needPerm('isms.manage'), (req, res) => {
  const id = idParam(req), b = body(req); const a = get('SELECT * FROM audits WHERE id = ?', id); if (!a) return notFound(req, res);
  if (!S(b.summary, 2000) || !isDate(S(b.conducted_on, 10))) return back(req, res, `/isms/audits/${id}`, 'Summary and date required.', 'err');
  run("UPDATE audits SET status = 'completed', summary = ?, conducted_on = ? WHERE id = ?", S(b.summary, 2000), S(b.conducted_on, 10), id); audit(req, 'audit.completed', 'audit', id); back(req, res, `/isms/audits/${id}`, 'Audit completed.');
});

/* ---------- management review (9.3) ---------- */
const INPUTS: Array<[string, string]> = [
  ['prev_actions', 'a) Status of actions from previous management reviews'],
  ['changes', 'b) Changes in external and internal issues relevant to the ISMS'],
  ['feedback', 'c) Needs and expectations of interested parties; feedback'],
  ['nonconformities', 'd1) Nonconformities and corrective actions'],
  ['monitoring', 'd2) Monitoring and measurement results (see KPI snapshot)'],
  ['audit_results', 'd3) Audit results'],
  ['objectives', 'd4) Fulfilment of information security objectives'],
  ['risks', 'e) Results of risk assessment and status of risk treatment plan'],
  ['improvement', 'f) Opportunities for continual improvement'],
];
ismsOpsRouter.get('/isms/reviews', needPerm('isms.manage'), (req, res) => {
  const rows = all('SELECT m.*, e.first_name, e.last_name FROM management_reviews m LEFT JOIN employees e ON e.id = m.created_by ORDER BY m.review_date DESC');
  res.send(render(req, 'Management reviews', html`${table(['Date', 'Attendees', 'Status', 'Created by', ''], rows.map((m) => [fmtDate(m.review_date), m.attendees, statusBadge(m.status), `${m.first_name} ${m.last_name}`, html`<a class="btn" href="/isms/reviews/${m.id}">Open</a>`]), { empty: 'No reviews recorded.' })}
  <div class="card"><h2>Start a management review</h2>${form(req.sess!.csrf, '/isms/reviews', html`<div class="grid2">${input('review_date', 'Meeting date', today(), { type: 'date', required: true })}${input('attendees', 'Attendees (top management and ISMS owner)', '', { required: true })}</div>${button('Create with current KPI snapshot', 'primary')}`)}</div>`, { classification: 'Confidential' }));
});
ismsOpsRouter.post('/isms/reviews', needPerm('isms.manage'), (req, res) => {
  const b = body(req); const d = S(b.review_date, 10), att = S(b.attendees, 300); if (!isDate(d) || !att) return back(req, res, '/isms/reviews', 'Date and attendees required.', 'err');
  const k = kpis(); const snap = { generated: iso(), audit_chain_intact: k.chain.ok, audit_events: k.chain.count, policy_ack_pct: k.ackPct, awareness_training_pct: k.awareness.pct, open_incidents: k.openIncidents, high_incidents: k.highIncidents, open_corrective_actions: k.openActions, overdue_actions: k.overdueActions, open_risks: k.openRisks, high_residual_risks: k.highRisks, documents_overdue_review: k.docsOverdue, access_reviews_open: k.accessReviewsOpen, jml_pending: k.jmlPending, failed_logins_7d: k.failedLogins7d, hr_mfa_pct: k.hrMfaPct };
  const r = run('INSERT INTO management_reviews (review_date, attendees, inputs, kpi_snapshot, created_by, created_at) VALUES (?,?,?,?,?,?)', d, att, '{}', JSON.stringify(snap), req.user!.id, iso());
  audit(req, 'review.created', 'management_review', r.id); back(req, res, `/isms/reviews/${r.id}`, 'Review created. Complete the inputs and outputs, then finalise.');
});
ismsOpsRouter.get('/isms/reviews/:id', needPerm('isms.manage'), (req, res) => {
  const m = get('SELECT * FROM management_reviews WHERE id = ?', idParam(req)); if (!m) return notFound(req, res);
  const inp = JSON.parse(m.inputs || '{}'); const snap = JSON.parse(m.kpi_snapshot || '{}'); const draft = m.status === 'draft';
  const prevOpen = all("SELECT ref, description, due_date FROM corrective_actions WHERE source_type = 'review' AND status IN ('open','in_progress')");
  res.send(render(req, `Management review ${fmtDate(m.review_date)}`, html`<p>${statusBadge(m.status)} · attendees: ${m.attendees}</p>
  <div class="card"><h2>KPI snapshot (clause 9.3.2 d)</h2><dl class="kv">${Object.entries(snap).map(([k, v]) => html`<dt>${k.replace(/_/g, ' ')}</dt><dd>${String(v)}</dd>`)}</dl></div>
  ${prevOpen.length ? html`<div class="card"><h2>Open actions from earlier reviews</h2>${table(['Ref', 'Action', 'Due'], prevOpen.map((p) => [p.ref, p.description, fmtDate(p.due_date)]))}</div>` : ''}
  ${draft ? form(req.sess!.csrf, `/isms/reviews/${m.id}`, html`<div class="card"><h2>Inputs (9.3.2)</h2>${INPUTS.map(([k, lab]) => textarea(k, lab, inp[k] ?? '', { rows: 2 }))}</div>
    <div class="card"><h2>Outputs (9.3.3)</h2>${textarea('decisions', 'Decisions on improvement opportunities, changes to the ISMS, resource needs', m.decisions, { rows: 4 })}${textarea('outputs', 'Conclusions on suitability, adequacy and effectiveness of the ISMS', m.outputs, { rows: 3 })}
    <button class="btn" name="finalise" value="0">Save draft</button> <button class="btn primary" name="finalise" value="1">Finalise (locks the record)</button></div>`)
    : html`<div class="card"><h2>Inputs</h2><dl class="kv">${INPUTS.map(([k, lab]) => html`<dt>${lab}</dt><dd>${inp[k] || '—'}</dd>`)}</dl></div><div class="card"><h2>Outputs</h2><p><b>Decisions:</b> ${nl2br(m.decisions)}</p><p><b>Conclusions:</b> ${nl2br(m.outputs)}</p></div>`}
  <div class="card"><h2>Actions arising</h2>${form(req.sess!.csrf, '/isms/actions', html`<input type="hidden" name="source_type" value="review"><input type="hidden" name="source_id" value="${m.id}"><input type="hidden" name="back" value="/isms/reviews/${m.id}"><div class="grid2">${textarea('description', 'Action', '', { required: true, rows: 2 })}${select('owner_id', 'Owner', empOptions(hrUsers()), req.user!.id)}${input('due_date', 'Due', addDays(today(), 60), { type: 'date', required: true })}</div>${button('Add action')}`)}
  ${table(['Ref', 'Action', 'Due', 'Status'], all("SELECT * FROM corrective_actions WHERE source_type = 'review' AND source_id = ?", m.id).map((c) => [html`<a href="/isms/actions/${c.id}">${c.ref}</a>`, c.description, fmtDate(c.due_date), statusBadge(c.status)]), { empty: 'None.' })}</div>`, { classification: 'Confidential' }));
});
ismsOpsRouter.post('/isms/reviews/:id', needPerm('isms.manage'), (req, res) => {
  const id = idParam(req), b = body(req); const m = get('SELECT * FROM management_reviews WHERE id = ?', id); if (!m) return notFound(req, res);
  if (m.status === 'final') return forbidden(req, res, 'finalised management review is locked');
  const inputs: Record<string, string> = {}; for (const [k] of INPUTS) inputs[k] = S(b[k], 2000);
  const fin = B(b.finalise) || b.finalise === '1';
  if (fin && (!S(b.decisions, 3000) || !S(b.outputs, 3000))) return back(req, res, `/isms/reviews/${id}`, 'Decisions and conclusions are required to finalise.', 'err');
  run('UPDATE management_reviews SET inputs = ?, decisions = ?, outputs = ?, status = ? WHERE id = ?', JSON.stringify(inputs), S(b.decisions, 3000), S(b.outputs, 3000), fin ? 'final' : 'draft', id);
  audit(req, fin ? 'review.finalised' : 'review.saved', 'management_review', id); back(req, res, `/isms/reviews/${id}`, fin ? 'Review finalised and locked.' : 'Draft saved.');
});
void isHR;
