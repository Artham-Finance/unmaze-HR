import { Router } from 'express';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { can, isHR, isManagerOf } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, N, B, oneOf, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, statusBadge, checkbox, fmtDate, opts } from '../views.ts';
import { fullName, empOptions, workingDays, thisYear, activeEmployees, monthDays, isHoliday, isWeekend, toCsv } from '../lib.ts';
import { today, isDate, addDays, iso } from '../clock.ts';

export const leaveRouter = Router();

export function balance(empId: number, typeId: number, year: number) {
  const ent = get<{ d: number }>('SELECT COALESCE(SUM(days),0) d FROM leave_entitlements WHERE employee_id = ? AND leave_type_id = ? AND year = ?', empId, typeId, year)!.d;
  const sum = (st: string) => get<{ d: number }>('SELECT COALESCE(SUM(days),0) d FROM leave_requests WHERE employee_id = ? AND leave_type_id = ? AND status = ? AND substr(start_date,1,4) = ?', empId, typeId, st, String(year))!.d;
  const used = sum('approved'), pending = sum('pending');
  return { entitled: ent, used, pending, available: ent - used - pending };
}
/** The person allowed to decide: the requester's current manager; HR only if there is no manager. Never the requester. */
export function canDecide(u: any, requesterId: number): boolean {
  if (u.id === requesterId) return false;
  const r = get('SELECT manager_id FROM employees WHERE id = ?', requesterId);
  if (!r) return false;
  return r.manager_id ? r.manager_id === u.id : isHR(u);
}

leaveRouter.get('/leave', needPerm('leave.apply'), (req, res) => {
  const u = req.user!; const yr = thisYear();
  const types = all('SELECT * FROM leave_types WHERE active = 1 ORDER BY id');
  const bal = types.map((t) => ({ t, b: balance(u.id, t.id, yr) }));
  const mine = all('SELECT r.*, t.name tname FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id WHERE r.employee_id = ? ORDER BY r.start_date DESC LIMIT 30', u.id);
  const approvals = all(`SELECT r.*, t.name tname, e.first_name, e.last_name FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id JOIN employees e ON e.id = r.employee_id
    WHERE r.status = 'pending' AND r.employee_id != ? AND ((e.manager_id = ?) OR (e.manager_id IS NULL AND ? = 1)) ORDER BY r.start_date`, u.id, u.id, isHR(u) ? 1 : 0);
  res.send(render(req, 'Leave', html`
  ${approvals.length || can(u, 'leave.approve') ? html`<div class="card"><h2>Awaiting my approval (${approvals.length})</h2>${table(['Employee', 'Type', 'Dates', 'Days', 'Reason', 'Decision'], approvals.map((r) => [fullName(r), r.tname, `${fmtDate(r.start_date)} → ${fmtDate(r.end_date)}`, r.days, r.reason,
    form(req.sess!.csrf, `/leave/${r.id}/decide`, html`<input name="note" placeholder="Note (required to reject)" maxlength="200"><button class="btn ok" name="decision" value="approve">Approve</button> <button class="btn danger" name="decision" value="reject">Reject</button>`, { cls: 'inline' })]), { empty: 'No pending requests.' })}</div>` : ''}
  <div class="card"><h2>My balances (${yr})</h2>${table(['Leave type', 'Entitled', 'Used', 'Pending', 'Available'], bal.map(({ t, b }) => [t.name, t.requires_balance ? b.entitled : '—', b.used, b.pending, t.requires_balance ? html`<b>${b.available}</b>` : 'no cap']))}</div>
  <div class="card"><h2>Apply for leave</h2>${form(req.sess!.csrf, '/leave/apply', html`<div class="grid2">${select('leave_type_id', 'Leave type', types.map((t) => [t.id, t.name] as [number, string]), '', { required: true })}
  ${input('start_date', 'From', today(), { type: 'date', required: true })}${input('end_date', 'To', today(), { type: 'date', required: true })}${checkbox('half_day', 'Half day (single-day requests only)')}</div>
  ${textarea('reason', 'Reason', '', { rows: 2 })}${button('Submit request', 'primary')}`)}
  <p class="muted small">Weekends and listed holidays are excluded automatically. Your manager (${u.manager_id ? 'your reporting manager' : 'HR'}) will be asked to approve.</p></div>
  <div class="card"><h2>My requests</h2>${table(['Type', 'Dates', 'Days', 'Status', 'Note', ''], mine.map((r) => [r.tname, `${fmtDate(r.start_date)} → ${fmtDate(r.end_date)}`, r.days, statusBadge(r.status), r.decision_note ?? '',
    r.status === 'pending' || (r.status === 'approved' && r.start_date >= today()) ? form(req.sess!.csrf, `/leave/${r.id}/cancel`, button('Cancel'), { cls: 'inline', confirm: 'Cancel this leave request?' }) : '']), { empty: 'No leave requests yet.' })}</div>
  <p>${can(u, 'team.view') ? html`<a class="btn" href="/leave/team">Team leave calendar</a> ` : ''}${isHR(u) ? html`<a class="btn" href="/leave/all">All requests</a> <a class="btn" href="/leave/admin">Leave types &amp; entitlements</a>` : ''}</p>`));
});

