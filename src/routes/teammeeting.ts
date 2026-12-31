// Client Operations (OPS): the TEAM weekly meeting. One set of minutes per team per week, filled in on screen or printed blank.
// Action items left open are carried to the team's later meetings until they are marked done or dropped. Managers and HR only.
import { Router, type Request } from 'express';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { needPerm, render, back, S, I, oneOf, body } from '../http.ts';
import { html, raw, form, input, select, textarea, checkbox, button, opts, fmtDate } from '../views.ts';
import { fullName, activeEmployees } from '../lib.ts';
import { isDate, iso, addDays } from '../clock.ts';
import { config } from '../config.ts';
import { monday, weekPicker, weekTitle } from './ops.ts';
import { PRINTER } from './opschecklists.ts';
import { looksSecret } from './setupsheets.ts';

export const teamMeetingRouter = Router();
const view = needPerm('ops.view'), manage = needPerm('ops.manage');
const C = { classification: 'Confidential', wide: true } as const;
const TITLE = 'TEAM - Weekly meeting';
const STATUSES = [['open', 'Open'], ['done', 'Done'], ['dropped', 'Dropped']] as const;
/** The standing agenda offered for a meeting with no minutes yet. */
const AGENDA = ['Review of earlier action items', 'Client updates and escalations', 'Compliance due this week', 'Deliverables status', 'Fee collection follow-up', 'People update (leave, allocation, training)', 'Any other business'];
const MAX_ITEMS = 60;

interface Minutes { id: number; week: string; team: string; meeting_date: string | null; start_time: string | null; chaired_by: string | null; recorded_by: string | null; present: string; absent: string | null; other_matters: string | null; next_meeting: string | null; updated_at: string | null }
interface Item { id: number; topic: string | null; discussion: string | null; action: string | null; owner: string | null; due: string | null; status: string }

const teams = (): string[] => {
  const set = all<{ value: string }>("SELECT value FROM ops_choices WHERE kind = 'team' ORDER BY sort").map((t) => t.value);
  const used = set.length ? set : all<{ team: string }>("SELECT DISTINCT team FROM clients WHERE team IS NOT NULL AND team != '' ORDER BY team").map((t) => t.team);
  return used.length ? used : ['All'];
};
const pickTeam = (v: unknown) => { const list = teams(), t = S(v, 60).toLowerCase(); return list.find((x) => x.toLowerCase() === t) ?? list[0]; };
const minutesOf = (week: string, team: string) => get<Minutes>('SELECT * FROM ops_minutes WHERE week = ? AND team = ?', week, team);
const itemsOf = (id: number) => all<Item>('SELECT * FROM ops_minute_items WHERE minutes_id = ? ORDER BY sort, id', id);
const presentOf = (m: Minutes | undefined): string[] => (m ? (JSON.parse(m.present) as string[]) : []);
/** Actions still open from this team's earlier meetings. */
const carried = (week: string, team: string) => all<Item & { week: string }>(`SELECT i.*, m.week FROM ops_minute_items i JOIN ops_minutes m ON m.id = i.minutes_id
  WHERE m.team = ? AND m.week < ? AND i.status = 'open' AND COALESCE(i.action, '') != '' ORDER BY m.week, i.sort, i.id`, team, week);
/** Staff names, the team's own people first. */
const staff = (team: string) => {
  const people = activeEmployees(), mine = people.filter((e) => String(e.department ?? '').toLowerCase() === team.toLowerCase());
  return [...mine, ...people.filter((e) => !mine.includes(e))].map((e) => fullName(e));
};
const address = (team: string, week: string) => `/ops/team-weekly?team=${encodeURIComponent(team)}&week=${week}`;
const names = (value: string, list: string[]) => opts(value && !list.includes(value) ? [...list, value] : list);

