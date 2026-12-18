import { Router } from 'express';
import { all, get } from '../db.ts';
import { can, isHR } from '../rbac.ts';
import { render } from '../http.ts';
import { html, fmtDate } from '../views.ts';
import { pendingAcks } from './policies.ts';
import { balance, canDecide } from './leave.ts';
import { today } from '../clock.ts';
import { thisYear, processLeavers } from '../lib.ts';
import { kpis } from './isms.ts';

export const dashboardRouter = Router();

dashboardRouter.get('/', (req, res) => {
  const u = req.user!; const t = today();
  if (isHR(u)) processLeavers({ id: u.id, label: u.email, ip: req.ip });
  const acks = pendingAcks(u.id);
  const tasks = get<{ n: number }>("SELECT COUNT(*) n FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id WHERE t.assignee_id = ? AND t.status = 'pending' AND c.status = 'open'", u.id)!.n;
  const overdueTasks = get<{ n: number }>("SELECT COUNT(*) n FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id WHERE t.assignee_id = ? AND t.status = 'pending' AND c.status = 'open' AND t.due_date < ?", u.id, t)!.n;
  const rec = get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', u.id, t);
  const leaveApprovals = can(u, 'leave.approve') ? all("SELECT r.id, r.employee_id FROM leave_requests r WHERE r.status = 'pending'").filter((r) => canDecide(u, r.employee_id)).length : 0;
  const regApprovals = can(u, 'attendance.approve') ? all("SELECT id, employee_id FROM regularisations WHERE status = 'pending'").filter((r) => canDecide(u, r.employee_id)).length : 0;
  const types = all('SELECT * FROM leave_types WHERE active = 1 AND requires_balance = 1 ORDER BY id');
  const apprNeed = all("SELECT a.id, c.name, c.status cs, a.self_submitted_at, a.mgr_submitted_at, a.employee_id, a.manager_id FROM appraisals a JOIN appraisal_cycles c ON c.id = a.cycle_id WHERE c.status IN ('self','manager')")
    .filter((a) => (a.cs === 'self' && a.employee_id === u.id && !a.self_submitted_at) || (a.cs === 'manager' && a.manager_id === u.id && !a.mgr_submitted_at && a.employee_id !== u.id));
  const mandatory = all(`SELECT t.id, t.title, t.session_date FROM training_attendees ta JOIN trainings t ON t.id = ta.training_id WHERE ta.employee_id = ? AND t.mandatory = 1 AND ta.completion = 'pending' AND t.status != 'cancelled'`, u.id);
  const bgvMine = get<{ status: string }>("SELECT status FROM bgv_records WHERE employee_id = ? AND status IN ('draft','correction')", u.id)
    ?? (get<{ n: number }>("SELECT COUNT(*) n FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id WHERE c.employee_id = ? AND c.kind = 'onboarding' AND c.status = 'open' AND t.status = 'pending' AND t.category = 'Compliance' AND lower(t.title) LIKE 'bgv%'", u.id)!.n && !get('SELECT 1 FROM bgv_records WHERE employee_id = ?', u.id) ? { status: 'none' } : undefined);
  const bgvReview = isHR(u) ? get<{ n: number }>("SELECT COUNT(*) n FROM bgv_records WHERE status = 'submitted'")!.n : 0;
  const k = isHR(u) ? kpis() : null;
  const upcoming = all("SELECT * FROM holidays WHERE date >= ? AND kind != 'optional' ORDER BY date LIMIT 3", t);
  const item = (href: string, n: number, text: string, cls = 'warn') => (n ? html`<li><a class="alert ${cls}" href="${href}"><b>${n}</b> ${text}</a></li>` : '');
  res.send(render(req, `Welcome, ${u.first_name}`, html`
  <ul class="alerts">
    ${item('/policies', acks.filter((a) => a.kind === 'HR_POLICY').length, 'HR policy acknowledgement(s) pending')}
    ${item('/isms/documents', acks.filter((a) => a.kind === 'ISMS').length, 'information-security document(s) awaiting your acknowledgement', 'bad')}
    ${item('/onboarding', tasks, `onboarding / checklist task(s) assigned to you${overdueTasks ? ` (${overdueTasks} overdue)` : ''}`, overdueTasks ? 'bad' : 'warn')}
    ${item('/leave', leaveApprovals, 'leave request(s) awaiting your approval')}
    ${item('/attendance', regApprovals, 'attendance regularisation(s) awaiting your approval')}
    ${bgvMine ? html`<li><a class="alert warn" href="/bgv/${u.id}">${bgvMine.status === 'correction' ? 'Background verification: HR has asked for corrections' : bgvMine.status === 'draft' ? 'Background verification: your form is saved as a draft — please submit it' : 'Background verification form is waiting for you'}</a></li>` : ''}
    ${item('/bgv', bgvReview, 'background verification form(s) awaiting HR review')}
    ${item('/appraisals', apprNeed.length, 'appraisal review(s) need your input')}
    ${mandatory.map((m) => html`<li><a class="alert warn" href="/training/${m.id}">Mandatory training pending: <b>${m.title}</b></a></li>`)}
    ${k && !k.chain.ok ? html`<li><a class="alert bad" href="/isms/audit-log"><b>Audit log integrity check FAILED</b> — investigate now</a></li>` : ''}
    ${k ? item('/isms/jml', k.jmlPending, 'joiner / mover / leaver event(s) to confirm') : ''}
    ${k ? item('/isms/actions', k.overdueActions, 'overdue corrective action(s)', 'bad') : ''}
    ${k ? item('/isms/incidents', k.openIncidents, 'open incident / nonconformity report(s)') : ''}
  </ul>
  <div class="cols">
  <div class="card"><h2>Today · ${fmtDate(t)}</h2><p>${rec?.check_in ? html`Checked in at <b>${rec.check_in}</b>${rec.check_out ? html`, out at <b>${rec.check_out}</b>` : ''}.` : 'You have not checked in yet.'}</p><p><a class="btn primary" href="/attendance">Open attendance</a></p>
  ${upcoming.length ? html`<h3>Upcoming holidays</h3><ul>${upcoming.map((h) => html`<li>${fmtDate(h.date)} — ${h.name}</li>`)}</ul>` : ''}</div>
  <div class="card"><h2>Leave balance ${thisYear()}</h2><ul>${types.map((lt) => { const b = balance(u.id, lt.id, thisYear()); return html`<li>${lt.name}: <b>${b.available}</b> of ${b.entitled} days available</li>`; })}</ul><p><a class="btn" href="/leave">Apply / manage leave</a></p></div>
  </div>
  ${k ? html`<div class="card"><h2>ISMS at a glance</h2><p>Policy acknowledgement <b>${k.ackPct}%</b> · Awareness training <b>${k.awareness.pct}%</b> · Open incidents <b>${k.openIncidents}</b> · High residual risks <b>${k.highRisks}</b> · Audit log <b>${k.chain.ok ? 'intact' : 'BROKEN'}</b> · <a href="/isms">Open ISMS dashboard</a></p></div>` : ''}`));
});
