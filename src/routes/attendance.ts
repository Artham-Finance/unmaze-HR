import { Router } from 'express';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { can, isHR, isManagerOf } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, body, idParam } from '../http.ts';
import { html, table, form, input, textarea, button, statusBadge, fmtDate, select } from '../views.ts';
import { fullName, monthDays, isHoliday, isWeekend, activeEmployees, toCsv } from '../lib.ts';
import { today, nowHM, isDate, isTime, minutes, addDays, iso } from '../clock.ts';
import { canDecide } from './leave.ts';

export const attendanceRouter = Router();
const REG_WINDOW_DAYS = 31;

const hours = (r?: Record<string, any>) => (r?.check_in && r?.check_out ? Math.max(0, (minutes(r.check_out) - minutes(r.check_in)) / 60) : 0);
function dayStatus(date: string, rec: any, leave: any): string {
  const t = today();
  if (date > t) return '';
  if (leave && !leave.half_day) return 'Leave';
  if (rec?.check_in && rec?.check_out) return hours(rec) >= 4 ? 'Present' : 'Half-day';
  if (rec?.check_in) return date === t ? 'In progress' : 'Incomplete';
  if (leave?.half_day) return 'Half-day leave';
  if (isHoliday(date)) return 'Holiday';
  if (isWeekend(date)) return 'Weekend';
  return 'Absent';
}
function monthData(empId: number, ym: string) {
  const days = monthDays(ym);
  const recs = all('SELECT * FROM attendance WHERE employee_id = ? AND date BETWEEN ? AND ?', empId, days[0], days[days.length - 1]);
  const leaves = all("SELECT * FROM leave_requests WHERE employee_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ?", empId, days[days.length - 1], days[0]);
  const regs = all("SELECT * FROM regularisations WHERE employee_id = ? AND status = 'pending'", empId);
  return days.map((d) => { const rec = recs.find((r) => r.date === d); const leave = leaves.find((l) => l.start_date <= d && l.end_date >= d);
    return { date: d, rec, leave, reg: regs.find((r) => r.date === d), status: dayStatus(d, rec, leave), hours: hours(rec) }; });
}
const summarize = (rows: ReturnType<typeof monthData>) => ({
  present: rows.filter((r) => r.status === 'Present').length, half: rows.filter((r) => r.status === 'Half-day' || r.status === 'Half-day leave').length,
  leave: rows.filter((r) => r.status === 'Leave').length, absent: rows.filter((r) => r.status === 'Absent' || r.status === 'Incomplete').length, hours: rows.reduce((a, r) => a + r.hours, 0),
});
const mayView = (u: any, empId: number) => u.id === empId || isManagerOf(u, empId) || can(u, 'attendance.admin');