function page(req: Request, team: string, week: string) {
  const m = minutesOf(week, team), saved = m ? itemsOf(m.id) : [], people = staff(team), present = presentOf(m), open = carried(week, team);
  const rows: Array<Partial<Item>> = m ? [...saved, {}, {}, {}] : [...AGENDA.map((topic) => ({ topic })), {}, {}];
  const me = fullName(req.user!);
  const row = (it: Partial<Item>, i: number) => html`<div class="minuterow">
    <input type="hidden" name="id_${i}" value="${it.id ?? ''}">
    <span class="minuteno">${i + 1}</span>
    <label class="f topic"><span>Agenda item</span><input name="topic_${i}" value="${it.topic ?? ''}" maxlength="200"></label>
    <label class="f talk"><span>Discussion / decision</span><textarea name="discussion_${i}" rows="3" maxlength="2000">${it.discussion ?? ''}</textarea></label>
    <label class="f act"><span>Action item</span><textarea name="action_${i}" rows="3" maxlength="500">${it.action ?? ''}</textarea></label>
    ${select(`owner_${i}`, 'Owner', names(it.owner ?? '', people), it.owner ?? '', { blank: '—' })}
    ${input(`due_${i}`, 'Due date', it.due ?? '', { type: 'date' })}
    ${select(`status_${i}`, 'Status', STATUSES.map(([v, t]) => [v, t] as [string, string]), it.status ?? 'open')}</div>`;
  return render(req, TITLE, html`
  <form method="get" action="/ops/team-weekly" class="filters">${select('team', 'Team', opts(teams()), team)}${weekPicker(week)}<button class="btn" type="submit">Show</button>
    <a class="btn" href="${address(team, addDays(week, -7))}">← Previous week</a><a class="btn" href="${address(team, addDays(week, 7))}">Next week →</a>
    <a class="btn" href="/ops/team-weekly/print?team=${encodeURIComponent(team)}&week=${week}" title="Print or download these minutes">${PRINTER} Print minutes</a></form>
  ${form(req.sess!.csrf, '/ops/team-weekly', html`<input type="hidden" name="team" value="${team}"><input type="hidden" name="week" value="${week}"><input type="hidden" name="stamp" value="${m?.updated_at ?? ''}"><input type="hidden" name="rows" value="${rows.length}">
  <div class="card"><h2>Minutes of the meeting <small class="muted">Team ${team} · ${weekTitle(week)}</small></h2>
    ${m ? '' : html`<p class="muted">Nothing is saved for this week yet. Fill in what applies; the agenda lines can be changed or cleared.</p>`}
    <div class="grid3">${input('meeting_date', 'Date of the meeting', m?.meeting_date ?? '', { type: 'date' })}${input('start_time', 'Time', m?.start_time ?? '', { type: 'time' })}
    ${select('chaired_by', 'Chaired by', names(m?.chaired_by ?? '', people), m?.chaired_by ?? '', { blank: '—' })}${select('recorded_by', 'Minutes recorded by', names(m ? m.recorded_by ?? '' : me, people), m ? m.recorded_by ?? '' : me, { blank: '—' })}</div>
    <h3>Present</h3><div class="attend">${[...people, ...present.filter((p) => !people.includes(p))].map((p, i) => checkbox(`present_${i}`, p, present.includes(p)))}</div>
    ${input('absent', 'Absent / apologies', m?.absent ?? '', { attrs: 'maxlength="500"' })}</div>
  <div class="card"><h2>Agenda, discussion and actions</h2>${rows.map(row)}<p class="muted small">More blank lines appear after saving.</p></div>
  ${open.length ? html`<div class="card"><h2>Open actions from earlier meetings <small class="muted">${open.length}</small></h2>
    <div class="tablewrap"><table class="tbl"><thead><tr><th>Raised</th><th>Action item</th><th>Owner</th><th>Due date</th><th>Status</th></tr></thead><tbody>
    ${open.map((a) => html`<tr><td>${weekTitle(a.week)}</td><td>${a.action}</td><td>${a.owner ?? '—'}</td><td>${a.due ? fmtDate(a.due) : '—'}</td>
      <td><select name="carry_${a.id}" aria-label="Status of ${a.action}">${STATUSES.map(([v, t]) => html`<option value="${v}" ${v === a.status ? raw('selected') : ''}>${t}</option>`)}</select></td></tr>`)}</tbody></table></div></div>` : ''}
  <div class="card">${textarea('other_matters', 'Other matters', m?.other_matters ?? '', { rows: 3 })}<div class="grid3">${input('next_meeting', 'Next meeting on', m?.next_meeting ?? '', { type: 'date' })}</div></div>
  <div class="savebar">${button('Save minutes', 'primary')}<span class="muted small">Save before changing the team or week, or printing.</span></div>`)}`, C);
}

