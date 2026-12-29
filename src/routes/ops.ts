// Client Operations (OPS): overview, weekly meeting tracker, MSME register, access matrices and MFA status. The client master is in opsclients.ts.
// Seeded from the "Client Operations - Database" workbook (scripts/import-client-ops.ts). Managers and HR only.
import { Router, type Request } from 'express';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { needPerm, render, back, notFound, S, I, body, idParam } from '../http.ts';
import { html, raw, table, form, input, select, button, badge, fmtDate, opts } from '../views.ts';
import { fullName, activeEmployees } from '../lib.ts';
import { today, isDate, iso, addDays, dow } from '../clock.ts';
import { syncStaffLevel } from '../opsimport.ts';

export const opsRouter = Router();
const view = needPerm('ops.view'), manage = needPerm('ops.manage');
const C = { classification: 'Confidential', wide: true } as const;
const MFA_VALUES = ['Enabled', 'Pending', 'Query'];
const SYSTEMS = { unmaze: 'Unmaze App', basecamp: 'Basecamp', dropbox: 'Dropbox' } as const;
type System = keyof typeof SYSTEMS;
const VALUES: Record<System, string[]> = { unmaze: ['Level 6', 'Level 5', 'Level 4', 'Level 3', 'Level 2', 'Level 1', '-'], basecamp: ['Y', 'N'], dropbox: ['Y', 'N'] };

