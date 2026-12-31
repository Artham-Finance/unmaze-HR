// Client Operations (OPS): overview, weekly meeting tracker, access matrices and MFA status. The client master is in opsclients.ts.
// Seeded from the "Client Operations - Database" workbook (scripts/import-client-ops.ts). Managers and HR only.
import { Router, type Request } from 'express';
import { all, get, run, tx, db } from '../db.ts';
import { audit, SYSTEM, type Actor } from '../audit.ts';
import { needPerm, render, back, flash, notFound, S, I, body, idParam } from '../http.ts';
import { html, raw, table, form, input, select, button, badge, fmtDate, opts } from '../views.ts';
import { fullName, activeEmployees, defaultAccessDate } from '../lib.ts';
import { today, isDate, iso, addDays, dow } from '../clock.ts';
import { norm, syncStaffLevel, matchPerson } from '../opsimport.ts';
import { clientRoles } from './opsclients.ts';
import { PRINTER } from './opschecklists.ts';
import { can } from '../rbac.ts';
import { config } from '../config.ts';
import fs from 'node:fs';
import path from 'node:path';

export const opsRouter = Router();
const view = needPerm('ops.view'), manage = needPerm('ops.manage');
const C = { classification: 'Confidential', wide: true } as const;
const MFA_VALUES = ['Enabled', 'Pending', 'Query'];
export const SYSTEMS = { unmaze: 'Unmaze App', basecamp: 'Basecamp', dropbox: 'Dropbox' } as const;
export type System = keyof typeof SYSTEMS;
const VALUES: Record<System, string[]> = { unmaze: ['Level 6', 'Level 5', 'Level 4', 'Level 3', 'Level 2', 'Level 1', '-'], basecamp: ['Y', 'N'], dropbox: ['Y', 'N'] };

const fields = (kind: string) => all<{ key: string; grp: string; label: string }>('SELECT key, grp, label FROM ops_fields WHERE kind = ? ORDER BY sort', kind);
const csrf = (req: Request) => req.sess!.csrf;
export const hasAccess = (v: string) => v === 'Y' || /^level/i.test(v);
/** A stored value stays selectable even when it is not in the standard list. */
const choice = (name: string, label: string, list: string[], value: string) => select(name, label, opts(value && !list.includes(value) ? [...list, value] : list), value, { blank: '—' });
export const monday = (d: unknown) => { const s = typeof d === 'string' && isDate(d) ? d : today(); return addDays(s, -((dow(s) + 6) % 7)); };

/* From 2027 a week is called "Week N" of its year, numbered the ISO 8601 way: week 1 is the one holding the first Thursday,
   so Week 1 of 2027 starts on Monday 4 January. Earlier weeks are shown by their dates. */
const weekNumber = (mon: string) => { const thu = addDays(mon, 3), year = Number(thu.slice(0, 4)); return { year, no: Math.floor((Date.parse(thu) - Date.parse(`${year}-01-01`)) / 604800000) + 1 }; };
const weekSpan = (mon: string) => { // "04–10 Jan 2027", or with both months (and years) where they differ
  const end = addDays(mon, 6), a = fmtDate(mon), b = fmtDate(end);
  return mon.slice(0, 7) === end.slice(0, 7) ? `${a.slice(0, 2)}–${b}` : `${mon.slice(0, 4) === end.slice(0, 4) ? a.slice(0, 6) : a} – ${b}`;
};
export const weekTitle = (mon: string) => { const w = weekNumber(mon); return w.year >= 2027 ? `Week ${w.no} · ${weekSpan(mon)}` : `week of ${fmtDate(mon)}`; };
/** Weeks offered in the picker: from the first week with an entry (or eight weeks back) to the end of this year, and at least all of 2027. */
export function weekPicker(selected: string) {
  const now = monday(undefined), first = get<{ w: string | null }>("SELECT MIN(week) w FROM ops_weekly WHERE value != ''")?.w;
  const floor = addDays(now, -104 * 7), early = [addDays(now, -56), first && first > floor ? first : now].sort()[0];
  const lastYear = Math.max(2027, weekNumber(now).year);
  const weeks = new Set([selected]);
  for (let w = early; weekNumber(w).year <= lastYear; w = addDays(w, 7)) weeks.add(w);
  const all_ = [...weeks].sort(), years = [...new Set(all_.map((w) => weekNumber(w).year))];
  return html`<label class="f"><span>Week</span><select name="week">${years.map((y) => html`<optgroup label="${y}">${all_.filter((w) => weekNumber(w).year === y).map((w) =>
    html`<option value="${w}" ${w === selected ? raw('selected') : ''}>${y >= 2027 ? `Week ${weekNumber(w).no} · ` : ''}${weekSpan(w)}</option>`)}</optgroup>`)}</select></label>`;
}
const meetingDateOf = (week: string) => get<{ meeting_date: string }>('SELECT meeting_date FROM ops_meeting WHERE week = ?', week)?.meeting_date ?? '';

/* ---------- overview ---------- */
opsRouter.get('/ops', view, (req, res) => {
  const clients = all('SELECT * FROM clients');
  const live = clients.filter((c) => c.status === 'Existing' || c.status === 'New');
  // access that should have been removed: the client has exited, or the person has left
  const stale = all(`SELECT r.system, r.item, k.person, v.value, c.status, e.status emp FROM ops_access_cell v JOIN ops_access_row r ON r.id = v.row_id JOIN ops_access_col k ON k.id = v.col_id
    LEFT JOIN clients c ON c.id = r.client_id LEFT JOIN employees e ON e.id = k.employee_id WHERE c.status = 'Exit' OR e.status = 'left'`).filter((x) => hasAccess(x.value));
  const byItem = new Map<string, { system: string; item: string; why: string; who: string[] }>();
  for (const s of stale) {
    const why = s.status === 'Exit' ? 'Client has exited' : 'Person has left', k = `${why}|${s.system}|${s.item}`;
    const g = byItem.get(k) ?? { system: s.system, item: s.item, why, who: [] as string[] }; g.who.push(s.person); byItem.set(k, g);
  }
  const mfa = all("SELECT DISTINCT p.person FROM ops_mfa m JOIN ops_mfa_person p ON p.id = m.person_id WHERE m.status != 'Enabled'");
  const certs = all("SELECT legal_name FROM ops_msme WHERE upper(msme) = 'MSME' AND lower(cert_copy) != 'yes'");
  const week = monday(today());
  const filled = get<{ n: number }>("SELECT COUNT(DISTINCT client_id) n FROM ops_weekly WHERE week = ? AND value != ''", week)!.n;
  const tile = (href: string, value: unknown, label: string, kind = '') => html`<a class="tile ${kind}" href="${href}"><span class="tv">${value}</span><span class="tl">${label}</span></a>`;
  res.send(render(req, 'Client operations', html`
  <div class="tiles">${tile('/ops/clients', live.length, 'Active clients')}${tile('/ops/weekly', `${filled} / ${live.length}`, `Weekly updates, ${weekTitle(week)}`, filled < live.length ? 'warn' : 'ok')}
  ${tile('/ops/access', byItem.size, 'Access to remove', byItem.size ? 'bad' : 'ok')}
  ${tile('/ops/mfa', mfa.length, 'People without MFA everywhere', mfa.length ? 'warn' : 'ok')}${tile('/ops/clients#msme', certs.length, 'MSME certificates missing', certs.length ? 'warn' : 'ok')}</div>
  <div class="card"><h2>Access to remove <small class="muted">exited clients and leavers</small></h2>
  ${table(['Why', 'System', 'Client / project', 'Still has access'], [...byItem.values()].map((g) => [g.why, SYSTEMS[g.system as System], g.item, g.who.join(', ')]), { empty: 'Nothing to remove.' })}</div>
  <div class="card"><h2>Active clients by team</h2>${table(['Team', 'Clients'], [...new Set(live.map((c) => c.team || 'Unassigned'))].sort().map((t) => [t, live.filter((c) => (c.team || 'Unassigned') === t).map((c) => c.name).join(', ')]), { empty: 'No clients yet.' })}</div>`, C));
});

