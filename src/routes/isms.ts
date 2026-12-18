import { Router } from 'express';
import { config } from '../config.ts';
import { all, get, run, tx, setRef } from '../db.ts';
import { audit, verifyAuditChain, changes } from '../audit.ts';
import { isHR } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, oneOf, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, statusBadge, classBadge, fmtDate, fmtTs, opts, raw } from '../views.ts';
import { fullName, empOptions, hrUsers, jml, deactivateEmployee, toCsv, activeEmployees, PII_FIELDS } from '../lib.ts';
import { today, addDays, addMonths, iso, now } from '../clock.ts';
import { ackStats } from './policies.ts';
import { awarenessStats } from './training.ts';
import { runRetention } from '../retention.ts';
import { ANNEX_A } from '../isms/annexA.ts';

export const ismsRouter = Router();

export const riskLevel = (s: number) => (s >= 15 ? 'High' : s >= 8 ? 'Medium' : 'Low');
const levelBadge = (s: number) => html`<span class="badge ${s >= 15 ? 'bad' : s >= 8 ? 'warn' : 'ok'}">${riskLevel(s)} (${s})</span>`;

/** ISMS performance indicators (clause 9.1) — also snapshotted into management reviews (9.3.2). */
export function kpis() {
  const chain = verifyAuditChain();
  const ackDocs = all("SELECT d.id FROM documents d WHERE d.requires_ack = 1 AND d.status = 'active'");
  let ackPct = 100;
  if (ackDocs.length) {
    const pcts = ackDocs.map((d) => { const v = get(`SELECT id FROM document_versions WHERE document_id = ? AND status = 'published' AND effective_date <= ? ORDER BY effective_date DESC, id DESC LIMIT 1`, d.id, today()); return v ? ackStats(v.id).pct : 0; });
    ackPct = Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length);
  }
  const week = new Date(now().getTime() - 7 * 86400e3).toISOString();
  const hrTotal = get<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE role = 'hr' AND status != 'left'")!.n;
  const hrMfa = get<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE role = 'hr' AND status != 'left' AND mfa_enabled = 1")!.n;
  return {
    chain, ackPct, awareness: awarenessStats(),
    openIncidents: get<{ n: number }>("SELECT COUNT(*) n FROM incidents WHERE status != 'closed'")!.n,
    highIncidents: get<{ n: number }>("SELECT COUNT(*) n FROM incidents WHERE status != 'closed' AND severity IN ('High','Critical')")!.n,
    overdueActions: get<{ n: number }>("SELECT COUNT(*) n FROM corrective_actions WHERE status IN ('open','in_progress') AND due_date < ?", today())!.n,
    openActions: get<{ n: number }>("SELECT COUNT(*) n FROM corrective_actions WHERE status IN ('open','in_progress')")!.n,
    highRisks: get<{ n: number }>("SELECT COUNT(*) n FROM risks WHERE status != 'closed' AND COALESCE(res_score, score) >= 15")!.n,
    openRisks: get<{ n: number }>("SELECT COUNT(*) n FROM risks WHERE status != 'closed'")!.n,
    docsOverdue: all("SELECT d.review_months, v.effective_date FROM documents d JOIN document_versions v ON v.id = (SELECT id FROM document_versions WHERE document_id = d.id AND status = 'published' AND effective_date <= ? ORDER BY effective_date DESC, id DESC LIMIT 1) WHERE d.status = 'active'", today()).filter((d) => addMonths(d.effective_date, d.review_months) < today()).length,
    accessReviewsOpen: get<{ n: number }>("SELECT COUNT(*) n FROM access_reviews WHERE status = 'open'")!.n,
    lastAccessReview: get<{ d: string | null }>("SELECT MAX(completed_at) d FROM access_reviews WHERE status = 'completed'")!.d,
    jmlPending: get<{ n: number }>("SELECT COUNT(*) n FROM jml_events WHERE status = 'pending'")!.n,
    failedLogins7d: get<{ n: number }>("SELECT COUNT(*) n FROM audit_log WHERE action = 'auth.login_failed' AND ts > ?", week)!.n,
    deniedAccess7d: get<{ n: number }>("SELECT COUNT(*) n FROM audit_log WHERE action = 'access.denied' AND ts > ?", week)!.n,
    locked: get<{ n: number }>('SELECT COUNT(*) n FROM employees WHERE locked_until > ?', iso())!.n,
    hrMfaPct: hrTotal ? Math.round((hrMfa / hrTotal) * 100) : 100,
    leaversActive: get<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE status = 'left' AND is_active = 1")!.n,
    nextAudit: get<{ d: string | null }>("SELECT MIN(planned_date) d FROM audits WHERE status != 'completed'")!.d,
    lastReview: get<{ d: string | null }>("SELECT MAX(review_date) d FROM management_reviews WHERE status = 'final'")!.d,
  };
}