leaveRouter.post('/leave/apply', needPerm('leave.apply'), (req, res) => {
  const u = req.user!; const b = body(req);
  const typeId = I(b.leave_type_id), start = S(b.start_date, 10), end = S(b.end_date, 10), half = B(b.half_day), reason = S(b.reason, 300);
  const err = (m: string) => back(req, res, '/leave', m, 'err');
  const t = typeId ? get('SELECT * FROM leave_types WHERE id = ? AND active = 1', typeId) : null;
  if (!t || !isDate(start) || !isDate(end)) return err('Choose a leave type and valid dates.');
  if (end < start) return err('End date is before start date.');
  if (start.slice(0, 4) !== end.slice(0, 4)) return err('Requests cannot span two calendar years. Please split them.');
  if (start < addDays(today(), -30)) return err('Back-dated requests older than 30 days must go through HR.');
  if (half && start !== end) return err('Half-day applies to a single day only.');
  const days = half ? (workingDays(start, end) ? 0.5 : 0) : workingDays(start, end);
  if (days === 0) return err('The selected dates contain no working days (weekends/holidays).');
  const overlap = get("SELECT 1 FROM leave_requests WHERE employee_id = ? AND status IN ('pending','approved') AND start_date <= ? AND end_date >= ?", u.id, end, start);
  if (overlap) return err('You already have a pending or approved request overlapping these dates.');
  if (t.requires_balance && balance(u.id, t.id, Number(start.slice(0, 4))).available < days) return err(`Insufficient ${t.name} balance for ${days} day(s).`);
  const r = run('INSERT INTO leave_requests (employee_id, leave_type_id, start_date, end_date, half_day, days, reason, status, approver_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', u.id, t.id, start, end, half, days, reason, 'pending', u.manager_id, iso());
  audit(req, 'leave.applied', 'leave_request', r.id, { type: t.code, start, end, days });
  back(req, res, '/leave', `Request submitted (${days} day${days === 1 ? '' : 's'}).`);
});
leaveRouter.post('/leave/:id/cancel', needPerm('leave.apply'), (req, res) => {
  const id = idParam(req), u = req.user!; const r = get('SELECT * FROM leave_requests WHERE id = ?', id);
  if (!r || r.employee_id !== u.id) return notFound(req, res);
  if (!(r.status === 'pending' || (r.status === 'approved' && r.start_date >= today()))) return back(req, res, '/leave', 'This request can no longer be cancelled.', 'err');
  run("UPDATE leave_requests SET status = 'cancelled' WHERE id = ?", id); audit(req, 'leave.cancelled', 'leave_request', id, `was ${r.status}`);
  back(req, res, '/leave', 'Request cancelled; balance restored.');
});
leaveRouter.post('/leave/:id/decide', needPerm('leave.approve'), (req, res) => {
  const id = idParam(req), u = req.user!, b = body(req); const r = get('SELECT * FROM leave_requests WHERE id = ?', id);
  if (!r) return notFound(req, res);
  if (!canDecide(u, r.employee_id)) return forbidden(req, res, 'not the approver of this leave request');
  if (r.status !== 'pending') return back(req, res, '/leave', 'Request is no longer pending.', 'err');
  const approve = b.decision === 'approve'; const note = S(b.note, 200);
  if (!approve && b.decision !== 'reject') return back(req, res, '/leave', 'Invalid decision.', 'err');
  if (!approve && !note) return back(req, res, '/leave', 'Please give a reason when rejecting.', 'err');
  if (approve) {
    const t = get('SELECT * FROM leave_types WHERE id = ?', r.leave_type_id)!; const bal = balance(r.employee_id, t.id, Number(r.start_date.slice(0, 4)));
    if (t.requires_balance && bal.entitled - bal.used < r.days) return back(req, res, '/leave', 'Employee no longer has sufficient balance.', 'err');
  }
  run('UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', approve ? 'approved' : 'rejected', u.id, iso(), note || null, id);
  audit(req, approve ? 'leave.approved' : 'leave.rejected', 'leave_request', id, { employee: r.employee_id });
  back(req, res, '/leave', approve ? 'Leave approved.' : 'Leave rejected.');
});