/* ---------- weekly meeting tracker: one client at a time, in tabs ---------- */
const TABS = [['basic', 'Basic inputs'], ['compliance', 'Compliance'], ['deliverables', 'Deliverables'], ['others', 'Others'], ['feedback', 'Client feedback']] as const;
type Tab = (typeof TABS)[number][0];
type Metric = { key: string; grp: string; label: string };
const isRole = (m: Metric) => /^(PIC|Support)$/i.test(m.label); // who looks after the client now comes from the client master, under its headings
const isLong = (m: Metric) => /improvement|challenge|people|adhoc|appreciation|complaint/i.test(m.label);
/** Which tab and box a row of the meeting matrix belongs to. Rows added to the workbook later land in a sensible place. */
function placeOf(m: Metric): [Tab, string] {
  const g = m.grp.toLowerCase(), l = m.label.toLowerCase();
  if (g.includes('basic')) return ['basic', /invoice|fee/.test(l) ? 'Fee' : /basecamp/.test(l) ? 'Basecamp' : /highlight/.test(l) ? 'Weekly highlights' : 'Other'];
  if (g.includes('compliance')) return ['compliance', /^tds/.test(l) ? 'TDS' : /gst|^lut$|^isd$/.test(l) ? 'GST' : 'Other'];
  if (g.includes('audit')) return ['compliance', 'Other'];
  if (g.includes('deliverable')) return ['deliverables', 'Deliverables'];
  if (/feed ?back/.test(g)) return ['feedback', 'Client feedback'];
  return ['others', 'Others'];
}
const BOX_ORDER = ['Fee', 'Basecamp', 'Weekly highlights', 'TDS', 'GST', 'Other', 'Deliverables', 'Others', 'Client feedback'];
/** How some basic inputs are entered: a note under the heading, and a date picker or number box where it helps. */
type Entry = { label?: string; type?: 'date' | 'amount' | 'months'; note?: string };
const ENTRIES: [RegExp, Entry][] = [
  [/^invoice shared/i, { type: 'date', note: 'Provide date here' }],
  [/^fee collection.*pending$/i, { label: 'Fee collection - Pending amount', type: 'amount', note: 'Mention the amount' }],
  [/pending since/i, { type: 'months', note: 'Mention the number of months fee overdue' }],
  [/^basecamp.*tasks/i, { type: 'date', note: 'Date last reviewed' }],
  [/^weekly highlight/i, { type: 'date' }],
];
const entryOf = (m: Metric): Entry => (placeOf(m)[0] === 'basic' ? ENTRIES.find(([rx]) => rx.test(m.label))?.[1] ?? {} : {});
/** The rows of the weekly meeting matrix, used until a workbook has been imported (so a new server is not left blank). */
const STANDARD_ROWS: [string, string[]][] = [
  ['Basic Inputs', ['Invoice shared Date', 'Fee collection - Pending', 'Basecamp Review on tasks', 'Basecamp Review on timesheets', 'Weekly highlights shared (Latest date)']],
  ['Compliance', ['TDS workings sent date', 'TDS payments date', 'GSTR 1 workings shared date', 'GSTR 1 Filing status', 'GSTR 3B workings shared', 'GSTR 3B filing status',
    'TDS Returns', 'TDS Returns: Q1', 'TDS Returns: Q2', 'TDS Returns: Q3', 'LUT', 'DPT', 'SFT', 'ISD', 'GSTR 9']],
  ['Audit', ['Audit Status']],
  ['Deliverables', ['Book keeping done till (Latest Date)', 'TB Review done till - Latest completed month', 'Adherence to MIS template format (Incl. Checklist)', 'Month of F&A shared', 'F&A Shared date', 'Adhoc']],
  ['Generic Inputs', ['Areas of improvement', 'Challenges', 'People Update']],
  ['Client Feed Back', ['Appreciations', 'Issues/Complaints']],
];
// keys are made the same way as on import, so entries stay with their row if the workbook is loaded later
const standardFields = (): Metric[] => STANDARD_ROWS.flatMap(([grp, labels]) => labels.map((label) => ({ key: norm(`${grp} ${label}`), grp, label })));
/** The workbook's rows (or the standard ones), plus "Pending since" after the pending fee amount (kept here so a re-import cannot drop it). */
function weeklyFields(): Metric[] {
  const saved: Metric[] = fields('weekly'), rows = saved.length ? saved : standardFields();
  const at = rows.findIndex((m) => /^fee collection.*pending$/i.test(m.label));
  if (at >= 0 && !rows.some((m) => /pending since/i.test(m.label))) rows.splice(at + 1, 0, { key: 'fee_pending_since', grp: rows[at].grp, label: 'Fee collection - Pending since' });
  return rows.filter((m) => !isRole(m));
}
const isMonths = (v: string) => /^\d{1,3}(\.\d{1,2})?$/.test(v);
const activeClients = () => all("SELECT * FROM clients WHERE status IN ('Existing','New') ORDER BY team IS NULL, team, name");