ismsRouter.get('/isms', needPerm('isms.manage'), (req, res) => {
  const k = kpis(); const bad = (c: boolean) => (c ? 'bad' : 'ok');
  const tile = (label: string, value: unknown, cls: string, href?: string, sub = '') => html`<a class="tile ${cls}" href="${href ?? '#'}"><span class="tv">${value}</span><span class="tl">${label}</span>${sub ? html`<small>${sub}</small>` : ''}</a>`;
  res.send(render(req, 'ISMS dashboard (ISO/IEC 27001:2022)', html`
  <p class="muted">Performance evaluation indicators for clause 9.1 and management-review input (9.3.2). Traceability to every clause and Annex A control: <code>docs/ISO27001-traceability.md</code>.</p>
  <div class="tiles">
  ${tile('Audit-log integrity', k.chain.ok ? 'Intact' : 'BROKEN', bad(!k.chain.ok), '/isms/audit-log', `${k.chain.count} events chained`)}
  ${tile('Policy acknowledgement', k.ackPct + '%', k.ackPct >= 95 ? 'ok' : k.ackPct >= 80 ? 'warn' : 'bad', '/isms/documents', 'mandatory ISMS documents')}
  ${tile('Awareness training (12 mo)', k.awareness.pct + '%', k.awareness.pct >= 95 ? 'ok' : k.awareness.pct >= 80 ? 'warn' : 'bad', '/training', `${k.awareness.done}/${k.awareness.total} staff`)}
  ${tile('Open incidents', k.openIncidents, k.highIncidents ? 'bad' : k.openIncidents ? 'warn' : 'ok', '/isms/incidents', `${k.highIncidents} high / critical`)}
  ${tile('Overdue corrective actions', k.overdueActions, bad(k.overdueActions > 0), '/isms/actions', `${k.openActions} open in total`)}
  ${tile('High residual risks', k.highRisks, bad(k.highRisks > 0), '/isms/risks', `${k.openRisks} open risks`)}
  ${tile('Documents overdue for review', k.docsOverdue, bad(k.docsOverdue > 0), '/isms/documents')}
  ${tile('Access reviews open', k.accessReviewsOpen, k.accessReviewsOpen ? 'warn' : 'ok', '/isms/access-reviews', k.lastAccessReview ? 'last completed ' + fmtDate(k.lastAccessReview) : 'none completed yet')}
  ${tile('JML events to confirm', k.jmlPending, k.jmlPending ? 'warn' : 'ok', '/isms/jml')}
  ${tile('Leavers with active access', k.leaversActive, bad(k.leaversActive > 0), '/isms/jml')}
  ${config.mfaEnabled ? tile('HR accounts with MFA', k.hrMfaPct + '%', bad(k.hrMfaPct < 100), '/directory') : tile('Two-step verification', 'Off', 'warn', undefined, 'temporarily disabled (MFA_ENABLED=0)')}
  ${tile('Failed logins (7 days)', k.failedLogins7d, k.failedLogins7d > 20 ? 'warn' : 'ok', '/isms/audit-log?action=auth.login_failed', `${k.locked} locked now`)}
  ${tile('Access denied (7 days)', k.deniedAccess7d, k.deniedAccess7d > 10 ? 'warn' : 'ok', '/isms/audit-log?action=access.denied')}
  ${tile('Next internal audit', k.nextAudit ? fmtDate(k.nextAudit) : 'none planned', k.nextAudit ? 'ok' : 'warn', '/isms/audits')}
  ${tile('Last management review', k.lastReview ? fmtDate(k.lastReview) : 'none', k.lastReview && k.lastReview > addMonths(today(), -12) ? 'ok' : 'warn', '/isms/reviews')}
  </div>`, { classification: 'Confidential', wide: true }));
});