/* ---------- team calendar ---------- */
leaveRouter.get('/leave/team', needPerm('team.view'), (req, res) => {
  const u = req.user!; const ym = /^\d{4}-\d{2}$/.test(String(req.query.m)) ? String(req.query.m) : today().slice(0, 7);
  const days = monthDays(ym);
  const team = isHR(u) ? activeEmployees() : all("SELECT * FROM employees WHERE manager_id = ? AND status != 'left' ORDER BY first_name", u.id);
  const reqs = all("SELECT r.*, t.code FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id WHERE r.status IN ('approved','pending') AND r.start_date <= ? AND r.end_date >= ?", days[days.length - 1], days[0]);
  const [y, m] = ym.split('-').map(Number); const prev = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7), next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  res.send(render(req, 'Team leave calendar', html`<p><a class="btn" href="/leave/team?m=${prev}">← ${prev}</a> <b>${ym}</b> <a class="btn" href="/leave/team?m=${next}">${next} →</a> <span class="muted small">A = approved, P = pending, H = holiday</span></p>
  <div class="tablewrap"><table class="cal"><thead><tr><th>Employee</th>${days.map((d) => html`<th class="${isWeekend(d) ? 'we' : ''}">${d.slice(8)}</th>`)}</tr></thead><tbody>
  ${team.map((e) => html`<tr><td>${fullName(e)}</td>${days.map((d) => { const r = reqs.find((x) => x.employee_id === e.id && x.start_date <= d && x.end_date >= d); const c = r ? (r.status === 'approved' ? 'A' : 'P') : isHoliday(d) ? 'H' : ''; return html`<td class="c-${c || 'x'} ${isWeekend(d) ? 'we' : ''}">${c}</td>`; })}</tr>`)}</tbody></table></div>`, { wide: true }));
});