attendanceRouter.get('/attendance', needPerm('attendance.self'), (req, res) => {
  const u = req.user!; const empId = Number(req.query.emp) || u.id;
  if (!mayView(u, empId)) return forbidden(req, res, 'attendance of another employee');
  const emp = get('SELECT * FROM employees WHERE id = ?', empId); if (!emp) return notFound(req, res);
  const ym = /^\d{4}-\d{2}$/.test(String(req.query.m)) ? String(req.query.m) : today().slice(0, 7);
  const rows = monthData(empId, ym); const s = summarize(rows); const self = empId === u.id;
  const todayRec = get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', u.id, today());
  const [y, m] = ym.split('-').map(Number); const prev = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7), next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  const q = (mm: string) => `/attendance?m=${mm}${self ? '' : '&emp=' + empId}`;
  const myRegs = all('SELECT * FROM regularisations WHERE employee_id = ? ORDER BY date DESC LIMIT 10', u.id);
  const pending = all(`SELECT g.*, e.first_name, e.last_name FROM regularisations g JOIN employees e ON e.id = g.employee_id WHERE g.status = 'pending' AND g.employee_id != ? AND ((e.manager_id = ?) OR (e.manager_id IS NULL AND ? = 1)) ORDER BY g.date`, u.id, u.id, isHR(u) ? 1 : 0);
  res.send(render(req, self ? 'My attendance' : `Attendance — ${fullName(emp)}`, html`
  ${self ? html`<div class="card"><h2>Today · ${fmtDate(today())}</h2>
    <p>${todayRec?.check_in ? html`Checked in at <b>${todayRec.check_in}</b>` : 'Not checked in yet.'} ${todayRec?.check_out ? html` · Checked out at <b>${todayRec.check_out}</b> (${hours(todayRec).toFixed(1)} h)` : ''}</p>
    <div class="actions">${!todayRec?.check_in ? form(req.sess!.csrf, '/attendance/check-in', button('Check in', 'primary'), { cls: 'inline' }) : ''}${todayRec?.check_in && !todayRec?.check_out ? form(req.sess!.csrf, '/attendance/check-out', button('Check out', 'primary'), { cls: 'inline' }) : ''}</div></div>` : ''}
  ${pending.length ? html`<div class="card"><h2>Regularisation requests awaiting my decision (${pending.length})</h2>${table(['Employee', 'Date', 'Proposed', 'Reason', 'Decision'], pending.map((g) => [fullName(g), fmtDate(g.date), `${g.check_in} – ${g.check_out}`, g.reason,
    form(req.sess!.csrf, `/attendance/regularise/${g.id}/decide`, html`<input name="note" placeholder="Note (required to reject)" maxlength="200"><button class="btn ok" name="decision" value="approve">Approve</button> <button class="btn danger" name="decision" value="reject">Reject</button>`, { cls: 'inline' })]))}</div>` : ''}
  <div class="card"><h2>${ym}</h2><p><a class="btn" href="${q(prev)}">← Previous</a> <a class="btn" href="${q(next)}">Next →</a>
  ${can(u, 'team.view') ? html`<a class="btn" href="/attendance/team?m=${ym}">Team summary</a>` : ''}</p>
  <p class="kpis"><span><b>${s.present}</b> present</span><span><b>${s.half}</b> half-day</span><span><b>${s.leave}</b> leave</span><span><b>${s.absent}</b> absent / incomplete</span><span><b>${s.hours.toFixed(1)}</b> hours</span></p>
  ${table(['Date', 'Day', 'In', 'Out', 'Hours', 'Status', 'Source', ''], rows.map((r) => [fmtDate(r.date), new Date(r.date + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }), r.rec?.check_in ?? '', r.rec?.check_out ?? '', r.hours ? r.hours.toFixed(1) : '', r.status ? html`<span class="st st-${r.status.toLowerCase().replace(/[^a-z]/g, '')}">${r.status}</span>` : '', r.rec?.source ?? '',
    r.reg ? 'regularisation pending' : ''] ), { cls: 'cal2' })}</div>
  ${self ? html`<div class="card"><h2>Request regularisation</h2><p class="muted small">For a missed or wrong check-in/out within the last ${REG_WINDOW_DAYS} days. Your manager approves.</p>${form(req.sess!.csrf, '/attendance/regularise', html`<div class="grid2">${input('date', 'Date', addDays(today(), -1), { type: 'date', required: true })}${input('check_in', 'Check-in', '09:30', { type: 'time', required: true })}${input('check_out', 'Check-out', '18:00', { type: 'time', required: true })}</div>${textarea('reason', 'Reason', '', { required: true, rows: 2 })}${button('Submit', 'primary')}`)}
  <h3>My regularisation requests</h3>${table(['Date', 'Proposed', 'Status', 'Note', ''], myRegs.map((g) => [fmtDate(g.date), `${g.check_in} – ${g.check_out}`, statusBadge(g.status), g.decision_note ?? '', g.status === 'pending' ? form(req.sess!.csrf, `/attendance/regularise/${g.id}/cancel`, button('Cancel'), { cls: 'inline' }) : '']), { empty: 'None.' })}</div>` : ''}`));
});