/* ---------- context, scope, roles, objectives, communication (clauses 4, 5.3, 6.2, 7.4), as defined in the company ISMS Manual ---------- */
const KINDS: Record<string, { label: string; clause: string; help: string }> = {
  scope: { label: 'ISMS scope', clause: '4.3', help: 'Boundaries and applicability of the ISMS, including interfaces and dependencies.' },
  internal_issue: { label: 'Internal issues', clause: '4.1', help: 'Internal matters relevant to the ISMS purpose (culture, structure, systems, capability).' },
  external_issue: { label: 'External issues', clause: '4.1', help: 'Legal, market, technological and threat-environment matters.' },
  interested_party: { label: 'Interested parties & requirements', clause: '4.2 / A.5.31', help: 'Management, customers, suppliers, regulators and employees, with their requirements (including legal and regulatory ones).' },
  role: { label: 'ISMS roles & responsibilities', clause: '5.3', help: 'Who is responsible and authorised for what in the ISMS.' },
  objective: { label: 'Security objectives', clause: '6.2', help: 'Measurable objectives with owner, measure and target; monitored in clause 9.1.' },
  communication: { label: 'Communication plan', clause: '7.4', help: 'What, when, with whom and how security matters are communicated.' },
};
ismsRouter.get('/isms/context', needPerm('isms.manage'), (req, res) => {
  const kind = oneOf(req.query.kind, Object.keys(KINDS) as any) ?? 'scope'; const meta = KINDS[kind];
  const rows = all('SELECT r.*, e.first_name, e.last_name FROM isms_records r LEFT JOIN employees e ON e.id = r.owner_id WHERE r.kind = ? ORDER BY r.status, r.id', kind);
  const showMeasure = kind === 'objective';
  res.send(render(req, 'ISMS context, leadership & planning', html`
  <p class="tabs">${Object.entries(KINDS).map(([k, m]) => html`<a class="tab ${k === kind ? 'active' : ''}" href="/isms/context?kind=${k}">${m.label}</a>`)}</p>
  <div class="card"><h2>${meta.label} <small class="muted">clause ${meta.clause}</small></h2><p class="muted">${meta.help}</p>
  ${table(['Title', 'Description', 'Owner', ...(showMeasure ? ['Measure', 'Target'] : []), 'Review', 'Status', ''], rows.map((r) => [r.title, r.description ?? '', r.first_name ? `${r.first_name} ${r.last_name}` : '—', ...(showMeasure ? [r.measure ?? '', r.target ?? ''] : []), fmtDate(r.review_date), statusBadge(r.status === 'archived' ? 'retired' : r.status),
    form(req.sess!.csrf, `/isms/context/${r.id}/toggle`, button(r.status === 'archived' ? 'Reactivate' : 'Archive'), { cls: 'inline' })]), { empty: 'Nothing recorded yet.' })}</div>
  <div class="card"><h2>Add</h2>${form(req.sess!.csrf, '/isms/context', html`<input type="hidden" name="kind" value="${kind}"><div class="grid2">${input('title', 'Title', '', { required: true })}${select('owner_id', 'Owner', empOptions(hrUsers()), req.user!.id)}
  ${showMeasure ? html`${input('measure', 'Measure (KPI)')}${input('target', 'Target')}` : ''}${input('review_date', 'Next review', addMonths(today(), 12), { type: 'date' })}</div>${textarea('description', 'Description', '', { rows: 3 })}${button('Add', 'primary')}`)}</div>`, { classification: 'Confidential' }));
});
ismsRouter.post('/isms/context', needPerm('isms.manage'), (req, res) => {
  const b = body(req); const kind = oneOf(b.kind, Object.keys(KINDS) as any); const title = S(b.title, 150);
  if (!kind || !title) return back(req, res, '/isms/context', 'Title is required.', 'err');
  const r = run('INSERT INTO isms_records (kind, title, description, owner_id, measure, target, review_date, created_at) VALUES (?,?,?,?,?,?,?,?)', kind, title, S(b.description, 1000), I(b.owner_id), S(b.measure, 200), S(b.target, 200), S(b.review_date, 10) || null, iso());
  audit(req, 'isms.record_created', 'isms_record', r.id, { kind, title }); back(req, res, `/isms/context?kind=${kind}`, 'Added.');
});
ismsRouter.post('/isms/context/:id/toggle', needPerm('isms.manage'), (req, res) => {
  const r = get('SELECT * FROM isms_records WHERE id = ?', idParam(req)); if (!r) return notFound(req, res);
  run('UPDATE isms_records SET status = ? WHERE id = ?', r.status === 'archived' ? 'active' : 'archived', r.id); audit(req, 'isms.record_toggled', 'isms_record', r.id, { kind: r.kind }); back(req, res, `/isms/context?kind=${r.kind}`, 'Updated.');
});