function weeklyPage(req: Request, c: any) {
  const week = monday(req.query.week), tab: Tab = TABS.find(([k]) => k === req.query.tab)?.[0] ?? 'basic';
  const clients = activeClients(), metrics = weeklyFields();
  const done = new Set(all("SELECT DISTINCT client_id FROM ops_weekly WHERE week = ? AND value != ''", week).map((x) => x.client_id as number));
  const now = new Map(all('SELECT metric, value FROM ops_weekly WHERE client_id = ? AND week = ?', c.id, week).map((x) => [x.metric as string, x.value as string]));
  const prev = new Map<string, string>(); // latest earlier entry for each row
  for (const x of all("SELECT metric, value FROM ops_weekly WHERE client_id = ? AND week < ? AND value != '' ORDER BY week", c.id, week)) prev.set(x.metric, x.value);
  const link = (id: number, w: string) => `/ops/weekly/${id}?week=${w}&tab=${tab}`;
  const held = meetingDateOf(week);
  const field = (m: Metric) => {
    const e = entryOf(m), v = now.get(m.key) ?? '', last = prev.get(m.key);
    // something typed before these became date or number boxes stays visible as text, so saving does not wipe it
    const type = e.type === 'date' && (!v || isDate(v)) ? 'date' : e.type === 'months' && (!v || isMonths(v)) ? 'number' : 'text';
    const attrs = type === 'number' ? 'min="0" max="999" step="any"' : e.type === 'amount' ? 'inputmode="decimal" maxlength="500"' : 'maxlength="500"';
    return html`<label class="f ${isLong(m) ? 'wide' : ''}"><span>${e.label ?? m.label}</span>${e.note ? html`<small class="muted">${e.note}</small>` : ''}
    ${isLong(m) ? html`<textarea name="m_${m.key}" rows="3" maxlength="500">${v}</textarea>` : html`<input type="${type}" name="m_${m.key}" value="${v}" ${raw(attrs)}>`}
    ${last ? html`<small class="muted">Last: ${e.type === 'date' && isDate(last) ? fmtDate(last) : last}</small>` : ''}</label>`;
  };
  const teamNames = [...new Set(clients.map((x) => x.team || 'Unassigned'))];
  const panel = (key: Tab) => {
    const mine = metrics.filter((m) => placeOf(m)[0] === key);
    const boxes = BOX_ORDER.filter((b) => mine.some((m) => placeOf(m)[1] === b));
    return html`<section class="boxes ${boxes.length === 1 ? 'one' : ''}" data-panel="${key}">${boxes.map((b) => html`<div class="card">${b === TABS.find(([k]) => k === key)![1] ? '' : html`<h2>${b}</h2>`}<div class="fieldgrid">${mine.filter((m) => placeOf(m)[1] === b).map(field)}</div></div>`)}</section>`;
  };
  return render(req, 'NEXT GEN - Weekly meeting', html`
  <div class="wkmain">
  <form method="get" action="/ops/weekly/${c.id}" class="filters">
  <div class="f clientpick-f"><span class="lbl">Client</span><details class="clientpick" data-picker><summary>${c.name}</summary><div class="pickpanel">
  <input type="search" placeholder="Type to search" aria-label="Search client" data-filter-list autocomplete="off">
  <div class="clientscroll">${teamNames.map((t) => html`<div class="clientgroup"><div class="teamname">${t}</div>${clients.filter((x) => (x.team || 'Unassigned') === t).map((x) =>
    html`<a class="${x.id === c.id ? 'active' : ''}" ${x.id === c.id ? raw('aria-current="true"') : ''} data-keep-tab href="${link(x.id, week)}"><span>${x.name}</span>${done.has(x.id) ? html`<span title="Entered for this week">✓</span>` : ''}</a>`)}</div>`)}</div>
  <p class="muted small" data-no-match hidden>No client matches.</p>
  <p class="muted small">${done.size} of ${clients.length} have entries for this week (✓).</p></div></details></div>
  ${weekPicker(week)}<input type="hidden" name="tab" value="${tab}"><button class="btn" type="submit">Show</button>
  <a class="btn" data-keep-tab href="${link(c.id, addDays(week, -7))}">← Previous week</a><a class="btn" data-keep-tab href="${link(c.id, addDays(week, 7))}">Next week →</a>
  <a class="btn" href="/ops/weekly/${c.id}/print?week=${week}" title="Print or download this client's notes">${PRINTER} This client</a>
  <a class="btn" href="/ops/weekly/print?week=${week}" title="Print or download the whole meeting">${PRINTER} All clients</a></form>
  ${form(csrf(req), `/ops/weekly/${c.id}`, html`<input type="hidden" name="week" value="${week}"><input type="hidden" name="tab" value="${tab}">
  <div class="card clienthead"><div><h2>${c.name}</h2><span class="muted">${weekTitle(week)}</span></div>
    <label class="f"><span>Date of the meeting</span><input type="date" name="meeting_date" value="${held}"><input type="hidden" name="meeting_date_was" value="${held}"><small class="muted">One date for the week, all clients</small></label>
    <a class="small" href="/ops/clients/${c.id}">Change in client master</a>
    <dl class="roles">${clientRoles(c.id).map(([label, value]) => html`<div><dt>${label}</dt><dd>${value ?? '—'}</dd></div>`)}</dl></div>
  ${html`
  <div class="tabs bigtabs" role="tablist" data-tabs="${tab}">${TABS.map(([k, label]) => {
    const mine = metrics.filter((m) => placeOf(m)[0] === k), filled = mine.filter((m) => now.get(m.key)).length;
    return html`<button type="button" role="tab" class="tab ${k === tab ? 'active' : ''}" data-tab="${k}">${label} <small>${filled}/${mine.length}</small></button>`;
  })}</div>
  ${TABS.map(([k]) => panel(k))}`}
  <div class="savebar">${button('Save', 'primary')}<span class="muted small">Saves all tabs. Save before switching client, week or printing.</span></div>`)}</div>`, C);
}
/* ---------- printout: one week's meeting notes, for one client or for every client with an entry ---------- */
function printNotes(week: string, clients: any[], missing: string[], backTo: string): string {
  const metrics = weeklyFields();
  const notes = (c: any) => {
    const now = new Map(all("SELECT metric, value FROM ops_weekly WHERE client_id = ? AND week = ? AND value != ''", c.id, week).map((x) => [x.metric as string, x.value as string]));
    const roles = clientRoles(c.id);
    const shown = (m: Metric) => { const v = now.get(m.key)!; return entryOf(m).type === 'date' && isDate(v) ? fmtDate(v) : v; };
    const tabs = TABS.map(([key, label]) => ({ label, rows: metrics.filter((m) => placeOf(m)[0] === key && now.has(m.key)) })).filter((t) => t.rows.length);
    return html`<article><h2>${c.name}</h2>
    <table class="grid roles"><tbody>${[0, 2, 4].map((i) => html`<tr>${roles.slice(i, i + 2).map(([k, v]) => html`<th>${k}</th><td>${v ?? ''}</td>`)}</tr>`)}</tbody></table>
    ${tabs.map((t) => html`<h3>${t.label}</h3><table class="grid notes"><tbody>${t.rows.map((m) => html`<tr><td>${entryOf(m).label ?? m.label}</td><td>${shown(m)}</td></tr>`)}</tbody></table>`)}
    ${tabs.length ? '' : html`<p>Nothing was entered for this week.</p>`}</article>`;
  };
  return '<!DOCTYPE html>' + html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>NEXT GEN - Weekly meeting ${week}${clients.length === 1 ? ` - ${clients[0].name}` : ''}</title><link rel="stylesheet" href="/static/report.css"><script src="/static/app.js" defer></script></head><body>
<div class="toolbar"><a href="${backTo}">← Back to the weekly meeting</a><button type="button" data-print>Print / Save as PDF</button></div>
<table class="page"><thead><tr><td><img class="logo" src="/static/unmaze-logo.png" alt="Un-maze"></td></tr></thead>
<tfoot><tr><td><div class="foot"><span>Confidential | For Internal Use Only</span><span>${config.company}</span></div></td></tr></tfoot>
<tbody><tr><td>
<h1>NEXT GEN - Weekly meeting: ${weekTitle(week)}</h1>
<p><b>Date of the meeting:</b> ${meetingDateOf(week) ? fmtDate(meetingDateOf(week)) : '—'}</p>
${clients.length ? clients.map(notes) : html`<p>Nothing was entered for any client this week.</p>`}
${missing.length ? html`<h2>No entry for this week (${missing.length})</h2><p>${missing.join(', ')}</p>` : ''}
</td></tr></tbody></table></body></html>`.s;
}
// before /ops/weekly/:id, which would otherwise take this address
opsRouter.get('/ops/weekly/print', view, (req, res) => {
  const week = monday(req.query.week);
  const entered = all("SELECT * FROM clients WHERE id IN (SELECT client_id FROM ops_weekly WHERE week = ? AND value != '') ORDER BY team IS NULL, team, name", week);
  const have = new Set(entered.map((c) => c.id as number));
  audit(req, 'ops.weekly_printed', 'client', 0, { week, clients: entered.length });
  res.send(printNotes(week, entered, activeClients().filter((c) => !have.has(c.id as number)).map((c) => String(c.name)), `/ops/weekly?week=${week}`));
});
opsRouter.get('/ops/weekly/:id/print', view, (req, res) => {
  const c = get('SELECT * FROM clients WHERE id = ?', idParam(req));
  if (!c) return notFound(req, res);
  const week = monday(req.query.week);
  audit(req, 'ops.weekly_printed', 'client', c.id as number, { week });
  res.send(printNotes(week, [c], [], `/ops/weekly/${c.id}?week=${week}`));
});
opsRouter.get('/ops/weekly', view, (req, res) => {
  const clients = activeClients(), team = S(req.query.team, 60);
  const c = clients.find((x) => x.id === I(req.query.client)) ?? clients.find((x) => x.team === team) ?? clients[0];
  if (!c) return res.send(render(req, 'NEXT GEN - Weekly meeting', html`<div class="card"><p class="muted">No active clients yet.</p></div>`, C));
  res.send(weeklyPage(req, c));
});
opsRouter.get('/ops/weekly/:id', view, (req, res) => {
  const c = get('SELECT * FROM clients WHERE id = ?', idParam(req));
  if (!c) return notFound(req, res);
  res.send(weeklyPage(req, c));
});
opsRouter.post('/ops/weekly/:id', manage, (req, res) => {
  const c = get('SELECT * FROM clients WHERE id = ?', idParam(req));
  if (!c) return notFound(req, res);
  const b = body(req), week = monday(b.week), tab = TABS.find(([k]) => k === b.tab)?.[0] ?? 'basic';
  const stored = (m: Metric) => get<{ value: string }>('SELECT value FROM ops_weekly WHERE client_id = ? AND week = ? AND metric = ?', c.id, week, m.key)?.value ?? '';
  for (const m of weeklyFields()) { // checked before anything is saved
    const v = S(b[`m_${m.key}`], 500), e = entryOf(m);
    if (!v || v === stored(m)) continue;
    const problem = e.type === 'date' && !isDate(v) ? 'choose a date' : e.type === 'months' && !isMonths(v) ? 'enter the number of months' : null;
    if (problem) return back(req, res, `/ops/weekly/${c.id}?week=${week}&tab=${tab}`, `${e.label ?? m.label}: ${problem}. Nothing was saved.`, 'err');
  }
  // saved only when it was changed on this page, so an older open page cannot wipe a date entered since
  const held = S(b.meeting_date, 10), dateChanged = 'meeting_date' in b && held !== S(b.meeting_date_was, 10) && held !== meetingDateOf(week);
  if (dateChanged && held && !isDate(held)) return back(req, res, `/ops/weekly/${c.id}?week=${week}&tab=${tab}`, 'Date of the meeting: choose a date. Nothing was saved.', 'err');
  let changed = 0;
  tx(() => {
    if (dateChanged) {
      if (held) run('INSERT INTO ops_meeting (week, meeting_date, updated_by, updated_at) VALUES (?,?,?,?) ON CONFLICT(week) DO UPDATE SET meeting_date = excluded.meeting_date, updated_by = excluded.updated_by, updated_at = excluded.updated_at', week, held, req.user!.id, iso());
      else run('DELETE FROM ops_meeting WHERE week = ?', week);
      changed++;
    }
    for (const m of weeklyFields()) {
      if (!(`m_${m.key}` in b)) continue; // a field that was not sent is left as it is
      const v = S(b[`m_${m.key}`], 500);
      if (v === stored(m)) continue;
      run('INSERT INTO ops_weekly (client_id, week, metric, value, updated_by, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(client_id, week, metric) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at', c.id, week, m.key, v, req.user!.id, iso());
      changed++;
    }
    if (changed) audit(req, 'ops.weekly_saved', 'client', c.id, { week, changed });
  });
  back(req, res, `/ops/weekly/${c.id}?week=${week}&tab=${tab}`, changed ? `${c.name}: ${changed} item(s) saved.` : 'Nothing changed.');
});

// The MSME register is part of the client master now; old bookmarks land there.
opsRouter.get('/ops/msme', view, (_req, res) => res.redirect(303, '/ops/clients#msme'));

/* ---------- access matrices ---------- */
const systemOf = (v: unknown): System => (typeof v === 'string' && Object.hasOwn(SYSTEMS, v) ? (v as System) : 'unmaze');
const cellBadge = (v: string, given?: string | null) => (!v ? '' : hasAccess(v) ? html`${badge(v, 'ok')}${given ? html`<small class="given">${fmtDate(given)}</small>` : ''}` : html`<span class="muted">${v}</span>`);
const columnsOf = (system: System) => all('SELECT k.*, e.status emp, e.join_date FROM ops_access_col k LEFT JOIN employees e ON e.id = k.employee_id WHERE k.system = ? ORDER BY k.sort, k.id', system);
/** Rows of the matrices that are not clients in the client master (internal projects and the like). */
const projects = () => all<{ item: string }>('SELECT DISTINCT item FROM ops_access_row WHERE client_id IS NULL ORDER BY item').map((r) => r.item);
const MAX_PEOPLE = 50;
const PERSON_FIELDS = ['employee_id', 'unmaze_given', 'dropbox_given', 'basecamp_given', 'unmaze_level'] as const;
type Emp = { id: number; code?: string; first_name: string; last_name: string; join_date?: string | null };
/** Everything the record form can be opened for: the client master's clients, then matrix rows that are not clients. */
export const accessChoices = () => {
  const names = activeClients().map((c) => String(c.name)).sort((a, b) => a.localeCompare(b));
  return [...names, ...projects().filter((p) => !names.some((n) => n.toLowerCase() === p.toLowerCase()))];
};
/** The client master often holds short names ("Guna", "Malar"): a full or first name, else the one person whose first name starts or ends with it. */
function personFor(short: string, emps: Emp[]): Emp | null {
  const id = matchPerson(short);
  if (id) return emps.find((e) => e.id === id) ?? null;
  const want = norm(short); if (want.length < 4) return null;
  const only = (hit: (first: string) => boolean) => { const found = emps.filter((e) => hit(norm(e.first_name))); return found.length === 1 ? found[0] : null; };
  return only((f) => f.startsWith(want)) ?? only((f) => f.endsWith(want));
}
/** The people named for a client in the client master, then anyone else with access to it. */
export function peopleFor(name: string) {
  const emps = activeEmployees() as unknown as Emp[];
  const found = new Map<number, { e: Emp; roles: string[] }>(), unknown: string[] = [];
  const add = (e: Emp, role: string) => { const p = found.get(e.id) ?? { e, roles: [] }; if (!p.roles.includes(role)) p.roles.push(role); found.set(e.id, p); };
  const client = get<{ id: number }>('SELECT id FROM clients WHERE name = ? COLLATE NOCASE', name);
  for (const [label, value] of client ? clientRoles(client.id).filter(([label]) => label !== 'Team') : []) {
    if (!value) continue;
    const e = personFor(value, emps);
    if (e) add(e, label); else unknown.push(`${value} (${label})`);
  }
  const cells = new Map<string, { value: string; given: string | null }>();
  for (const x of all('SELECT r.system, v.value, v.given, k.employee_id FROM ops_access_row r JOIN ops_access_cell v ON v.row_id = r.id JOIN ops_access_col k ON k.id = v.col_id WHERE r.client_id = ? OR (r.client_id IS NULL AND r.item = ? COLLATE NOCASE)', client?.id ?? 0, name)) {
    cells.set(`${x.employee_id}|${x.system}`, { value: x.value, given: x.given });
    const e = hasAccess(x.value) && !found.has(x.employee_id) ? emps.find((p) => p.id === x.employee_id) : undefined;
    if (e) add(e, 'Access recorded');
  }
  return { client, people: [...found.values()], unknown, cells };
}
/* ---------- access that goes with a role in the client master ---------- */
/** Unmaze level by role: partner and delivery head 6, project lead 5, project support 4. Basecamp and Dropbox access go with it. */
const roleLevel = (roles: string[]) => Math.max(0, ...roles.map((r) => (/^(partner|delivery)/i.test(r) ? 6 : /^project lead/i.test(r) ? 5 : /^project support/i.test(r) ? 4 : 0)));
/** Gives everyone the client master names for a current client the access for their role, dated from their joining date.
    Access recorded as removed stays removed, and a date already entered stays. */
export function fillFromClientMaster(actor: Actor): { changes: number; people: number; clients: number; unmatched: number } {
  let changes = 0; const people = new Set<number>(), clients = new Set<string>(), unmatched = new Set<string>();
  for (const c of activeClients()) {
    const name = String(c.name), named = peopleFor(name);
    for (const u of named.unknown) unmatched.add(u.replace(/ \([^)]*\)$/, ''));
    for (const { e, roles } of named.people) {
      const level = roleLevel(roles); if (!level) continue;
      for (const system of ['unmaze', 'basecamp', 'dropbox'] as const) {
        const row = rowFor(system, name), col = columnFor(system, e, fullName(e));
        const old = get<{ value: string; given: string | null }>('SELECT value, given FROM ops_access_cell WHERE row_id = ? AND col_id = ?', row.id, col);
        if (old && !hasAccess(old.value)) continue;
        if (setCell(actor, system, row, { id: col, employeeId: e.id }, system === 'unmaze' ? `Level ${level}` : 'Y', old?.given ?? defaultAccessDate(e.join_date) ?? '')) { changes++; people.add(e.id); clients.add(name); }
      }
    }
  }
  return { changes, people: people.size, clients: clients.size, unmatched: unmatched.size };
}
const FILLED = 'ops.access_filled_from_master';
/** Run at start-up: does the above one time only, after a database backup. Once it has filled something it never runs again,
    so later changes and removals are left to the people who manage access. */
export function fillFromClientMasterOnce(): (ReturnType<typeof fillFromClientMaster> & { backup: string }) | null {
  if (get('SELECT 1 FROM audit_log WHERE action = ?', FILLED) || !get('SELECT 1 FROM clients')) return null;
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const dir = path.join(path.dirname(config.dbFile), 'backups'); fs.mkdirSync(dir, { recursive: true });
  const backup = path.join(dir, `hr-before-access-fill-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, backup);
  return tx(() => {
    const done = fillFromClientMaster(SYSTEM);
    if (!done.changes) return null;
    audit(SYSTEM, FILLED, 'ops_access_row', null, { ...done, backup: path.basename(backup) });
    return { ...done, backup: path.basename(backup) };
  });
}