teamMeetingRouter.get('/ops/team-weekly', view, (req, res) => { res.send(page(req, pickTeam(req.query.team), monday(req.query.week))); });

teamMeetingRouter.post('/ops/team-weekly', manage, (req, res) => {
  const b = body(req), team = pickTeam(b.team), week = monday(b.week), to = address(team, week);
  const fail = (why: string) => back(req, res, to, `${why}. Nothing was saved.`, 'err');
  const m = minutesOf(week, team);
  if (S(b.stamp, 40) !== (m?.updated_at ?? '')) return fail('These minutes were saved by someone else after you opened the page; reload it');
  const dates = { meeting_date: S(b.meeting_date, 10), next_meeting: S(b.next_meeting, 10) };
  if (Object.values(dates).some((d) => d && !isDate(d))) return fail('Choose dates from the calendar');
  const time = S(b.start_time, 5); if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return fail('Enter the time as hours and minutes');
  const items = Array.from({ length: Math.min(Math.max(I(b.rows) ?? 0, 0), MAX_ITEMS) }, (_, i) => ({ id: I(b[`id_${i}`]), topic: S(b[`topic_${i}`], 200), discussion: S(b[`discussion_${i}`], 2000),
    action: S(b[`action_${i}`], 500), owner: S(b[`owner_${i}`], 120), due: S(b[`due_${i}`], 10), status: oneOf(b[`status_${i}`], STATUSES.map(([v]) => v)) ?? 'open' }));
  if (items.some((it) => it.due && !isDate(it.due))) return fail('Choose due dates from the calendar');
  const head = { start_time: time, chaired_by: S(b.chaired_by, 120), recorded_by: S(b.recorded_by, 120), absent: S(b.absent, 500), other_matters: S(b.other_matters, 2000) };
  if ([head.absent, head.other_matters, ...items.flatMap((it) => [it.topic, it.discussion, it.action])].some((t) => t && looksSecret('client', t))) return fail('Something looks like a password or a one-time code. Never record those');
  const people = staff(team), listed = [...people, ...presentOf(m).filter((p) => !people.includes(p))];
  const present = listed.filter((_, i) => b[`present_${i}`] !== undefined);
  let id = m?.id ?? 0, stored = 0;
  tx(() => {
    const values = [dates.meeting_date || null, head.start_time || null, head.chaired_by || null, head.recorded_by || null, JSON.stringify(present), head.absent || null, head.other_matters || null, dates.next_meeting || null, req.user!.id, iso()];
    if (m) run('UPDATE ops_minutes SET meeting_date = ?, start_time = ?, chaired_by = ?, recorded_by = ?, present = ?, absent = ?, other_matters = ?, next_meeting = ?, updated_by = ?, updated_at = ? WHERE id = ?', ...values, m.id);
    else id = run('INSERT INTO ops_minutes (meeting_date, start_time, chaired_by, recorded_by, present, absent, other_matters, next_meeting, updated_by, updated_at, week, team) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', ...values, week, team).id;
    items.forEach((it, i) => {
      const own = it.id && get('SELECT 1 FROM ops_minute_items WHERE id = ? AND minutes_id = ?', it.id, id) ? it.id : null;
      if (![it.topic, it.discussion, it.action, it.owner, it.due].some(Boolean)) { if (own) run('DELETE FROM ops_minute_items WHERE id = ?', own); return; }
      const v = [i, it.topic || null, it.discussion || null, it.action || null, it.owner || null, it.due || null, it.status];
      if (own) run('UPDATE ops_minute_items SET sort = ?, topic = ?, discussion = ?, action = ?, owner = ?, due = ?, status = ? WHERE id = ?', ...v, own);
      else run('INSERT INTO ops_minute_items (sort, topic, discussion, action, owner, due, status, minutes_id) VALUES (?,?,?,?,?,?,?,?)', ...v, id);
      stored++;
    });
    for (const a of carried(week, team)) { const to_ = oneOf(b[`carry_${a.id}`], STATUSES.map(([v]) => v)); if (to_ && to_ !== a.status) run('UPDATE ops_minute_items SET status = ? WHERE id = ?', to_, a.id); }
    audit(req, 'ops.minutes_saved', 'ops_minutes', id, { week, team, items: stored, present: present.length }); // never the text
  });
  back(req, res, to, 'Minutes saved.');
});