/* ---------- risk register (6.1.2, 6.1.3, 8.2, 8.3) ---------- */
const scale = (n: string) => select(n, n === 'likelihood' ? 'Likelihood (1 rare – 5 almost certain)' : 'Impact (1 minor – 5 severe)', [1, 2, 3, 4, 5].map((x) => [x, String(x)] as [number, string]), 3, { required: true });
ismsRouter.get('/isms/risks', needPerm('isms.manage'), (req, res) => {
  const rows = all('SELECT r.*, e.first_name, e.last_name FROM risks r LEFT JOIN employees e ON e.id = r.owner_id ORDER BY COALESCE(r.res_score, r.score) DESC, r.id');
  const grid = [5, 4, 3, 2, 1].map((l) => [1, 2, 3, 4, 5].map((i) => rows.filter((r) => r.status !== 'closed' && r.likelihood === l && r.impact === i).length));
  res.send(render(req, 'Risk register', html`
  <div class="card"><h2>Inherent risk heat-map (open risks)</h2><table class="heat"><tbody>${grid.map((row, ri) => html`<tr><th>L${5 - ri}</th>${row.map((n, ci) => html`<td class="h${(5 - ri) * (ci + 1) >= 15 ? 'hi' : (5 - ri) * (ci + 1) >= 8 ? 'md' : 'lo'}">${n || ''}</td>`)}</tr>`)}</tbody><tfoot><tr><th></th>${[1, 2, 3, 4, 5].map((i) => html`<th>I${i}</th>`)}</tr></tfoot></table>
  <p class="muted small">Score = likelihood × impact. High ≥ 15, Medium 8–14, Low < 8. Risk acceptance level is set by management in the risk methodology document.</p></div>
  ${table(['Ref', 'Risk', 'Asset', 'Inherent', 'Treatment', 'Residual', 'Owner', 'Status', 'Review'], rows.map((r) => [html`<a href="/isms/risks/${r.id}">${r.ref}</a>`, r.title, r.asset, levelBadge(r.score), r.treatment, r.res_score ? levelBadge(r.res_score) : '—', r.first_name ? `${r.first_name} ${r.last_name}` : '—', statusBadge(r.status), html`<span class="${r.review_date && r.review_date < today() ? 'overdue' : ''}">${fmtDate(r.review_date)}</span>`]))}
  <div class="card"><h2>Add risk</h2>${form(req.sess!.csrf, '/isms/risks', html`<div class="grid2">${input('title', 'Risk title', '', { required: true })}${input('asset', 'Information asset', '', { required: true })}${input('threat', 'Threat', '', { required: true })}${input('vulnerability', 'Vulnerability')}
  ${scale('likelihood')}${scale('impact')}${select('treatment', 'Treatment option', opts(['mitigate', 'accept', 'transfer', 'avoid']), 'mitigate')}${select('owner_id', 'Risk owner', empOptions(hrUsers()), req.user!.id)}${input('controls', 'Controls (Annex A refs)', '', { attrs: 'placeholder="A.8.5, A.5.15"' })}${input('review_date', 'Next review', addMonths(today(), 6), { type: 'date' })}</div>${textarea('treatment_plan', 'Treatment plan', '', { rows: 2 })}${button('Add risk', 'primary')}`)}</div>`, { classification: 'Confidential', wide: true }));
});
ismsRouter.post('/isms/risks', needPerm('isms.manage'), (req, res) => {
  const b = body(req); const L = I(b.likelihood), M = I(b.impact), t = oneOf(b.treatment, ['mitigate', 'accept', 'transfer', 'avoid'] as const);
  if (!S(b.title, 150) || !S(b.asset, 100) || !S(b.threat, 200) || !L || !M || L < 1 || L > 5 || M < 1 || M > 5 || !t) return back(req, res, '/isms/risks', 'Title, asset, threat, likelihood, impact and treatment are required.', 'err');
  const r = run('INSERT INTO risks (title, asset, threat, vulnerability, likelihood, impact, score, treatment, treatment_plan, controls, owner_id, review_date, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    S(b.title, 150), S(b.asset, 100), S(b.threat, 200), S(b.vulnerability, 200), L, M, L * M, t, S(b.treatment_plan, 1000), S(b.controls, 200), I(b.owner_id), S(b.review_date, 10) || null, iso());
  setRef('risks', r.id, 'RISK'); audit(req, 'risk.created', 'risk', r.id, { score: L * M }); back(req, res, `/isms/risks/${r.id}`, 'Risk added.');
});
ismsRouter.get('/isms/risks/:id', needPerm('isms.manage'), (req, res) => {
  const r = get('SELECT * FROM risks WHERE id = ?', idParam(req)); if (!r) return notFound(req, res);
  const sc = (n: string, v: unknown, lab: string, blank = false) => select(n, lab, [1, 2, 3, 4, 5].map((x) => [x, String(x)] as [number, string]), v ?? '', blank ? { blank: '—' } : { required: true });
  res.send(render(req, `${r.ref}: ${r.title}`, html`<div class="card"><p>Asset: <b>${r.asset}</b> · Threat: ${r.threat} · Vulnerability: ${r.vulnerability ?? '—'}</p><p>Inherent ${levelBadge(r.score)} · Residual ${r.res_score ? levelBadge(r.res_score) : '—'} ${r.accepted_by ? html`· accepted by ${fullName(get('SELECT * FROM employees WHERE id = ?', r.accepted_by) as any)}` : ''}</p>
  ${form(req.sess!.csrf, `/isms/risks/${r.id}`, html`<div class="grid2">${sc('likelihood', r.likelihood, 'Likelihood')}${sc('impact', r.impact, 'Impact')}${select('treatment', 'Treatment', opts(['mitigate', 'accept', 'transfer', 'avoid']), r.treatment)}
  ${select('status', 'Status', opts(['open', 'treating', 'accepted', 'closed']), r.status)}${sc('res_likelihood', r.res_likelihood, 'Residual likelihood', true)}${sc('res_impact', r.res_impact, 'Residual impact', true)}
  ${input('controls', 'Controls (Annex A refs)', r.controls ?? '')}${input('review_date', 'Next review', r.review_date ?? '', { type: 'date' })}</div>${textarea('treatment_plan', 'Treatment plan', r.treatment_plan, { rows: 3 })}${button('Save', 'primary')}`)}
  <p class="muted small">Setting status to "accepted" records you as the person accepting the residual risk; risk owners and management must agree this in the review.</p></div>`, { classification: 'Confidential' }));
});
ismsRouter.post('/isms/risks/:id', needPerm('isms.manage'), (req, res) => {
  const id = idParam(req), b = body(req); const r = get('SELECT * FROM risks WHERE id = ?', id); if (!r) return notFound(req, res);
  const L = I(b.likelihood), M = I(b.impact), rl = I(b.res_likelihood), rm = I(b.res_impact), t = oneOf(b.treatment, ['mitigate', 'accept', 'transfer', 'avoid'] as const), st = oneOf(b.status, ['open', 'treating', 'accepted', 'closed'] as const);
  if (!L || !M || !t || !st || L < 1 || L > 5 || M < 1 || M > 5 || (rl ? rl < 1 || rl > 5 : false) || (rm ? rm < 1 || rm > 5 : false)) return back(req, res, `/isms/risks/${id}`, 'Invalid values.', 'err');
  const res_score = rl && rm ? rl * rm : null;
  run('UPDATE risks SET likelihood=?, impact=?, score=?, treatment=?, status=?, res_likelihood=?, res_impact=?, res_score=?, controls=?, review_date=?, treatment_plan=?, accepted_by = ? WHERE id=?', L, M, L * M, t, st, rl, rm, res_score, S(b.controls, 200), S(b.review_date, 10) || null, S(b.treatment_plan, 1000), st === 'accepted' ? req.user!.id : r.accepted_by, id);
  audit(req, 'risk.updated', 'risk', id, changes(r, { likelihood: L, impact: M, treatment: t, status: st, res_score })); back(req, res, `/isms/risks/${id}`, 'Risk updated.');
});

/* ---------- Statement of Applicability (6.1.3 d) ---------- */
ismsRouter.get('/isms/soa', needPerm('isms.manage'), (req, res) => {
  const theme = S(req.query.theme, 30); const rows = all('SELECT * FROM soa_controls ORDER BY CAST(substr(id, 3, instr(substr(id,3), \'.\') - 1) AS INTEGER), CAST(substr(id, instr(substr(id,3), \'.\') + 3) AS INTEGER)').filter((c) => !theme || c.theme === theme);
  const KIND: Record<string, string> = { software: 'App', mixed: 'App + organisation', org: 'Organisational', 'n/a': 'N/A' };
  res.send(render(req, 'Statement of Applicability — ISO/IEC 27001:2022 Annex A', html`
  <p class="muted">All 93 Annex A controls. "App" = satisfied by software features; "App + organisation" = the app supports it but people/process must also act; "Organisational" = outside software (flagged). <b>Status for organisational controls is a placeholder until the ISMS owner confirms it.</b> Full mapping: <code>docs/ISO27001-traceability.md</code>.</p>
  <form method="get" class="filters">${select('theme', 'Theme', opts(['Organizational', 'People', 'Physical', 'Technological']), theme, { blank: 'All' })}${button('Filter')}</form>
  ${table(['Control', 'Name', 'Type', 'Applicable', 'Status', 'How the app / organisation addresses it', 'Where'], rows.map((c) => [c.id, c.name, KIND[c.kind], c.applicable ? 'Yes' : html`No<br><small>${c.justification}</small>`, statusBadge(c.status), html`<small>${c.implementation}</small>`, html`<small>${c.location ?? ''}</small>`]), { cls: 'soa' })}
  <div class="card"><h2>Update a control</h2>${form(req.sess!.csrf, '/isms/soa', html`<div class="grid2">${select('id', 'Control', ANNEX_A.map((c) => [c.id, `${c.id} ${c.name}`] as [string, string]), '', { required: true })}${select('status', 'Status', opts(['implemented', 'partial', 'planned', 'not_applicable']), 'implemented')}</div>${textarea('justification', 'Justification for inclusion / exclusion', '', { rows: 2 })}${textarea('implementation', 'Implementation note / evidence reference', '', { rows: 2 })}${button('Save', 'primary')}`)}</div>`, { classification: 'Confidential', wide: true }));
});
ismsRouter.post('/isms/soa', needPerm('isms.manage'), (req, res) => {
  const b = body(req); const id = S(b.id, 10); const c = get('SELECT * FROM soa_controls WHERE id = ?', id); const st = oneOf(b.status, ['implemented', 'partial', 'planned', 'not_applicable'] as const);
  if (!c || !st) return back(req, res, '/isms/soa', 'Invalid control.', 'err');
  run('UPDATE soa_controls SET status = ?, applicable = ?, justification = COALESCE(NULLIF(?, \'\'), justification), implementation = COALESCE(NULLIF(?, \'\'), implementation) WHERE id = ?', st, st === 'not_applicable' ? 0 : 1, S(b.justification, 500), S(b.implementation, 800), id);
  audit(req, 'soa.updated', 'soa_control', id, { status: st }); back(req, res, '/isms/soa', 'Control updated.');
});

/* ---------- audit log viewer (A.8.15) ---------- */
ismsRouter.get('/isms/audit-log', needPerm('audit.view'), (req, res) => {
  const f = { action: S(req.query.action, 60), actor: S(req.query.actor, 80), from: S(req.query.from, 10), to: S(req.query.to, 10), page: Math.max(1, I(req.query.page) ?? 1) };
  const where: string[] = []; const p: any[] = [];
  const like = (s: string) => '%' + s.replace(/[%_\\]/g, '\\$&') + '%';
  if (f.action) { where.push("action LIKE ? ESCAPE '\\'"); p.push(like(f.action)); }
  if (f.actor) { where.push("actor_label LIKE ? ESCAPE '\\'"); p.push(like(f.actor)); }
  if (f.from) { where.push('ts >= ?'); p.push(f.from); } if (f.to) { where.push('ts < ?'); p.push(addDays(f.to, 1)); }
  const W = where.length ? 'WHERE ' + where.join(' AND ') : ''; const per = 50;
  const total = get<{ n: number }>(`SELECT COUNT(*) n FROM audit_log ${W}`, ...p)!.n;
  const rows = all(`SELECT * FROM audit_log ${W} ORDER BY seq DESC LIMIT ${per} OFFSET ${(f.page - 1) * per}`, ...p);
  const chain = verifyAuditChain(); audit(req, 'audit_log.viewed', 'audit_log', null, { filters: Object.entries(f).filter(([k, v]) => v && k !== 'page').map(([k]) => k) });
  const qs = (page: number) => new URLSearchParams({ ...Object.fromEntries(Object.entries(f).filter(([k, v]) => v && k !== 'page').map(([k, v]) => [k, String(v)])), page: String(page) }).toString();
  res.send(render(req, 'Audit log', html`
  <div class="card ${chain.ok ? 'okbox' : 'badbox'}"><b>Chain verification:</b> ${chain.ok ? html`intact — ${chain.count} events, head hash <code>${chain.head.slice(0, 16)}…</code>` : html`<b>BROKEN at event #${chain.brokenAt}</b> (${chain.reason}). Treat as a security incident.`}
  <p class="muted small">Every event is chained with an HMAC of the previous one and database triggers reject UPDATE/DELETE. Record the head hash periodically somewhere the application cannot write (organisational control) to also detect truncation.</p></div>
  <form method="get" class="filters">${input('action', 'Action contains', f.action, { hint: 'e.g. auth.login_failed' })}${input('actor', 'Actor contains', f.actor)}${input('from', 'From', f.from, { type: 'date' })}${input('to', 'To', f.to, { type: 'date' })}${button('Filter')}</form>
  <p><a class="btn" href="/isms/audit-log/export.csv?${qs(1)}">Export CSV (filtered)</a> ${total} event(s)</p>
  ${table(['#', 'Time (UTC)', 'Actor', 'Action', 'Entity', 'Detail', 'IP'], rows.map((r) => [r.seq, r.ts.slice(0, 19).replace('T', ' '), r.actor_label, html`<code>${r.action}</code>`, r.entity ? `${r.entity}${r.entity_id ? ' #' + r.entity_id : ''}` : '', html`<small>${r.detail ?? ''}</small>`, r.ip ?? '']))}
  <p>${f.page > 1 ? html`<a class="btn" href="/isms/audit-log?${qs(f.page - 1)}">← Newer</a>` : ''} ${f.page * per < total ? html`<a class="btn" href="/isms/audit-log?${qs(f.page + 1)}">Older →</a>` : ''}</p>`, { classification: 'Restricted', wide: true }));
});
ismsRouter.get('/isms/audit-log/export.csv', needPerm('audit.view'), (req, res) => {
  const rows = all('SELECT * FROM audit_log ORDER BY seq DESC LIMIT 20000');
  audit(req, 'audit_log.exported', 'audit_log', null, `${rows.length} rows`);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="audit-log.csv"' }).send(toCsv([['seq', 'ts', 'actor', 'action', 'entity', 'entity_id', 'detail', 'ip', 'hash'], ...rows.map((r) => [r.seq, r.ts, r.actor_label, r.action, r.entity, r.entity_id, r.detail, r.ip, r.hash])]));
});

/* ---------- access reviews (A.5.18, A.8.2) ---------- */
ismsRouter.get('/isms/access-reviews', needPerm('access.review'), (req, res) => {
  const reviews = all('SELECT a.*, (SELECT COUNT(*) FROM access_review_items WHERE review_id = a.id) n, (SELECT COUNT(*) FROM access_review_items WHERE review_id = a.id AND decision = \'pending\') p FROM access_reviews a ORDER BY a.id DESC');
  res.send(render(req, 'Access reviews', html`<p class="muted">Periodic review (e.g. quarterly) that every active account still needs its role. You cannot review your own account.</p>
  ${table(['Review', 'Started', 'Status', 'Accounts', 'Pending', ''], reviews.map((r) => [html`<a href="/isms/access-reviews/${r.id}">${r.name}</a>`, fmtDate(r.created_at), statusBadge(r.status), r.n, r.p, html`<a class="btn" href="/isms/access-reviews/${r.id}">Open</a>`]), { empty: 'No reviews yet.' })}
  <div class="card"><h2>Start a review</h2>${form(req.sess!.csrf, '/isms/access-reviews', html`${input('name', 'Name', 'Access review ' + today().slice(0, 7), { required: true })}${button('Snapshot all active accounts', 'primary')}`)}</div>`, { classification: 'Confidential' }));
});
ismsRouter.post('/isms/access-reviews', needPerm('access.review'), (req, res) => {
  const name = S(body(req).name, 80); if (!name) return back(req, res, '/isms/access-reviews', 'Name required.', 'err');
  const id = tx(() => { const r = run('INSERT INTO access_reviews (name, created_by, created_at) VALUES (?,?,?)', name, req.user!.id, iso());
    for (const e of all("SELECT * FROM employees WHERE status != 'left' AND is_active = 1")) run('INSERT INTO access_review_items (review_id, employee_id, role_snapshot, last_login) VALUES (?,?,?,?)', r.id, e.id, `${e.role} · ${e.designation}`, e.last_login_at); return r.id; });
  audit(req, 'access_review.started', 'access_review', id, { name }); back(req, res, `/isms/access-reviews/${id}`, 'Review started.');
});
ismsRouter.get('/isms/access-reviews/:id', needPerm('access.review'), (req, res) => {
  const id = idParam(req); const r = get('SELECT * FROM access_reviews WHERE id = ?', id); if (!r) return notFound(req, res);
  const items = all('SELECT i.*, e.first_name, e.last_name, e.role, e.status estatus, e.department, d.first_name df, d.last_name dl FROM access_review_items i JOIN employees e ON e.id = i.employee_id LEFT JOIN employees d ON d.id = i.reviewer_id WHERE i.review_id = ? ORDER BY (i.decision = \'pending\') DESC, e.first_name', id);
  const pending = items.filter((i) => i.decision === 'pending').length; const u = req.user!;
  res.send(render(req, r.name, html`<p>${statusBadge(r.status)} · ${pending} pending of ${items.length}</p>
  ${table(['Account', 'Department', 'Role at snapshot', 'Last sign-in', 'Decision', ''], items.map((i) => [fullName(i), i.department, i.role_snapshot, i.last_login ? fmtTs(i.last_login) : 'never', i.decision === 'pending' ? statusBadge('pending') : html`${statusBadge(i.decision)} <small>by ${i.df} ${i.dl}: ${i.note ?? ''}</small>`,
    i.decision === 'pending' && r.status === 'open' ? (i.employee_id === u.id ? html`<small class="muted">another HR user must review your access</small>` : form(req.sess!.csrf, `/isms/access-reviews/items/${i.id}`, html`<input name="note" placeholder="Note (required for change / revoke)" maxlength="200"><button class="btn ok" name="decision" value="keep">Keep</button> <button class="btn" name="decision" value="change">Needs change</button> <button class="btn danger" name="decision" value="revoke">Revoke</button>`, { cls: 'inline' })) : '']))}
  ${r.status === 'open' ? form(req.sess!.csrf, `/isms/access-reviews/${id}/complete`, button('Complete review', 'primary'), { confirm: 'Complete this review? All accounts must be decided.' }) : html`<p>Completed ${fmtTs(r.completed_at)}.</p>`}`, { classification: 'Confidential' }));
});
ismsRouter.post('/isms/access-reviews/items/:id', needPerm('access.review'), (req, res) => {
  const it = get('SELECT i.*, r.status rstatus FROM access_review_items i JOIN access_reviews r ON r.id = i.review_id WHERE i.id = ?', idParam(req)); if (!it) return notFound(req, res);
  if (it.employee_id === req.user!.id) return forbidden(req, res, 'self access review');
  const d = oneOf(body(req).decision, ['keep', 'change', 'revoke'] as const), note = S(body(req).note, 200);
  if (it.decision !== 'pending' || it.rstatus !== 'open' || !d || (d !== 'keep' && !note)) return back(req, res, `/isms/access-reviews/${it.review_id}`, 'Choose a decision (a note is required for change / revoke).', 'err');
  run('UPDATE access_review_items SET decision = ?, note = ?, reviewer_id = ?, decided_at = ? WHERE id = ?', d, note || null, req.user!.id, iso(), it.id);
  if (d === 'revoke') deactivateEmployee(it.employee_id, { id: req.user!.id, label: req.user!.email, ip: req.ip }, 'access review: revoked');
  if (d === 'change') jml(it.employee_id, 'mover', `Access review requires change: ${note}`);
  audit(req, 'access_review.decision', 'access_review_item', it.id, { employee: it.employee_id, decision: d }); back(req, res, `/isms/access-reviews/${it.review_id}`, 'Decision recorded.');
});
ismsRouter.post('/isms/access-reviews/:id/complete', needPerm('access.review'), (req, res) => {
  const id = idParam(req); const p = get<{ n: number }>("SELECT COUNT(*) n FROM access_review_items WHERE review_id = ? AND decision = 'pending'", id)!.n;
  if (p) return back(req, res, `/isms/access-reviews/${id}`, `${p} account(s) still need a decision.`, 'err');
  run("UPDATE access_reviews SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'open'", iso(), id); audit(req, 'access_review.completed', 'access_review', id); back(req, res, `/isms/access-reviews/${id}`, 'Review completed.');
});

/* ---------- joiner-mover-leaver (A.5.16, A.5.18, A.6.5) ---------- */
ismsRouter.get('/isms/jml', needPerm('jml.manage'), (req, res) => {
  const ev = all('SELECT j.*, e.first_name, e.last_name FROM jml_events j JOIN employees e ON e.id = j.employee_id ORDER BY (j.status = \'pending\') DESC, j.id DESC LIMIT 100');
  const dormant = all("SELECT * FROM employees WHERE status != 'left' AND is_active = 1 AND ((last_login_at IS NOT NULL AND last_login_at < ?) OR (last_login_at IS NULL AND created_at < ?))", addDays(today(), -90), addDays(today(), -30));
  const leavers = all("SELECT * FROM employees WHERE status = 'left' AND is_active = 1");
  res.send(render(req, 'Joiner-mover-leaver access control', html`<p class="muted">Account lifecycle is tied to onboarding / offboarding and to changes of role, manager or department. Each event must be confirmed after access has been checked.</p>
  <div class="card"><h2>Control checks</h2><p>Leavers with active access: <b class="${leavers.length ? 'overdue' : ''}">${leavers.length}</b> · Dormant accounts (no sign-in 90 days): <b>${dormant.length}</b> ${dormant.map((d) => html`<a class="chip" href="/directory/${d.id}">${fullName(d)}</a> `)}</p></div>
  ${table(['When', 'Type', 'Employee', 'Detail', 'Status', ''], ev.map((e) => [fmtTs(e.created_at), html`<span class="badge">${e.kind}</span>`, html`<a href="/directory/${e.employee_id}">${fullName(e)}</a>`, e.detail, statusBadge(e.status),
    e.status === 'pending' ? (e.employee_id === req.user!.id ? html`<small class="muted">another HR user must confirm</small>` : form(req.sess!.csrf, `/isms/jml/${e.id}/confirm`, button('Confirm access checked', 'ok'), { cls: 'inline' })) : '']), { empty: 'No events.' })}`, { classification: 'Confidential' }));
});
ismsRouter.post('/isms/jml/:id/confirm', needPerm('jml.manage'), (req, res) => {
  const e = get('SELECT * FROM jml_events WHERE id = ?', idParam(req)); if (!e) return notFound(req, res);
  if (e.employee_id === req.user!.id) return forbidden(req, res, 'self-confirmation of JML event');
  run("UPDATE jml_events SET status = 'confirmed', confirmed_by = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'", req.user!.id, iso(), e.id); audit(req, 'jml.confirmed', 'jml_event', e.id, { kind: e.kind, employee: e.employee_id }); back(req, res, '/isms/jml', 'Confirmed.');
});

/* ---------- retention & classification register (A.5.33, A.8.10) ---------- */
const FIELD_REGISTER: Array<[string, string, string, string]> = [
  ['Employee name, work email, designation, department, reporting line', 'Internal', 'Plain text', 'Directory (all staff)'],
  ['Phone, home address, date of birth, emergency contact', 'Confidential', 'AES-256-GCM per field', 'Employee + HR only; access by others logged'],
  ['Password hashes, MFA secrets, recovery codes', 'Restricted', 'scrypt / AES-256-GCM / SHA-256', 'Never displayed or exported'],
  ['Appraisal ratings and comments', 'Restricted', 'Database (disk encryption advised)', 'Employee, reviewing manager, HR; manager rating released at close'],
  ['Leave, attendance, training, skills', 'Confidential', 'Database', 'Employee, manager (reports), HR'],
  ['HR policies and ISMS documents', 'Per document label', 'Files AES-256-GCM, SHA-256 integrity hash', 'Public/Internal: all staff; Confidential/Restricted: HR'],
  ['Audit log', 'Restricted', 'HMAC-chained, append-only', 'HR (audit.view); cannot be edited'],
];
ismsRouter.get('/isms/retention', needPerm('retention.manage'), (req, res) => {
  const rules = all('SELECT * FROM retention_rules ORDER BY entity'); const preview = req.query.preview === '1' ? runRetention({ id: req.user!.id, label: req.user!.email, ip: req.ip }, true) : null;
  res.send(render(req, 'Retention, deletion & data classification', html`<p class="muted">Retention periods below are <b>placeholders</b>: Legal/Compliance must confirm statutory periods before production use.</p>
  <div class="card"><h2>Retention schedule</h2>${table(['Record type', 'Retain (months)', 'Action', 'Basis', 'Last run', ''], rules.map((r) => [r.label, r.action === 'retain' ? r.retain_months : form(req.sess!.csrf, `/isms/retention/${r.entity}`, html`<input type="number" name="retain_months" value="${r.retain_months}" min="0" max="240" class="num"><button class="btn">Save</button>`, { cls: 'inline' }), r.action, r.basis ?? '', fmtTs(r.last_run), '']))}
  <p><a class="btn" href="/isms/retention?preview=1">Preview what is due (dry run)</a> ${form(req.sess!.csrf, '/isms/retention/run', button('Run retention now', 'danger'), { cls: 'inline', confirm: 'Permanently delete/anonymise all records past their retention period? This cannot be undone.' })}</p>
  ${preview ? html`<h3>Dry-run result</h3>${table(['Record type', 'Records due', 'Action'], preview.map((p) => [p.entity, p.affected, p.detail]))}` : ''}</div>
  <div class="card"><h2>Data classification register</h2>${table(['Data', 'Class', 'Protection at rest', 'Who can see it'], FIELD_REGISTER.map(([a, b, c, d]) => [a, classBadge(b === 'Per document label' ? 'Internal' : b), c, d]))}
  <p class="muted small">Personal-data fields are never written to the audit log: only their names (${PII_FIELDS.join(', ')}) are logged when changed.</p></div>`, { classification: 'Confidential' }));
});
ismsRouter.post('/isms/retention/run', needPerm('retention.manage'), (req, res) => {
  const r = runRetention({ id: req.user!.id, label: `${req.user!.first_name} ${req.user!.last_name} <${req.user!.email}>`, ip: req.ip }, false);
  back(req, res, '/isms/retention', 'Retention run complete: ' + (r.filter((x) => x.affected).map((x) => `${x.entity} ${x.affected}`).join(', ') || 'nothing was due') + '.');
});
ismsRouter.post('/isms/retention/:entity', needPerm('retention.manage'), (req, res) => {
  const r = get('SELECT * FROM retention_rules WHERE entity = ?', String(req.params.entity)); const m = I(body(req).retain_months);
  if (!r || r.action === 'retain' || m === null || m < 0 || m > 240) return back(req, res, '/isms/retention', 'Invalid retention period.', 'err');
  run('UPDATE retention_rules SET retain_months = ? WHERE entity = ?', m, r.entity); audit(req, 'retention.rule_changed', 'retention_rule', r.entity, { from: r.retain_months, to: m }); back(req, res, '/isms/retention', 'Rule saved.');
});
void isHR; void activeEmployees; void raw;