/** The access matrix, with the record form for one client. `typed` puts back what was entered when it could not be saved. */
function accessPage(req: Request, system: System, typed: Record<string, unknown> = {}): string {
  const cols = columnsOf(system);
  const rows = all('SELECT r.*, c.status FROM ops_access_row r LEFT JOIN clients c ON c.id = r.client_id WHERE r.system = ? ORDER BY r.sort, r.id', system);
  const cells = new Map(all('SELECT v.* FROM ops_access_cell v JOIN ops_access_row r ON r.id = v.row_id WHERE r.system = ?', system).map((x) => [`${x.row_id}|${x.col_id}`, x]));
  const choices = accessChoices();
  const asked = S(typed.client ?? req.query.client, 120), chosen = choices.find((n) => n === asked) ?? '';
  const known = chosen ? peopleFor(chosen) : null;
  const val = (k: string) => String(typed[k] ?? '');
  const everyone = activeEmployees().map((e) => [e.id, fullName(e)] as [number, string]);

  // one block per person: as typed after a mistake, else the client master's people with what is already recorded
  type Line = { i: number | string; listed: { e: Emp; roles: string[] } | null; v: Record<string, string> };
  const already = (p: { e: Emp; roles: string[] }) => {
    const at = (s: System) => known!.cells.get(`${p.e.id}|${s}`);
    // someone named in the client master with nothing recorded starts with their role's level, dated from joining
    const level = roleLevel(p.roles), joined = defaultAccessDate(p.e.join_date) ?? '';
    const on = (s: System) => { const c = at(s); return c ? (hasAccess(c.value) ? c.given ?? joined : '') : level ? joined : ''; };
    return { employee_id: String(p.e.id), unmaze_level: at('unmaze') ? /^Level (\d)$/.exec(at('unmaze')!.value)?.[1] ?? '' : level ? String(level) : '', unmaze_given: on('unmaze'), dropbox_given: on('dropbox'), basecamp_given: on('basecamp') };
  };
  const sent = Math.min(Math.max(I(typed.rows) ?? 0, 0), MAX_PEOPLE);
  const lines: Line[] = sent
    ? Array.from({ length: sent }, (_, i) => i).filter((i) => PERSON_FIELDS.some((k) => val(`${k}_${i}`)))
      .map((i) => ({ i, listed: val(`listed_${i}`) ? known?.people.find((p) => String(p.e.id) === val(`employee_id_${i}`)) ?? null : null, v: Object.fromEntries(PERSON_FIELDS.map((k) => [k, val(`${k}_${i}`)])) }))
    : (known?.people ?? []).map((p, i) => ({ i, listed: p, v: already(p) }));
  if (!lines.length) lines.push({ i: 0, listed: null, v: {} });
  const count = Math.max(sent, ...lines.map((l) => Number(l.i) + 1));

  const given = (s: System, label: string, l: Line) => {
    const on = l.listed ? known!.cells.get(`${l.listed.e.id}|${s}`) : undefined;
    return input(`${s}_given_${l.i}`, `${label} access given on`, l.v[`${s}_given`] ?? '', { type: 'date', hint: on && hasAccess(on.value) && !on.given ? (defaultAccessDate(l.listed!.e.join_date) ? 'Joining date, until another is entered' : 'Has access; date not recorded') : undefined });
  };
  const person = (l: Line, n: number) => html`<fieldset class="accessrow" data-row>
    ${l.listed ? html`<legend>${fullName(l.listed.e)} <small class="muted">${l.listed.roles.join(', ')}</small></legend>
      <input type="hidden" name="employee_id_${l.i}" value="${l.listed.e.id}"><input type="hidden" name="listed_${l.i}" value="1">`
    : html`<legend>Employee <span data-row-no>${n + 1}</span></legend>
      <div class="accesswho">${select(`employee_id_${l.i}`, 'Employee', everyone, l.v.employee_id ?? '', { blank: '—', required: true })}
      <button type="button" class="btn small" data-remove-row>Remove</button></div>`}
    <div class="accessdates">${given('unmaze', 'Unmaze', l)}${given('dropbox', 'Dropbox', l)}${given('basecamp', 'Basecamp', l)}
      <div class="level">${select(`unmaze_level_${l.i}`, 'Unmaze level', ['1', '2', '3', '4', '5', '6'].map((x) => [x, `Level ${x}`] as [string, string]), l.v.unmaze_level ?? '', { blank: '—' })}</div></div></fieldset>`;
  const here = chosen ? `&client=${encodeURIComponent(chosen)}` : '';
  return render(req, 'Access matrix', html`
  ${can(req.user, 'ops.manage') ? html`<div class="card"><h2>Everyone at once</h2><p class="muted small">Download the current access of every employee in Excel, fill it in, and upload it back.</p>
    <p><a class="btn" href="/ops/access.xlsx">Download template / current data (Excel)</a> <a class="btn" href="/ops/access/import">Upload Excel</a></p></div>` : ''}
  <div class="card"><h2>Record access</h2>
    <form method="get" action="/ops/access" class="filters accessclient" data-auto-submit><input type="hidden" name="system" value="${system}">${select('client', 'Client', opts(choices), chosen, { blank: '—', required: true })}<button class="btn" type="submit">Show employees</button></form>
    ${!chosen ? html`<p class="muted">Choose a client to see the people named for it in the client master.</p>` : form(csrf(req), '/ops/access/record', html`<input type="hidden" name="client" value="${chosen}"><input type="hidden" name="rows" value="${count}">
    ${known!.client && !known!.people.length ? html`<p class="muted">No one in the employee directory is named for this client in the client master yet. <a href="/ops/clients/${known!.client.id}">Open the client</a></p>` : ''}
    ${known!.unknown.length ? html`<p class="muted small">In the client master but not found in the employee directory: ${known!.unknown.join(', ')}.</p>` : ''}
    ${lines.map(person)}
    <template data-row-template>${person({ i: '__', listed: null, v: {} }, 0)}</template>
    <p><button type="button" class="btn" data-add-row data-max="${MAX_PEOPLE}">+ Add employee</button></p>
    <p class="muted small">People named in the client master with nothing recorded are filled in for their role (Level 6 partner and delivery head, 5 project lead, 4 project support, from their joining date); it is recorded only when you save. To remove access, select the client's name in the table below.</p>${button('Save access', 'primary')}`)}</div>
  <div class="tabs">${Object.entries(SYSTEMS).map(([k, label]) => html`<a class="tab ${k === system ? 'active' : ''}" href="/ops/access?system=${k}${here}">${label}</a>`)}</div>
  <p class="muted">${system === 'unmaze' ? 'Access level on each client\'s Unmaze site (Level 1 to 6; "-" means none).' : 'Y = has access, N = no access.'} Where no other date has been entered, the date shown is the joining date. Select a client or project name to change its row, or to remove access.</p>
  ${table(['Client / project', 'Team', ...cols.map((k) => (k.emp === 'left' ? html`${k.person} ${badge('left', 'bad')}` : k.person))], rows.map((r) => [
    html`<a href="/ops/access/${r.id}">${r.item}</a>${r.status === 'Exit' ? html` ${badge('exited', 'bad')}` : ''}`, r.team ?? '—', ...cols.map((k) => { const x = cells.get(`${r.id}|${k.id}`); return cellBadge(x?.value ?? '', x?.given ?? defaultAccessDate(k.join_date)); })]), { empty: 'No access recorded yet.', cls: 'matrix' })}
  <details class="editbox"><summary>Add a project that is not in the client master</summary>${form(csrf(req), '/ops/access/row', html`<input type="hidden" name="system" value="${system}"><div class="grid3">${input('item', 'Project name', '', { required: true })}${input('team', 'Team')}</div>${button('Add project', 'primary')}`)}</details>`, C);
}
opsRouter.get('/ops/access', view, (req, res) => { res.send(accessPage(req, systemOf(req.query.system))); });
opsRouter.post('/ops/access/row', manage, (req, res) => {
  const b = body(req), system = systemOf(b.system), item = S(b.item, 120), page = `/ops/access?system=${system}`;
  if (!item) return back(req, res, page, 'Name is required.', 'err');
  if (get('SELECT 1 FROM ops_access_row WHERE system = ? AND item = ? COLLATE NOCASE', system, item)) return back(req, res, page, 'That row already exists.', 'err');
  const client = get<{ id: number }>('SELECT id FROM clients WHERE name = ? COLLATE NOCASE', item)?.id ?? null;
  const id = run('INSERT INTO ops_access_row (system, item, team, client_id, sort) VALUES (?,?,?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM ops_access_row WHERE system = ?))', system, item, S(b.team, 60) || null, client, system).id;
  audit(req, 'ops.access_row_added', 'ops_access_row', id, { system }); back(req, res, `/ops/access/${id}`, 'Row added. Set who has access.');
});
/** Finds, or adds, the matrix row for a client or project in one system. */
export function rowFor(system: System, name: string) {
  const c = get<{ id: number; team: string | null }>('SELECT id, team FROM clients WHERE name = ? COLLATE NOCASE', name);
  const ex = (c && get<{ id: number; client_id: number | null }>('SELECT id, client_id FROM ops_access_row WHERE system = ? AND client_id = ?', system, c.id))
    || get<{ id: number; client_id: number | null }>('SELECT id, client_id FROM ops_access_row WHERE system = ? AND item = ? COLLATE NOCASE', system, name);
  if (ex) { if (c && !ex.client_id) run('UPDATE ops_access_row SET client_id = ? WHERE id = ?', c.id, ex.id); return { id: ex.id, clientId: ex.client_id ?? c?.id ?? null }; }
  const team = c?.team ?? get<{ team: string | null }>('SELECT team FROM ops_access_row WHERE item = ? COLLATE NOCASE AND team IS NOT NULL', name)?.team ?? null;
  const id = run('INSERT INTO ops_access_row (system, item, team, client_id, sort) VALUES (?,?,?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM ops_access_row WHERE system = ?))', system, name, team, c?.id ?? null, system).id;
  return { id, clientId: c?.id ?? null };
}
/** Finds, or adds, the matrix column for an employee in one system. A column imported under the same name is taken to be theirs. */
export function columnFor(system: System, e: { id: number; code?: string }, name: string): number {
  const ex = get<{ id: number; employee_id: number | null }>('SELECT id, employee_id FROM ops_access_col WHERE system = ? AND employee_id = ?', system, e.id)
    ?? get<{ id: number; employee_id: number | null }>('SELECT id, employee_id FROM ops_access_col WHERE system = ? AND person = ? AND employee_id IS NULL', system, name);
  if (ex) { if (!ex.employee_id) run('UPDATE ops_access_col SET employee_id = ? WHERE id = ?', e.id, ex.id); return ex.id; }
  const person = get('SELECT 1 FROM ops_access_col WHERE system = ? AND person = ?', system, name) ? `${name} (${e.code ?? e.id})` : name;
  return run('INSERT INTO ops_access_col (system, person, employee_id, sort) VALUES (?,?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM ops_access_col WHERE system = ?))', system, person, e.id, system).id;
}
/** Writes one cell with the date the access was given, and audits it. Returns false when nothing changed. */
export function setCell(req: Request | Actor, system: System, row: { id: number; clientId: number | null }, col: { id: number; employeeId: number | null }, value: string, given: string, source?: 'excel_upload'): boolean {
  const old = get<{ value: string; given: string | null }>('SELECT value, given FROM ops_access_cell WHERE row_id = ? AND col_id = ?', row.id, col.id);
  const date = hasAccess(value) ? given || null : null;
  if ((old?.value ?? '') === value && (old?.given ?? null) === date) return false;
  run('DELETE FROM ops_access_cell WHERE row_id = ? AND col_id = ?', row.id, col.id);
  if (value) run('INSERT INTO ops_access_cell (row_id, col_id, value, given) VALUES (?,?,?,?)', row.id, col.id, value, date);
  if (system === 'unmaze') syncStaffLevel(row.clientId, col.employeeId, value);
  audit(req, 'ops.access_changed', 'ops_access_row', row.id, { system, column: col.id, from: old?.value ?? null, to: value || null, given: date, ...(source ? { source } : {}) });
  return true;
}
opsRouter.post('/ops/access/record', manage, (req, res) => {
  const b = body(req);
  // on a mistake the page comes back with everything still filled in, so a long list of people is not typed twice
  const fail = (why: string) => { flash(req, `${why}. Nothing was saved.`, 'err'); res.status(422).send(accessPage(req, 'unmaze', b)); };
  const name = accessChoices().find((n) => n === S(b.client, 120));
  if (!name) return fail('Choose a client from the list');
  const entries: Array<{ e: Emp; wanted: Array<[System, string, string]> }> = [];
  for (let i = 0; i < Math.min(Math.max(I(b.rows) ?? 1, 1), MAX_PEOPLE); i++) {
    if (!PERSON_FIELDS.some((k) => S(b[`${k}_${i}`], 12))) continue; // a removed or untouched block
    const e = get<Emp>("SELECT * FROM employees WHERE id = ? AND status != 'left'", I(b[`employee_id_${i}`]));
    if (!e) return fail('Choose the employee from the list for every line filled in');
    const who = fullName(e);
    const level = S(b[`unmaze_level_${i}`], 2);
    const dates = { unmaze: S(b[`unmaze_given_${i}`], 10), dropbox: S(b[`dropbox_given_${i}`], 10), basecamp: S(b[`basecamp_given_${i}`], 10) };
    if (level && !/^[1-6]$/.test(level)) return fail(`The Unmaze level is 1 to 6 (${who})`);
    if (Object.values(dates).some((d) => d && !isDate(d))) return fail(`Choose dates from the calendar (${who})`);
    if (dates.unmaze && !level) return fail(`Choose the Unmaze level (1 to 6) for ${who}`);
    const wanted: Array<[System, string, string]> = [];
    if (level) wanted.push(['unmaze', `Level ${level}`, dates.unmaze]);
    if (dates.dropbox) wanted.push(['dropbox', 'Y', dates.dropbox]);
    if (dates.basecamp) wanted.push(['basecamp', 'Y', dates.basecamp]);
    if (!wanted.length) {
      if (b[`listed_${i}`]) continue; // listed from the client master, nothing to record for them
      return fail(`Enter an Unmaze level, or the date access was given for Dropbox or Basecamp, for ${who}`);
    }
    if (entries.some((x) => x.e.id === e.id)) return fail(`${who} is listed twice`);
    entries.push({ e, wanted });
  }
  if (!entries.length) return fail('Enter a level or a date for at least one person');
  const saved: string[] = [];
  tx(() => {
    for (const { e, wanted } of entries) {
      const done: string[] = [];
      for (const [system, value, date] of wanted) {
        const row = rowFor(system, name), col = columnFor(system, e, fullName(e));
        // a level saved again without a date keeps the date already recorded
        const kept = date || (get<{ given: string | null }>('SELECT given FROM ops_access_cell WHERE row_id = ? AND col_id = ?', row.id, col)?.given ?? '');
        if (setCell(req, system, row, { id: col, employeeId: e.id }, value, kept)) done.push(system === 'unmaze' ? `Unmaze ${value}` : SYSTEMS[system]);
      }
      if (done.length) saved.push(`${fullName(e)} (${done.join(', ')})`);
    }
  });
  back(req, res, `/ops/access?system=${entries[0].wanted[0][0]}&client=${encodeURIComponent(name)}`, saved.length ? `Access saved at ${name}: ${saved.join('; ')}.` : 'Nothing changed.');
});
opsRouter.get('/ops/access/:id', view, (req, res) => {
  const r = get('SELECT * FROM ops_access_row WHERE id = ?', idParam(req));
  if (!r) return notFound(req, res);
  const system = systemOf(r.system);
  const cols = all('SELECT k.id, k.person, v.value, v.given, e.join_date FROM ops_access_col k LEFT JOIN ops_access_cell v ON v.col_id = k.id AND v.row_id = ? LEFT JOIN employees e ON e.id = k.employee_id WHERE k.system = ? ORDER BY k.sort, k.id', r.id, system);
  res.send(render(req, `${r.item}: ${SYSTEMS[system]} access`, html`<p><a href="/ops/access?system=${system}">← Access matrix</a></p>
  <div class="card">${form(csrf(req), `/ops/access/${r.id}`, html`<div class="accessgrid">${cols.map((k) => html`<fieldset><legend>${k.person}</legend>${choice(`c_${k.id}`, system === 'unmaze' ? 'Level' : 'Access', VALUES[system], k.value ?? '')}${input(`g_${k.id}`, 'Access given on', k.given ?? (k.value && hasAccess(k.value) ? defaultAccessDate(k.join_date) : null) ?? '', { type: 'date' })}</fieldset>`)}</div>${cols.length ? button('Save', 'primary') : html`<p class="muted">No access recorded yet. Use Record access on the matrix page.</p>`}`)}</div>`, { classification: 'Confidential' }));
});
opsRouter.post('/ops/access/:id', manage, (req, res) => {
  const r = get('SELECT * FROM ops_access_row WHERE id = ?', idParam(req));
  if (!r) return notFound(req, res);
  const b = body(req), system = systemOf(r.system);
  let changed = 0;
  tx(() => {
    for (const k of all('SELECT k.*, v.value, v.given, e.join_date FROM ops_access_col k LEFT JOIN ops_access_cell v ON v.col_id = k.id AND v.row_id = ? LEFT JOIN employees e ON e.id = k.employee_id WHERE k.system = ?', r.id, system)) {
      const v = S(b[`c_${k.id}`], 20), old = String(k.value ?? '');
      if (v && v !== old && !VALUES[system].includes(v)) continue;
      let typed = `g_${k.id}` in b ? S(b[`g_${k.id}`], 10) : String(k.given ?? '');
      if (!k.given && typed === defaultAccessDate(k.join_date)) typed = ''; // the joining date shown by default is not a change
      if (setCell(req, system, { id: r.id, clientId: r.client_id }, { id: k.id, employeeId: k.employee_id }, v, !typed || isDate(typed) ? typed : String(k.given ?? ''))) changed++;
    }
  });
  back(req, res, `/ops/access?system=${system}`, changed ? `${r.item}: ${changed} change(s) saved.` : 'Nothing changed.');
});

/* ---------- multi-factor authentication ---------- */
opsRouter.get('/ops/mfa', view, (req, res) => {
  const systems = fields('mfa');
  const people = all('SELECT p.*, e.status emp FROM ops_mfa_person p LEFT JOIN employees e ON e.id = p.employee_id ORDER BY p.sort, p.id');
  const status = new Map(all('SELECT * FROM ops_mfa').map((x) => [`${x.person_id}|${x.system}`, x.status as string]));
  const free = activeEmployees().filter((e) => !people.some((p) => p.employee_id === e.id)).map((e) => [e.id, fullName(e)] as [number, string]);
  res.send(render(req, 'Multi-factor authentication', html`
  ${form(csrf(req), '/ops/mfa', html`${table(['Name', ...systems.map((s) => s.label)], people.map((p) => [p.emp === 'left' ? html`${p.person} ${badge('left', 'bad')}` : p.person,
    ...systems.map((s) => { const v = status.get(`${p.id}|${s.key}`) ?? ''; return html`<select name="s_${p.id}_${s.key}" aria-label="${s.label} for ${p.person}">${['', ...MFA_VALUES, ...(v && !MFA_VALUES.includes(v) ? [v] : [])].map((o) => (o === v ? html`<option value="${o}" selected>${o || '—'}</option>` : html`<option value="${o}">${o || '—'}</option>`))}</select>`; })]), { empty: 'No one listed yet.' })}${people.length ? button('Save changes', 'primary') : ''}`)}
  <div class="card"><h2>Add a person</h2>${free.length ? form(csrf(req), '/ops/mfa/person', html`${select('employee_id', 'Employee', free, '', { blank: '—', required: true })}${button('Add', 'primary')}`) : html`<p class="muted">Every current employee is listed.</p>`}</div>`, C));
});
opsRouter.post('/ops/mfa', manage, (req, res) => {
  const b = body(req);
  let changed = 0;
  tx(() => {
    for (const p of all('SELECT * FROM ops_mfa_person')) for (const s of fields('mfa')) {
      const name = `s_${p.id}_${s.key}`; if (!(name in b)) continue;
      const v = S(b[name], 20), old = get<{ status: string }>('SELECT status FROM ops_mfa WHERE person_id = ? AND system = ?', p.id, s.key)?.status ?? '';
      if (v === old || (v && !MFA_VALUES.includes(v))) continue;
      run('DELETE FROM ops_mfa WHERE person_id = ? AND system = ?', p.id, s.key);
      if (v) run('INSERT INTO ops_mfa (person_id, system, status) VALUES (?,?,?)', p.id, s.key, v);
      audit(req, 'ops.mfa_changed', 'ops_mfa_person', p.id, { system: s.key, from: old || null, to: v || null });
      changed++;
    }
  });
  back(req, res, '/ops/mfa', changed ? `${changed} change(s) saved.` : 'Nothing changed.');
});
opsRouter.post('/ops/mfa/person', manage, (req, res) => {
  const e = get("SELECT * FROM employees WHERE id = ? AND status != 'left'", I(body(req).employee_id));
  if (!e || get('SELECT 1 FROM ops_mfa_person WHERE employee_id = ? OR person = ?', e.id, fullName(e))) return back(req, res, '/ops/mfa', 'Choose an employee who is not already listed.', 'err');
  run('INSERT INTO ops_mfa_person (person, employee_id, sort) VALUES (?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM ops_mfa_person))', fullName(e), e.id);
  audit(req, 'ops.mfa_person_added', 'employee', e.id); back(req, res, '/ops/mfa', 'Added.');
});