attendanceRouter.post('/attendance/check-in', needPerm('attendance.self'), (req, res) => {
  const u = req.user!; const t = today();
  if (get('SELECT 1 FROM attendance WHERE employee_id = ? AND date = ?', u.id, t)) return back(req, res, '/attendance', 'You are already checked in today.', 'err');
  run('INSERT INTO attendance (employee_id, date, check_in, source) VALUES (?,?,?,?)', u.id, t, nowHM(), 'web'); audit(req, 'attendance.check_in', 'attendance', u.id, { date: t });
  back(req, res, '/attendance', 'Checked in.');
});
attendanceRouter.post('/attendance/check-out', needPerm('attendance.self'), (req, res) => {
  const u = req.user!; const r = get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', u.id, today());
  if (!r?.check_in || r.check_out) return back(req, res, '/attendance', 'Nothing to check out from.', 'err');
  const out = nowHM(); if (minutes(out) < minutes(r.check_in)) return back(req, res, '/attendance', 'Check-out cannot be before check-in.', 'err');
  run('UPDATE attendance SET check_out = ? WHERE id = ?', out, r.id); audit(req, 'attendance.check_out', 'attendance', u.id, { date: today() });
  back(req, res, '/attendance', 'Checked out.');
});
attendanceRouter.post('/attendance/regularise', needPerm('attendance.self'), (req, res) => {
  const u = req.user!; const b = body(req); const date = S(b.date, 10), cin = S(b.check_in, 5), cout = S(b.check_out, 5), reason = S(b.reason, 300);
  const err = (m: string) => back(req, res, '/attendance', m, 'err');
  if (!isDate(date) || !isTime(cin) || !isTime(cout) || !reason) return err('Date, times and a reason are required.');
  if (date > today() || date < addDays(today(), -REG_WINDOW_DAYS)) return err(`Date must be within the last ${REG_WINDOW_DAYS} days and not in the future.`);
  if (minutes(cout) <= minutes(cin)) return err('Check-out must be after check-in.');
  if (get("SELECT 1 FROM regularisations WHERE employee_id = ? AND date = ? AND status = 'pending'", u.id, date)) return err('A request for that date is already pending.');
  const r = run('INSERT INTO regularisations (employee_id, date, check_in, check_out, reason, status, approver_id, created_at) VALUES (?,?,?,?,?,?,?,?)', u.id, date, cin, cout, reason, 'pending', u.manager_id, iso());
  audit(req, 'attendance.regularisation_requested', 'regularisation', r.id, { date }); back(req, res, '/attendance', 'Regularisation requested.');
});
attendanceRouter.post('/attendance/regularise/:id/cancel', needPerm('attendance.self'), (req, res) => {
  const id = idParam(req); const g = get('SELECT * FROM regularisations WHERE id = ?', id);
  if (!g || g.employee_id !== req.user!.id || g.status !== 'pending') return notFound(req, res);
  run("UPDATE regularisations SET status = 'cancelled' WHERE id = ?", id); audit(req, 'attendance.regularisation_cancelled', 'regularisation', id); back(req, res, '/attendance', 'Cancelled.');
});
attendanceRouter.post('/attendance/regularise/:id/decide', needPerm('attendance.approve'), (req, res) => {
  const id = idParam(req), u = req.user!, b = body(req); const g = get('SELECT * FROM regularisations WHERE id = ?', id);
  if (!g) return notFound(req, res);
  if (!canDecide(u, g.employee_id)) return forbidden(req, res, 'not the approver of this regularisation');
  if (g.status !== 'pending') return back(req, res, '/attendance', 'No longer pending.', 'err');
  const approve = b.decision === 'approve'; const note = S(b.note, 200);
  if (!approve && (b.decision !== 'reject' || !note)) return back(req, res, '/attendance', 'Give a reason when rejecting.', 'err');
  tx(() => {
    run('UPDATE regularisations SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', approve ? 'approved' : 'rejected', u.id, iso(), note || null, id);
    if (approve) run("INSERT INTO attendance (employee_id, date, check_in, check_out, source) VALUES (?,?,?,?, 'regularised') ON CONFLICT(employee_id, date) DO UPDATE SET check_in = excluded.check_in, check_out = excluded.check_out, source = 'regularised'", g.employee_id, g.date, g.check_in, g.check_out);
  });
  audit(req, approve ? 'attendance.regularisation_approved' : 'attendance.regularisation_rejected', 'regularisation', id, { employee: g.employee_id, date: g.date });
  back(req, res, '/attendance', approve ? 'Approved; attendance updated.' : 'Rejected.');
});

attendanceRouter.get('/attendance/team', needPerm('team.view'), (req, res) => {
  const u = req.user!; const ym = /^\d{4}-\d{2}$/.test(String(req.query.m)) ? String(req.query.m) : today().slice(0, 7);
  const team = isHR(u) ? activeEmployees() : all("SELECT * FROM employees WHERE manager_id = ? AND status != 'left' ORDER BY first_name", u.id);
  const rows = team.map((e) => ({ e, s: summarize(monthData(e.id, ym)) }));
  res.send(render(req, `Team attendance ${ym}`, html`<form method="get" class="filters">${input('m', 'Month', ym, { type: 'month' })}${button('Show')}</form>${isHR(u) ? html`<p><a class="btn" href="/attendance/export.csv?m=${ym}">Export CSV</a></p>` : ''}
  ${table(['Employee', 'Present', 'Half-day', 'Leave', 'Absent / incomplete', 'Hours', ''], rows.map(({ e, s }) => [fullName(e), s.present, s.half, s.leave, s.absent, s.hours.toFixed(1), html`<a href="/attendance?emp=${e.id}&m=${ym}">Open</a>`]), { empty: 'No team members.' })}`, { classification: 'Confidential' }));
});
attendanceRouter.get('/attendance/export.csv', needPerm('report.export'), (req, res) => {
  const ym = /^\d{4}-\d{2}$/.test(String(req.query.m)) ? String(req.query.m) : today().slice(0, 7);
  const out = [['Code', 'Name', 'Department', 'Present', 'Half-day', 'Leave', 'Absent/incomplete', 'Hours']];
  for (const e of activeEmployees()) { const s = summarize(monthData(e.id, ym)); out.push([e.code, fullName(e), e.department, String(s.present), String(s.half), String(s.leave), String(s.absent), s.hours.toFixed(1)]); }
  audit(req, 'report.exported', 'attendance', null, ym);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="attendance-${ym}.csv"` }).send(toCsv(out));
});
void select;