/* ---------- printout: what is saved, or the empty format to write on ---------- */
teamMeetingRouter.get('/ops/team-weekly/print', view, (req, res) => {
  const team = pickTeam(req.query.team), week = monday(req.query.week), m = minutesOf(week, team), saved = m ? itemsOf(m.id) : [], open = carried(week, team);
  const rows: Array<Partial<Item>> = m ? saved : [...AGENDA.map((topic) => ({ topic })), {}, {}, {}];
  const day = (d: string | null | undefined) => (d ? fmtDate(d) : '');
  const status = (it: Partial<Item>) => (it.action ? STATUSES.find(([v]) => v === it.status)?.[1] ?? '' : '');
  audit(req, 'ops.minutes_printed', 'ops_minutes', m?.id ?? 0, { week, team });
  res.send('<!DOCTYPE html>' + html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Minutes - Team ${team} - ${week}</title><link rel="stylesheet" href="/static/report.css"><script src="/static/app.js" defer></script></head><body>
<div class="toolbar"><a href="${address(team, week)}">← Back to the minutes</a><button type="button" data-print>Print / Save as PDF</button></div>
<table class="page"><thead><tr><td><img class="logo" src="/static/unmaze-logo.png" alt="Un-maze"></td></tr></thead>
<tfoot><tr><td><div class="foot"><span>Confidential | For Internal Use Only</span><span>${config.company}</span></div></td></tr></tfoot>
<tbody><tr><td>
<h1>Minutes of the meeting</h1>
<p><b>${TITLE}</b> · Team ${team} · ${weekTitle(week)}</p>
<table class="grid roles"><tbody><tr><th>Date of the meeting</th><td>${day(m?.meeting_date)}</td><th>Time</th><td>${m?.start_time ?? ''}</td></tr>
<tr><th>Chaired by</th><td>${m?.chaired_by ?? ''}</td><th>Minutes recorded by</th><td>${m?.recorded_by ?? ''}</td></tr></tbody></table>
<table class="grid two"><tbody><tr class="${m ? '' : 'write'}"><td>Present</td><td>${presentOf(m).join(', ')}</td></tr><tr class="${m ? '' : 'write'}"><td>Absent / apologies</td><td>${m?.absent ?? ''}</td></tr></tbody></table>
<h2>Agenda, discussion and actions</h2>
<table class="grid minutes"><thead><tr><th>S No</th><th>Agenda item, discussion and decision</th><th>Action item</th><th>Owner</th><th>Due date</th><th>Status</th></tr></thead><tbody>
${rows.map((it, i) => html`<tr class="${m ? '' : 'write'}"><td>${i + 1}</td><td><b>${it.topic ?? ''}</b>${it.discussion ? html`<div class="pre">${it.discussion}</div>` : ''}</td><td class="pre">${it.action ?? ''}</td><td>${it.owner ?? ''}</td><td>${day(it.due)}</td><td>${status(it)}</td></tr>`)}</tbody></table>
${open.length ? html`<h2>Open actions from earlier meetings</h2><table class="grid minutes"><thead><tr><th>S No</th><th>Action item</th><th>Raised</th><th>Owner</th><th>Due date</th><th>Status</th></tr></thead><tbody>
${open.map((a, i) => html`<tr><td>${i + 1}</td><td class="pre">${a.action}</td><td>${weekTitle(a.week)}</td><td>${a.owner ?? ''}</td><td>${day(a.due)}</td><td>Open</td></tr>`)}</tbody></table>` : ''}
<h2>Other matters</h2><table class="grid"><tbody><tr class="${m ? '' : 'write'}"><td class="pre">${m?.other_matters ?? ''}</td></tr></tbody></table>
<p><b>Next meeting on:</b> ${day(m?.next_meeting)}</p>
<section><div class="signs"><p><b>Chaired by</b></p><p><b>Recorded by</b></p></div></section>
</td></tr></tbody></table></body></html>`.s);
});