/* ---------- HR: all requests, admin ---------- */
leaveRouter.get('/leave/all', needPerm('leave.admin'), (req, res) => {
  const st = oneOf(req.query.status, ['pending', 'approved', 'rejected', 'cancelled'] as const);
  const rows = all(`SELECT r.*, t.name tname, e.first_name, e.last_name, e.department FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id JOIN employees e ON e.id = r.employee_id ${st ? 'WHERE r.status = ?' : ''} ORDER BY r.start_date DESC LIMIT 300`, ...(st ? [st] : []));
  res.send(render(req, 'All leave requests', html`<form method="get" class="filters">${select('status', 'Status', opts(['pending', 'approved', 'rejected', 'cancelled']), st ?? '', { blank: 'All' })}${button('Filter')}</form>
  <p><a class="btn" href="/leave/export.csv">Export CSV</a></p>${table(['Employee', 'Dept', 'Type', 'Dates', 'Days', 'Status'], rows.map((r) => [fullName(r), r.department, r.tname, `${fmtDate(r.start_date)} → ${fmtDate(r.end_date)}`, r.days, statusBadge(r.status)]))}`, { classification: 'Confidential' }));
});
leaveRouter.get('/leave/export.csv', needPerm('report.export'), (req, res) => {
  const rows = all('SELECT e.code, e.first_name, e.last_name, e.department, t.name tname, r.start_date, r.end_date, r.days, r.status FROM leave_requests r JOIN employees e ON e.id = r.employee_id JOIN leave_types t ON t.id = r.leave_type_id ORDER BY r.start_date');
  audit(req, 'report.exported', 'leave_requests', null, `${rows.length} rows`);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="leave-requests.csv"' })
    .send(toCsv([['Code', 'First name', 'Last name', 'Department', 'Type', 'Start', 'End', 'Days', 'Status'], ...rows.map((r) => [r.code, r.first_name, r.last_name, r.department, r.tname, r.start_date, r.end_date, r.days, r.status])]));
});
leaveRouter.get('/leave/admin', needPerm('leave.admin'), (req, res) => {
  const types = all('SELECT * FROM leave_types ORDER BY id'); const yr = thisYear();
  res.send(render(req, 'Leave types & entitlements', html`
  <div class="card"><h2>Leave types</h2>${table(['Code', 'Name', 'Annual days', 'Carry-forward max', 'Paid', 'Balance enforced', 'Active', ''], types.map((t) => [t.code, t.name, t.annual_days, t.carry_forward_max, t.paid ? 'Yes' : 'No', t.requires_balance ? 'Yes' : 'No', t.active ? 'Yes' : 'No',
    form(req.sess!.csrf, `/leave/types/${t.id}/toggle`, button(t.active ? 'Deactivate' : 'Activate'), { cls: 'inline' })]))}
  <h3>Add leave type</h3>${form(req.sess!.csrf, '/leave/types', html`<div class="grid2">${input('code', 'Code', '', { required: true, attrs: 'maxlength="8"' })}${input('name', 'Name', '', { required: true })}${input('annual_days', 'Annual days', '0', { type: 'number', attrs: 'min="0" step="0.5"' })}${input('carry_forward_max', 'Carry-forward max', '0', { type: 'number', attrs: 'min="0" step="0.5"' })}</div>${checkbox('paid', 'Paid', true)} ${checkbox('requires_balance', 'Enforce balance', true)} ${button('Add', 'primary')}`)}</div>
  <div class="card"><h2>Entitlements</h2>${form(req.sess!.csrf, '/leave/entitlements/grant', html`<p>Grant ${yr} annual entitlement to everyone who does not have one yet.</p>${input('year', 'Year', yr, { type: 'number' })}${button('Grant to all', 'primary')}`)}
  ${form(req.sess!.csrf, '/leave/entitlements/set', html`<h3>Adjust one employee</h3><div class="grid2">${select('employee_id', 'Employee', empOptions(), '', { required: true })}${select('leave_type_id', 'Leave type', types.map((t) => [t.id, t.name] as [number, string]), '', { required: true })}${input('year', 'Year', yr, { type: 'number' })}${input('days', 'Total days', '', { type: 'number', required: true, attrs: 'step="0.5" min="0"' })}</div>${input('note', 'Reason for adjustment', '', { required: true })}${button('Save adjustment')}`)}
  ${form(req.sess!.csrf, '/leave/entitlements/rollover', html`<h3>Year-end rollover</h3><p class="muted">Creates ${yr + 1} entitlements = annual days + carry-forward (capped per type) for all active employees without one.</p>${button('Roll over to ' + (yr + 1))}`, { confirm: 'Create next-year entitlements?' })}</div>`, { classification: 'Confidential' }));
});
leaveRouter.post('/leave/types', needPerm('leave.admin'), (req, res) => {
  const b = body(req); const code = S(b.code, 8).toUpperCase(), name = S(b.name, 60);
  if (!code || !name || get('SELECT 1 FROM leave_types WHERE code = ?', code)) return back(req, res, '/leave/admin', 'Provide a unique code and a name.', 'err');
  const r = run('INSERT INTO leave_types (code, name, annual_days, carry_forward_max, paid, requires_balance) VALUES (?,?,?,?,?,?)', code, name, N(b.annual_days) ?? 0, N(b.carry_forward_max) ?? 0, B(b.paid), B(b.requires_balance));
  audit(req, 'leave_type.created', 'leave_type', r.id, { code }); back(req, res, '/leave/admin', 'Leave type added.');
});
leaveRouter.post('/leave/types/:id/toggle', needPerm('leave.admin'), (req, res) => {
  const id = idParam(req); const t = get('SELECT * FROM leave_types WHERE id = ?', id); if (!t) return notFound(req, res);
  run('UPDATE leave_types SET active = ? WHERE id = ?', t.active ? 0 : 1, id); audit(req, 'leave_type.toggled', 'leave_type', id, { active: !t.active }); back(req, res, '/leave/admin', 'Updated.');
});
leaveRouter.post('/leave/entitlements/grant', needPerm('leave.admin'), (req, res) => {
  const yr = I(body(req).year) ?? thisYear(); let n = 0;
  tx(() => { for (const e of activeEmployees()) for (const t of all('SELECT * FROM leave_types WHERE active = 1 AND requires_balance = 1')) {
    n += run('INSERT OR IGNORE INTO leave_entitlements (employee_id, leave_type_id, year, days, note) VALUES (?,?,?,?,?)', e.id, t.id, yr, t.annual_days, 'annual grant').changes; } });
  audit(req, 'leave.entitlements_granted', 'leave_entitlements', null, { year: yr, rows: n }); back(req, res, '/leave/admin', `${n} entitlement rows created.`);
});
leaveRouter.post('/leave/entitlements/set', needPerm('leave.admin'), (req, res) => {
  const b = body(req); const eid = I(b.employee_id), tid = I(b.leave_type_id), yr = I(b.year), days = N(b.days), note = S(b.note, 200);
  if (!eid || !tid || !yr || days === null || days < 0 || !note) return back(req, res, '/leave/admin', 'All fields (including a reason) are required.', 'err');
  const old = get<{ days: number }>('SELECT days FROM leave_entitlements WHERE employee_id=? AND leave_type_id=? AND year=?', eid, tid, yr);
  run('INSERT INTO leave_entitlements (employee_id, leave_type_id, year, days, note) VALUES (?,?,?,?,?) ON CONFLICT(employee_id, leave_type_id, year) DO UPDATE SET days = excluded.days, note = excluded.note', eid, tid, yr, days, note);
  audit(req, 'leave.entitlement_adjusted', 'employee', eid, { type: tid, year: yr, from: old?.days ?? null, to: days, note }); back(req, res, '/leave/admin', 'Entitlement saved.');
});
leaveRouter.post('/leave/entitlements/rollover', needPerm('leave.admin'), (req, res) => {
  const yr = thisYear(); let n = 0;
  tx(() => { for (const e of activeEmployees()) for (const t of all('SELECT * FROM leave_types WHERE active = 1 AND requires_balance = 1')) {
    const cf = Math.min(Math.max(balance(e.id, t.id, yr).available, 0), t.carry_forward_max);
    n += run('INSERT OR IGNORE INTO leave_entitlements (employee_id, leave_type_id, year, days, note) VALUES (?,?,?,?,?)', e.id, t.id, yr + 1, t.annual_days + cf, cf ? `incl. ${cf} carried forward` : 'annual grant').changes; } });
  audit(req, 'leave.rollover', 'leave_entitlements', null, { to_year: yr + 1, rows: n }); back(req, res, '/leave/admin', `${n} entitlements created for ${yr + 1}.`);
});