const fields = (kind: string) => all<{ key: string; grp: string; label: string }>('SELECT key, grp, label FROM ops_fields WHERE kind = ? ORDER BY sort', kind);
const csrf = (req: Request) => req.sess!.csrf;
const hasAccess = (v: string) => v === 'Y' || /^level/i.test(v);
/** A stored value stays selectable even when it is not in the standard list. */
const choice = (name: string, label: string, list: string[], value: string) => select(name, label, opts(value && !list.includes(value) ? [...list, value] : list), value, { blank: '—' });
const monday = (d: unknown) => { const s = typeof d === 'string' && isDate(d) ? d : today(); return addDays(s, -((dow(s) + 6) % 7)); };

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
  <div class="tiles">${tile('/ops/clients', live.length, 'Active clients')}${tile('/ops/weekly', `${filled} / ${live.length}`, `Weekly updates, week of ${fmtDate(week)}`, filled < live.length ? 'warn' : 'ok')}
  ${tile('/ops/access', byItem.size, 'Access to remove', byItem.size ? 'bad' : 'ok')}
  ${tile('/ops/mfa', mfa.length, 'People without MFA everywhere', mfa.length ? 'warn' : 'ok')}${tile('/ops/msme', certs.length, 'MSME certificates missing', certs.length ? 'warn' : 'ok')}</div>
  <div class="card"><h2>Access to remove <small class="muted">exited clients and leavers</small></h2>
  ${table(['Why', 'System', 'Client / project', 'Still has access'], [...byItem.values()].map((g) => [g.why, SYSTEMS[g.system as System], g.item, g.who.join(', ')]), { empty: 'Nothing to remove.' })}</div>
  <div class="card"><h2>Active clients by team</h2>${table(['Team', 'Clients'], [...new Set(live.map((c) => c.team || 'Unassigned'))].sort().map((t) => [t, live.filter((c) => (c.team || 'Unassigned') === t).map((c) => c.name).join(', ')]), { empty: 'No clients yet.' })}</div>`, C));
});

/* ---------- weekly meeting tracker: one client at a time, in tabs ---------- */
const TABS = [['basic', 'Basic inputs'], ['compliance', 'Compliance'], ['deliverables', 'Deliverables'], ['others', 'Others'], ['feedback', 'Client feedback']] as const;
type Tab = (typeof TABS)[number][0];
type Metric = { key: string; grp: string; label: string };
const isFixed = (m: Metric) => /^(PIC|Support)$/i.test(m.label); // who looks after the client: kept per client, not per week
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
/** The workbook's rows, plus "Pending since" after the pending fee amount (kept here so a re-import cannot drop it). */
function weeklyFields(): Metric[] {
  const rows: Metric[] = fields('weekly');
  const at = rows.findIndex((m) => /^fee collection.*pending$/i.test(m.label));
  if (at >= 0 && !rows.some((m) => /pending since/i.test(m.label))) rows.splice(at + 1, 0, { key: 'fee_pending_since', grp: rows[at].grp, label: 'Fee collection - Pending since' });
  return rows;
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
  const fixed = new Map(all('SELECT metric, value FROM ops_fixed WHERE client_id = ?', c.id).map((x) => [x.metric as string, x.value as string]));
  const link = (id: number, w: string) => `/ops/weekly/${id}?week=${w}&tab=${tab}`;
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
  const weekly = metrics.filter((m) => !isFixed(m));
  const panel = (key: Tab) => {
    const mine = weekly.filter((m) => placeOf(m)[0] === key);
    const boxes = BOX_ORDER.filter((b) => mine.some((m) => placeOf(m)[1] === b));
    return html`<section class="boxes ${boxes.length === 1 ? 'one' : ''}" data-panel="${key}">${boxes.map((b) => html`<div class="card">${b === TABS.find(([k]) => k === key)![1] ? '' : html`<h2>${b}</h2>`}<div class="fieldgrid">${mine.filter((m) => placeOf(m)[1] === b).map(field)}</div></div>`)}</section>`;
  };
  return render(req, 'Weekly meeting', html`
  <div class="wk"><aside class="card clientlist" aria-label="Clients">
  <input type="search" placeholder="Search client" aria-label="Search client" data-filter-list autocomplete="off">
  <div class="clientscroll">${teamNames.map((t) => html`<div class="clientgroup"><div class="teamname">${t}</div>${clients.filter((x) => (x.team || 'Unassigned') === t).map((x) =>
    html`<a class="${x.id === c.id ? 'active' : ''}" ${x.id === c.id ? raw('aria-current="true"') : ''} data-keep-tab href="${link(x.id, week)}"><span>${x.name}</span>${done.has(x.id) ? html`<span title="Entered for this week">✓</span>` : ''}</a>`)}</div>`)}</div>
  <p class="muted small">${done.size} of ${clients.length} have entries for this week.</p></aside>
  <div class="wkmain">
  <form method="get" action="/ops/weekly/${c.id}" class="filters">${input('week', 'Week (any day in it)', week, { type: 'date' })}<input type="hidden" name="tab" value="${tab}"><button class="btn" type="submit">Show</button>
  <a class="btn" data-keep-tab href="${link(c.id, addDays(week, -7))}">← Previous week</a><a class="btn" data-keep-tab href="${link(c.id, addDays(week, 7))}">Next week →</a></form>
  ${form(csrf(req), `/ops/weekly/${c.id}`, html`<input type="hidden" name="week" value="${week}"><input type="hidden" name="tab" value="${tab}">
  <div class="card clienthead"><div><h2>${c.name}</h2><span class="muted">${c.team ? `Team ${c.team} · ` : ''}week of ${fmtDate(week)}</span></div>
    ${metrics.filter(isFixed).map((m) => html`<label class="f"><span>${m.label}</span><input name="m_${m.key}" value="${fixed.get(m.key) ?? ''}" maxlength="200"></label>`)}</div>
  ${!weekly.length ? html`<div class="card"><p class="muted">No tracker rows yet. They are loaded from the "Weekly meeting matrix" sheet.</p></div>` : html`
  <div class="tabs bigtabs" role="tablist" data-tabs="${tab}">${TABS.map(([k, label]) => {
    const mine = weekly.filter((m) => placeOf(m)[0] === k), filled = mine.filter((m) => now.get(m.key)).length;
    return html`<button type="button" role="tab" class="tab ${k === tab ? 'active' : ''}" data-tab="${k}">${label} <small>${filled}/${mine.length}</small></button>`;
  })}</div>
  ${TABS.map(([k]) => panel(k))}`}
  <div class="savebar">${button('Save', 'primary')}<span class="muted small">Saves all tabs. Save before switching client or week.</span></div>`)}</div></div>`, C);
}
opsRouter.get('/ops/weekly', view, (req, res) => {
  const clients = activeClients(), team = S(req.query.team, 60);
  const c = clients.find((x) => x.id === I(req.query.client)) ?? clients.find((x) => x.team === team) ?? clients[0];
  if (!c) return res.send(render(req, 'Weekly meeting', html`<div class="card"><p class="muted">No active clients yet.</p></div>`, C));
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
  const stored = (m: Metric) => (isFixed(m) ? get<{ value: string }>('SELECT value FROM ops_fixed WHERE client_id = ? AND metric = ?', c.id, m.key)
    : get<{ value: string }>('SELECT value FROM ops_weekly WHERE client_id = ? AND week = ? AND metric = ?', c.id, week, m.key))?.value ?? '';
  for (const m of weeklyFields()) { // checked before anything is saved
    const v = S(b[`m_${m.key}`], 500), e = entryOf(m);
    if (!v || v === stored(m)) continue;
    const problem = e.type === 'date' && !isDate(v) ? 'choose a date' : e.type === 'months' && !isMonths(v) ? 'enter the number of months' : null;
    if (problem) return back(req, res, `/ops/weekly/${c.id}?week=${week}&tab=${tab}`, `${e.label ?? m.label}: ${problem}. Nothing was saved.`, 'err');
  }
  let changed = 0;
  tx(() => {
    for (const m of weeklyFields()) {
      if (!(`m_${m.key}` in b)) continue; // a field that was not sent is left as it is
      const v = S(b[`m_${m.key}`], 500), fx = isFixed(m);
      if (v === stored(m)) continue;
      if (fx) run('INSERT INTO ops_fixed (client_id, metric, value, updated_by, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(client_id, metric) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at', c.id, m.key, v, req.user!.id, iso());
      else run('INSERT INTO ops_weekly (client_id, week, metric, value, updated_by, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(client_id, week, metric) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at', c.id, week, m.key, v, req.user!.id, iso());
      changed++;
    }
    if (changed) audit(req, 'ops.weekly_saved', 'client', c.id, { week, changed });
  });
  back(req, res, `/ops/weekly/${c.id}?week=${week}&tab=${tab}`, changed ? `${c.name}: ${changed} item(s) saved.` : 'Nothing changed.');
});

/* ---------- MSME customer data ---------- */
const msmeForm = (r: any) => html`<div class="grid3">${input('legal_name', 'Customer name (as registered)', r.legal_name ?? '', { required: true })}${input('msme', 'MSME (MSME / No / NA)', r.msme ?? '')}
  ${input('enterprise_type', 'Type of enterprise', r.enterprise_type ?? '')}${input('udyam_no', 'MSME registration (Udyam) no.', r.udyam_no ?? '')}${input('cert_copy', 'Certificate copy available', r.cert_copy ?? '')}</div>`;
opsRouter.get('/ops/msme', view, (req, res) => {
  const rows = all('SELECT * FROM ops_msme ORDER BY legal_name COLLATE NOCASE');
  const edit = rows.find((r) => r.id === I(req.query.edit));
  res.send(render(req, 'MSME customer data', html`
  ${edit ? html`<div class="card"><h2>Edit ${edit.legal_name}</h2>${form(csrf(req), '/ops/msme', html`<input type="hidden" name="id" value="${edit.id}">${msmeForm(edit)}${button('Save', 'primary')} <a href="/ops/msme">Cancel</a>`)}</div>` : ''}
  ${table(['Customer', 'MSME', 'Type', 'Registration no.', 'Certificate copy', ''], rows.map((r) => [r.legal_name, r.msme || '—', r.enterprise_type || '—', r.udyam_no || '—',
    String(r.msme).toUpperCase() === 'MSME' && String(r.cert_copy).toLowerCase() !== 'yes' ? badge(r.cert_copy || 'missing', 'warn') : r.cert_copy || '—', html`<a href="/ops/msme?edit=${r.id}">Edit</a>`]), { empty: 'No customers recorded.' })}
  <div class="card"><h2>Add a customer</h2>${form(csrf(req), '/ops/msme', html`${msmeForm({})}${button('Add', 'primary')}`)}</div>`, C));
});
opsRouter.post('/ops/msme', manage, (req, res) => {
  const b = body(req), id = I(b.id), name = S(b.legal_name, 160);
  if (!name) return back(req, res, '/ops/msme', 'Customer name is required.', 'err');
  if (get('SELECT 1 FROM ops_msme WHERE legal_name = ? COLLATE NOCASE AND id != ?', name, id ?? 0)) return back(req, res, '/ops/msme', 'That customer is already listed.', 'err');
  const v = [name, S(b.msme, 20), S(b.enterprise_type, 30), S(b.udyam_no, 40), S(b.cert_copy, 20)];
  let row = id;
  if (id) { if (!run('UPDATE ops_msme SET legal_name = ?, msme = ?, enterprise_type = ?, udyam_no = ?, cert_copy = ? WHERE id = ?', ...v, id).changes) return notFound(req, res); }
  else row = run('INSERT INTO ops_msme (legal_name, msme, enterprise_type, udyam_no, cert_copy) VALUES (?,?,?,?,?)', ...v).id;
  audit(req, 'ops.msme_saved', 'ops_msme', row); back(req, res, '/ops/msme', 'Saved.');
});

/* ---------- access matrices ---------- */
const systemOf = (v: unknown): System => (typeof v === 'string' && Object.hasOwn(SYSTEMS, v) ? (v as System) : 'unmaze');
const cellBadge = (v: string) => (!v ? '' : hasAccess(v) ? badge(v, 'ok') : html`<span class="muted">${v}</span>`);
opsRouter.get('/ops/access', view, (req, res) => {
  const system = systemOf(req.query.system);
  const cols = all('SELECT k.*, e.status emp FROM ops_access_col k LEFT JOIN employees e ON e.id = k.employee_id WHERE k.system = ? ORDER BY k.sort, k.id', system);
  const rows = all('SELECT r.*, c.status FROM ops_access_row r LEFT JOIN clients c ON c.id = r.client_id WHERE r.system = ? ORDER BY r.sort, r.id', system);
  const cells = new Map(all('SELECT v.* FROM ops_access_cell v JOIN ops_access_row r ON r.id = v.row_id WHERE r.system = ?', system).map((x) => [`${x.row_id}|${x.col_id}`, x.value as string]));
  const free = activeEmployees().filter((e) => !cols.some((k) => k.employee_id === e.id)).map((e) => [e.id, fullName(e)] as [number, string]);
  res.send(render(req, 'Access matrix', html`
  <div class="tabs">${Object.entries(SYSTEMS).map(([k, label]) => html`<a class="tab ${k === system ? 'active' : ''}" href="/ops/access?system=${k}">${label}</a>`)}</div>
  <p class="muted">${system === 'unmaze' ? 'Access level on each client\'s Unmaze site (Level 1 to 6; "-" means none).' : 'Y = has access, N = no access.'} Select a client or project name to change its row.</p>
  ${table(['Client / project', 'Team', ...cols.map((k) => (k.emp === 'left' ? html`${k.person} ${badge('left', 'bad')}` : k.person))], rows.map((r) => [
    html`<a href="/ops/access/${r.id}">${r.item}</a>${r.status === 'Exit' ? html` ${badge('exited', 'bad')}` : ''}`, r.team ?? '—', ...cols.map((k) => cellBadge(cells.get(`${r.id}|${k.id}`) ?? ''))]), { empty: 'No rows yet.', cls: 'matrix' })}
  <div class="cols"><div class="card"><h2>Add a client or project</h2>${form(csrf(req), '/ops/access/row', html`<input type="hidden" name="system" value="${system}">${input('item', 'Name', '', { required: true })}${input('team', 'Team')}${button('Add row', 'primary')}`)}</div>
  <div class="card"><h2>Add a person</h2>${free.length ? form(csrf(req), '/ops/access/person', html`<input type="hidden" name="system" value="${system}">${select('employee_id', 'Employee', free, '', { blank: '—', required: true })}${button('Add column', 'primary')}`) : html`<p class="muted">Every current employee already has a column.</p>`}</div></div>`, C));
});
opsRouter.post('/ops/access/row', manage, (req, res) => {
  const b = body(req), system = systemOf(b.system), item = S(b.item, 120), page = `/ops/access?system=${system}`;
  if (!item) return back(req, res, page, 'Name is required.', 'err');
  if (get('SELECT 1 FROM ops_access_row WHERE system = ? AND item = ? COLLATE NOCASE', system, item)) return back(req, res, page, 'That row already exists.', 'err');
  const client = get<{ id: number }>('SELECT id FROM clients WHERE name = ? COLLATE NOCASE', item)?.id ?? null;
  const id = run('INSERT INTO ops_access_row (system, item, team, client_id, sort) VALUES (?,?,?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM ops_access_row WHERE system = ?))', system, item, S(b.team, 60) || null, client, system).id;
  audit(req, 'ops.access_row_added', 'ops_access_row', id, { system }); back(req, res, `/ops/access/${id}`, 'Row added. Set who has access.');
});
opsRouter.post('/ops/access/person', manage, (req, res) => {
  const b = body(req), system = systemOf(b.system), page = `/ops/access?system=${system}`;
  const e = get("SELECT * FROM employees WHERE id = ? AND status != 'left'", I(b.employee_id));
  if (!e || get('SELECT 1 FROM ops_access_col WHERE system = ? AND (employee_id = ? OR person = ?)', system, e.id, fullName(e))) return back(req, res, page, 'Choose an employee who is not already listed.', 'err');
  const id = run('INSERT INTO ops_access_col (system, person, employee_id, sort) VALUES (?,?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM ops_access_col WHERE system = ?))', system, fullName(e), e.id, system).id;
  audit(req, 'ops.access_person_added', 'employee', e.id, { system, column: id }); back(req, res, page, 'Column added.');
});
opsRouter.get('/ops/access/:id', view, (req, res) => {
  const r = get('SELECT * FROM ops_access_row WHERE id = ?', idParam(req));
  if (!r) return notFound(req, res);
  const system = systemOf(r.system);
  const cols = all('SELECT k.id, k.person, v.value FROM ops_access_col k LEFT JOIN ops_access_cell v ON v.col_id = k.id AND v.row_id = ? WHERE k.system = ? ORDER BY k.sort, k.id', r.id, system);
  res.send(render(req, `${r.item}: ${SYSTEMS[system]} access`, html`<p><a href="/ops/access?system=${system}">← Access matrix</a></p>
  <div class="card">${form(csrf(req), `/ops/access/${r.id}`, html`<div class="grid3">${cols.map((k) => choice(`c_${k.id}`, k.person, VALUES[system], k.value ?? ''))}</div>${button('Save', 'primary')}`)}</div>`, { classification: 'Confidential' }));
});
opsRouter.post('/ops/access/:id', manage, (req, res) => {
  const r = get('SELECT * FROM ops_access_row WHERE id = ?', idParam(req));
  if (!r) return notFound(req, res);
  const b = body(req), system = systemOf(r.system);
  let changed = 0;
  tx(() => {
    for (const k of all('SELECT k.*, v.value FROM ops_access_col k LEFT JOIN ops_access_cell v ON v.col_id = k.id AND v.row_id = ? WHERE k.system = ?', r.id, system)) {
      const v = S(b[`c_${k.id}`], 20), old = String(k.value ?? '');
      if (v === old || (v && v !== old && !VALUES[system].includes(v))) continue;
      run('DELETE FROM ops_access_cell WHERE row_id = ? AND col_id = ?', r.id, k.id);
      if (v) run('INSERT INTO ops_access_cell (row_id, col_id, value) VALUES (?,?,?)', r.id, k.id, v);
      if (system === 'unmaze') syncStaffLevel(r.client_id, k.employee_id, v);
      audit(req, 'ops.access_changed', 'ops_access_row', r.id, { system, column: k.id, from: old || null, to: v || null });
      changed++;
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