/* ---------- holiday calendar ---------- */
leaveRouter.get('/holidays', needPerm('holiday.view'), (req, res) => {
  const yr = I(req.query.y) ?? thisYear(); const rows = all('SELECT * FROM holidays WHERE substr(date,1,4) = ? ORDER BY date', String(yr));
  res.send(render(req, `Holiday calendar ${yr}`, html`<p><a class="btn" href="/holidays?y=${yr - 1}">← ${yr - 1}</a> <a class="btn" href="/holidays?y=${yr + 1}">${yr + 1} →</a></p>
  ${table(['Date', 'Day', 'Holiday', 'Type', ...(can(req.user, 'holiday.manage') ? [''] : [])], rows.map((h) => [fmtDate(h.date), new Date(h.date + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' }), h.name, h.kind,
    ...(can(req.user, 'holiday.manage') ? [form(req.sess!.csrf, `/holidays/${h.id}/delete`, button('Remove'), { cls: 'inline', confirm: 'Remove this holiday?' })] : [])]), { empty: 'No holidays defined for this year.' })}
  ${can(req.user, 'holiday.manage') ? html`<div class="card"><h2>Add holiday</h2>${form(req.sess!.csrf, '/holidays', html`<div class="grid2">${input('date', 'Date', '', { type: 'date', required: true })}${input('name', 'Name', '', { required: true })}${select('kind', 'Type', opts(['national', 'company', 'optional']), 'national')}</div>${button('Add', 'primary')}`)}<p class="muted small">Optional holidays do not reduce working days.</p></div>` : ''}`));
});
leaveRouter.post('/holidays', needPerm('holiday.manage'), (req, res) => {
  const b = body(req); const date = S(b.date, 10), name = S(b.name, 80), kind = oneOf(b.kind, ['national', 'company', 'optional'] as const);
  if (!isDate(date) || !name || !kind) return back(req, res, '/holidays', 'Date, name and type are required.', 'err');
  if (get('SELECT 1 FROM holidays WHERE date = ?', date)) return back(req, res, '/holidays', 'A holiday already exists on that date.', 'err');
  const r = run('INSERT INTO holidays (date, name, kind) VALUES (?,?,?)', date, name, kind); audit(req, 'holiday.created', 'holiday', r.id, { date, name }); back(req, res, `/holidays?y=${date.slice(0, 4)}`, 'Holiday added.');
});
leaveRouter.post('/holidays/:id/delete', needPerm('holiday.manage'), (req, res) => {
  const id = idParam(req); const h = get('SELECT * FROM holidays WHERE id = ?', id); if (!h) return notFound(req, res);
  run('DELETE FROM holidays WHERE id = ?', id); audit(req, 'holiday.deleted', 'holiday', id, { date: h.date, name: h.name }); back(req, res, '/holidays', 'Holiday removed.');
});
void isManagerOf;
