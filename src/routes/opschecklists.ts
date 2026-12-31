// Client Operations (OPS): the client onboarding checklist and the client exit form. Managers and HR only.
// The exit form lists every employee who still has access to the client (access matrices, client staffing, joining set-up sheets). Ticking a line as
// removed updates those records; it cannot remove anything inside Basecamp, Dropbox or the Unmaze site, so that is done there first.
// The audit log records which items changed, never what was typed.
import { Router, type Request, type Response } from 'express';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { needPerm, render, back, notFound, S, I, body, idParam } from '../http.ts';
import { html, raw, table, form, input, select, textarea, button, badge, fmtDate } from '../views.ts';
import type { Raw } from '../views.ts';
import { fullName, activeEmployees } from '../lib.ts';
import { today, iso, isDate } from '../clock.ts';
import { looksSecret } from './setupsheets.ts';

export const opsChecklistRouter = Router();
const view = needPerm('ops.view'), manage = needPerm('ops.manage');
const C = { classification: 'Confidential', wide: true } as const;
const csrf = (req: Request) => req.sess!.csrf;

type Kind = 'onboarding' | 'exit';
interface Item { key: string; no?: string; label: string; heading?: boolean }
const ITEMS: Record<Kind, Item[]> = {
  onboarding: [
    { key: 'el_shared', no: '1', label: 'Engagement letter sharing with client' },
    { key: 'el_signed', no: '2', label: 'Obtaining signed engagement letter' },
    { key: 'el_includes', no: '3', label: 'Engagement letter includes :', heading: true },
    { key: 'el_scope', label: '(i) Scope of Work' },
    { key: 'el_fee', label: '(ii) Fee' },
    { key: 'el_nda', label: '(iii) NDA clause' },
  ],
  exit: [
    { key: 'unmaze', no: '1', label: "Unmaze app: the client's access is closed" },
    { key: 'basecamp', no: '2', label: 'Basecamp: client removed and the project archived' },
    { key: 'dropbox', no: '3', label: "Dropbox: the client's folder access is removed" },
  ],
};
const TITLE: Record<Kind, string> = { onboarding: 'Client onboarding checklist', exit: 'Client exit form' };
const STATUSES = [['', 'Pending'], ['done', 'Done'], ['na', 'Not applicable']] as const;
const statusLabel = (s: string) => STATUSES.find(([v]) => v === s)?.[1] ?? 'Pending';
const EXTRA_ROWS = 2;

type ClientRow = { id: number; name: string; status: string; team: string | null; mandate_start: string | null };
const CLIENTS = 'SELECT c.id, c.name, c.status, c.team, m.mandate_start FROM clients c LEFT JOIN ops_client_master m ON m.client_id = c.id';
const client = (req: Request) => get<ClientRow>(`${CLIENTS} WHERE c.id = ?`, idParam(req));

/* ---------- checklist state ---------- */
interface Line extends Item { status: string; comment: string; custom?: boolean }
function lines(clientId: number, kind: Kind): Line[] {
  const saved = all<{ item: string; label: string | null; status: string; comment: string | null }>('SELECT item, label, status, comment FROM ops_check WHERE client_id = ? AND kind = ? ORDER BY sort, item', clientId, kind);
  const fixed: Line[] = ITEMS[kind].map((i) => { const s = saved.find((x) => x.item === i.key); return { ...i, status: s?.status ?? '', comment: s?.comment ?? '' }; });
  const last = Math.max(0, ...ITEMS[kind].map((i) => Number(i.no ?? 0)));
  const custom = saved.filter((x) => !ITEMS[kind].some((i) => i.key === x.item)).map((x, n) => ({ key: x.item, no: String(last + n + 1), label: x.label ?? '', status: x.status, comment: x.comment ?? '', custom: true }));
  return [...fixed, ...custom];
}
const progress = (ls: Line[]) => { const t = ls.filter((l) => !l.heading); return { done: t.filter((l) => l.status).length, total: t.length }; };
type Sign = { exit_date: string | null; reason: string | null; signed_by: number | null; signed_on: string | null };
const signOf = (clientId: number, kind: Kind): Sign => get<Sign>('SELECT * FROM ops_signoff WHERE client_id = ? AND kind = ?', clientId, kind) ?? { exit_date: null, reason: null, signed_by: null, signed_on: null };
const nameOf = (id: number | null) => { const e = id ? get('SELECT first_name, last_name FROM employees WHERE id = ?', id) : undefined; return e ? fullName(e) : ''; };

/* ---------- who still has access to a client ---------- */
type System = 'unmaze' | 'basecamp' | 'dropbox' | 'staffing';
const SYSTEM_LABEL: Record<System, string> = { unmaze: 'Unmaze App', basecamp: 'Basecamp', dropbox: 'Dropbox', staffing: 'Client staffing' };
const SHEET_FIELD: Record<string, string> = { unmaze: 'scope', basecamp: 'projects', dropbox: 'folders' };
interface Grant { key: string; system: System; employeeId: number | null; person: string; left: boolean; where: Set<string>; cells: Array<[number, number]> }
const hasAccess = (v: string) => v === 'Y' || /^level/i.test(v);
const listed = (v: unknown) => String(v ?? '').split(';').map((x) => x.trim()).filter(Boolean);

export function accessLeft(c: { id: number; name: string }): Grant[] {
  const emps = new Map(all('SELECT id, first_name, last_name, status FROM employees').map((e) => [e.id as number, e]));
  const out = new Map<string, Grant>();
  const grant = (system: System, employeeId: number | null, person: string, where: string): Grant => {
    const e = employeeId ? emps.get(employeeId) : undefined, name = e ? fullName(e) : person;
    const key = `${system}|${employeeId ?? `p:${name.toLowerCase()}`}`;
    const g = out.get(key) ?? { key, system, employeeId, person: name, left: e?.status === 'left', where: new Set<string>(), cells: [] };
    g.where.add(where); out.set(key, g); return g;
  };
  for (const x of all('SELECT r.id rid, r.system, k.id cid, k.employee_id, k.person, v.value FROM ops_access_row r JOIN ops_access_cell v ON v.row_id = r.id JOIN ops_access_col k ON k.id = v.col_id WHERE r.client_id = ? OR (r.client_id IS NULL AND r.item = ? COLLATE NOCASE)', c.id, c.name)) {
    if (hasAccess(x.value) && x.system in SHEET_FIELD) grant(x.system as System, x.employee_id, x.person, `Access matrix (${x.value})`).cells.push([x.rid, x.cid]);
  }
  for (const s of all('SELECT * FROM client_staff WHERE client_id = ?', c.id)) {
    if (s.access_level != null || s.access_granted) grant('unmaze', s.employee_id, String(s.resource ?? ''), s.access_level != null ? `Client staffing (Level ${s.access_level})` : 'Client staffing');
    if (s.assigned) grant('staffing', s.employee_id, String(s.resource ?? ''), 'Assigned to the client');
  }
  for (const s of all("SELECT employee_id, item, data FROM employee_setup WHERE item IN ('unmaze','basecamp','dropbox')")) {
    let data: Record<string, unknown> = {}; try { data = JSON.parse(s.data); } catch { /* unreadable details grant nothing here */ }
    if (listed(data[SHEET_FIELD[s.item]]).some((n) => n.toLowerCase() === c.name.toLowerCase())) grant(s.item as System, s.employee_id, '', 'Joining set-up sheet');
  }
  const order = Object.keys(SYSTEM_LABEL);
  return [...out.values()].sort((a, b) => a.person.localeCompare(b.person) || order.indexOf(a.system) - order.indexOf(b.system));
}

/** Records the removal of one person's access to the client everywhere this app holds it. */
function removeGrant(req: Request, c: ClientRow, g: Grant) {
  for (const [row, col] of g.cells) {
    run('UPDATE ops_access_cell SET value = ?, given = NULL WHERE row_id = ? AND col_id = ?', g.system === 'unmaze' ? '-' : 'N', row, col);
  }
  const mine = g.employeeId ? 'employee_id = ?' : 'employee_id IS NULL AND LOWER(resource) = LOWER(?)';
  const who = g.employeeId ?? g.person;
  if (g.system === 'unmaze') run(`UPDATE client_staff SET access_level = NULL, access_granted = 0 WHERE client_id = ? AND ${mine}`, c.id, who);
  if (g.system === 'staffing') run(`UPDATE client_staff SET assigned = 0 WHERE client_id = ? AND ${mine}`, c.id, who);
  run('DELETE FROM client_staff WHERE client_id = ? AND assigned = 0 AND access_level IS NULL AND access_granted = 0', c.id);
  if (g.employeeId && SHEET_FIELD[g.system]) {
    const s = get<{ data: string }>('SELECT data FROM employee_setup WHERE employee_id = ? AND item = ?', g.employeeId, g.system);
    let data: Record<string, string> | null = null; try { data = s ? JSON.parse(s.data) : null; } catch { /* left as it is */ }
    const field = SHEET_FIELD[g.system];
    if (data && data[field]) {
      data[field] = listed(data[field]).filter((n) => n.toLowerCase() !== c.name.toLowerCase()).join('; ');
      run('UPDATE employee_setup SET data = ?, updated_by = ?, updated_at = ? WHERE employee_id = ? AND item = ?', JSON.stringify(data), req.user!.id, iso(), g.employeeId, g.system);
    }
  }
  run('INSERT INTO ops_exit_removal (client_id, employee_id, person, system, removed_on, removed_by) VALUES (?,?,?,?,?,?)', c.id, g.employeeId, g.employeeId ? null : g.person, g.system, today(), req.user!.id);
  audit(req, 'ops.client_access_removed', 'client', c.id, { system: g.system, employee: g.employeeId });
}
const removals = (clientId: number) => all('SELECT r.*, e.first_name, e.last_name FROM ops_exit_removal r LEFT JOIN employees e ON e.id = r.employee_id WHERE r.client_id = ? ORDER BY r.id', clientId)
  .map((r) => ({ person: r.employee_id ? fullName(r) : String(r.person ?? ''), system: SYSTEM_LABEL[r.system as System] ?? r.system, on: r.removed_on as string }));

/** What still stands between this checklist and its sign-off. */
function blockers(c: ClientRow, kind: Kind): string[] {
  const p = progress(lines(c.id, kind)), out: string[] = [];
  if (p.done < p.total) out.push(`${p.total - p.done} checklist item(s) still pending`);
  if (kind === 'exit') {
    if (!signOf(c.id, 'exit').exit_date) out.push('the exit date is not entered');
    const n = accessLeft(c).length; if (n) out.push(`${n} access line(s) not yet removed`);
  }
  return out;
}

/* ---------- screens ---------- */
export const PRINTER = raw('<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 9V3h10v6M7 18H4v-7a2 2 0 012-2h12a2 2 0 012 2v7h-3M7 14h10v7H7z"/></svg>');
const printLink = (kind: Kind, id: number, text: string): Raw => html`<a class="btn" href="/ops/${kind}/${id}/print" title="Print" aria-label="Print the ${TITLE[kind].toLowerCase()}">${PRINTER}${text}</a>`;
const signBadge = (s: Sign) => (s.signed_on ? badge(`Signed off ${fmtDate(s.signed_on)}`, 'ok') : badge('Not signed off', 'warn'));

const statusSelect = (name: string, label: string, value: string) => html`<select name="${name}" aria-label="Status of ${label}">${STATUSES.map(([v, t]) => html`<option value="${v}" ${v === value ? raw('selected') : ''}>${t}</option>`)}</select>`;
const checklistTable = (ls: Line[]) => html`<div class="tablewrap"><table class="checklist"><thead><tr><th>S No</th><th>Particulars</th><th>Status</th><th>Comments</th></tr></thead><tbody>
  ${ls.map((l) => html`<tr><td>${l.no ?? ''}</td>
    <td>${l.custom ? html`<input name="label_${l.key}" value="${l.label}" maxlength="200" aria-label="Particulars">` : l.label}</td>
    <td>${l.heading ? '' : statusSelect(`status_${l.key}`, l.label, l.status)}</td>
    <td><input name="comment_${l.key}" value="${l.comment}" maxlength="500" aria-label="Comments on ${l.label}"></td></tr>`)}
  ${Array.from({ length: EXTRA_ROWS }, (_, i) => html`<tr><td></td><td><input name="new_label_${i}" maxlength="200" placeholder="Add an item" aria-label="New item"></td><td>${statusSelect(`new_status_${i}`, 'new item', '')}</td><td><input name="new_comment_${i}" maxlength="500" aria-label="Comments on the new item"></td></tr>`)}
  </tbody></table></div>`;

function signCard(req: Request, c: ClientRow, kind: Kind) {
  const s = signOf(c.id, kind), wait = blockers(c, kind);
  const people = activeEmployees().map((e) => [e.id, fullName(e)] as [number, string]);
  return html`<div class="card"><h2>Sign off</h2>${s.signed_on ? html`<p>${badge('Signed off', 'ok')} by <b>${nameOf(s.signed_by) || 'a former employee'}</b> on ${fmtDate(s.signed_on)}. Saving a change to the form removes the sign-off.</p>` : ''}
  ${wait.length ? html`<p class="muted">${s.signed_on ? 'Since the sign-off: ' : 'Sign off becomes available when nothing is left: '}${wait.join('; ')}.</p>` : ''}
  ${!s.signed_on && !wait.length ? form(csrf(req), `/ops/${kind}/${c.id}/signoff`, html`<div class="grid3">${select('signed_by', 'Signed off by', people, req.user!.id, { required: true })}${input('signed_on', 'Date', today(), { type: 'date', required: true, attrs: `max="${today()}"` })}</div>${button('Sign off', 'primary')}`,
    kind === 'exit' && c.status !== 'Exit' ? { confirm: `Sign off the exit of ${c.name}? The client will be marked as exited.` } : {}) : ''}</div>`;
}

/* ---------- onboarding ---------- */
opsChecklistRouter.get('/ops/onboarding', view, (req, res) => {
  const rows = all<ClientRow>(`${CLIENTS} WHERE c.status != 'Exit' ORDER BY c.status != 'New', c.name COLLATE NOCASE`);
  res.send(render(req, 'Client onboarding', html`<p class="muted">The onboarding checklist for each client. Select a client to fill it in.</p>
  ${table(['Client', 'Team', 'Mandate start date', 'Completed', 'Sign off', ''], rows.map((c) => { const p = progress(lines(c.id, 'onboarding'));
    return [html`<a href="/ops/onboarding/${c.id}">${c.name}</a>${c.status === 'New' ? html` ${badge('new', 'warn')}` : ''}`, c.team ?? '—', fmtDate(c.mandate_start), `${p.done} of ${p.total}`, signBadge(signOf(c.id, 'onboarding')), printLink('onboarding', c.id, '')]; }), { empty: 'No clients.' })}`, C));
});
opsChecklistRouter.get('/ops/onboarding/:id', view, (req, res) => {
  const c = client(req); if (!c) return notFound(req, res);
  res.send(render(req, `Onboarding: ${c.name}`, html`<p><a href="/ops/onboarding">← All clients</a> · <a href="/ops/clients/${c.id}">Client master</a></p>
  <div class="card"><div class="printbar">${printLink('onboarding', c.id, ' Print')}</div><p class="muted">Mandate start date: ${fmtDate(c.mandate_start)} · Team ${c.team ?? '—'}</p>
  ${form(csrf(req), `/ops/onboarding/${c.id}`, html`${checklistTable(lines(c.id, 'onboarding'))}${button('Save', 'primary')}`)}</div>
  ${signCard(req, c, 'onboarding')}`, C));
});

/* ---------- exit ---------- */
opsChecklistRouter.get('/ops/exit', view, (req, res) => {
  const asked = I(req.query.client);
  if (asked && get('SELECT 1 FROM clients WHERE id = ?', asked)) return res.redirect(303, `/ops/exit/${asked}`);
  const active = all<ClientRow>(`${CLIENTS} WHERE c.status != 'Exit' ORDER BY c.name COLLATE NOCASE`);
  const rows = all<ClientRow>(`${CLIENTS} WHERE c.status = 'Exit' OR c.id IN (SELECT client_id FROM ops_signoff WHERE kind = 'exit') OR c.id IN (SELECT client_id FROM ops_check WHERE kind = 'exit') ORDER BY c.name COLLATE NOCASE`);
  res.send(render(req, 'Client offboarding', html`
  <div class="card"><h2>Start a client exit</h2><form method="get" action="/ops/exit" class="filters">${select('client', 'Client', active.map((c) => [c.id, c.name] as [number, string]), '', { blank: '—', required: true })}<button class="btn primary" type="submit">Open exit form</button></form></div>
  ${table(['Client', 'Exit date', 'Access still to remove', 'Sign off', ''], rows.map((c) => { const s = signOf(c.id, 'exit'), n = accessLeft(c).length;
    return [html`<a href="/ops/exit/${c.id}">${c.name}</a>${c.status === 'Exit' ? '' : html` ${badge('still active', 'warn')}`}`, fmtDate(s.exit_date), n ? badge(`${n} line(s)`, 'bad') : badge('none', 'ok'), signBadge(s), printLink('exit', c.id, '')]; }), { empty: 'No client exits yet.' })}`, C));
});
opsChecklistRouter.get('/ops/exit/:id', view, (req, res) => {
  const c = client(req); if (!c) return notFound(req, res);
  const s = signOf(c.id, 'exit'), left = accessLeft(c), done = removals(c.id);
  res.send(render(req, `Client exit: ${c.name}`, html`<p><a href="/ops/exit">← All client exits</a> · <a href="/ops/clients/${c.id}">Client master</a></p>
  <div class="card"><div class="printbar">${printLink('exit', c.id, ' Print')}</div><h2>Exit form</h2>
  ${form(csrf(req), `/ops/exit/${c.id}`, html`<div class="grid3">${input('exit_date', 'Exit date', s.exit_date ?? '', { type: 'date' })}</div>${textarea('reason', 'Reason for exit and handover notes', s.reason ?? '', { rows: 3 })}
    ${checklistTable(lines(c.id, 'exit'))}${button('Save', 'primary')}`)}</div>
  <div class="card"><h2>Employee access to remove <small class="muted">${left.length}</small></h2>
  ${left.length ? html`<p class="muted">Remove the access in Basecamp, Dropbox and the Unmaze site first, then tick the line. This updates the access matrix, client staffing and set-up sheets here; it does not change those systems.</p>
    ${form(csrf(req), `/ops/exit/${c.id}/remove`, html`${table([html`<label class="chk"><input type="checkbox" data-tick-all="rm"> Removed</label>`, 'Employee', 'Access to', 'Recorded in'], left.map((g) => [
      html`<input type="checkbox" name="rm" value="${g.key}" aria-label="${g.person}, ${SYSTEM_LABEL[g.system]}">`, g.left ? html`${g.person} ${badge('left', 'bad')}` : g.person, SYSTEM_LABEL[g.system], [...g.where].join(', ')]))}${button('Mark ticked as removed', 'primary')}`,
      { confirm: 'Mark the ticked access as removed? Only tick what has already been removed in the system itself.' })}` : html`<p>${badge('Nothing left', 'ok')} No employee access to this client is recorded in this app.</p>`}
  ${done.length ? html`<h3>Removed</h3>${table(['Employee', 'Access to', 'Removed on'], done.map((r) => [r.person, r.system, fmtDate(r.on)]))}` : ''}</div>
  ${signCard(req, c, 'exit')}`, C));
});
opsChecklistRouter.post('/ops/exit/:id/remove', manage, (req, res) => {
  const c = client(req); if (!c) return notFound(req, res);
  const chosen = new Set(([] as unknown[]).concat(body(req).rm ?? []).map(String));
  let n = 0;
  tx(() => { for (const g of accessLeft(c)) if (chosen.has(g.key)) { removeGrant(req, c, g); n++; } });
  back(req, res, `/ops/exit/${c.id}`, n ? `${n} access line(s) recorded as removed.` : 'Nothing was ticked.', n ? 'ok' : 'err');
});

/* ---------- saving and signing off (both forms) ---------- */
function save(req: Request, res: Response, kind: Kind) {
  const c = client(req); if (!c) return notFound(req, res);
  const b = body(req), page = `/ops/${kind}/${c.id}`, now = lines(c.id, kind);
  const comment = (v: unknown) => S(v, 500), status = (v: unknown) => (STATUSES.some(([s]) => s === v) ? String(v) : '');
  const next: Line[] = [], removed: string[] = [];
  for (const l of now) {
    const v: Line = { ...l, status: !l.heading && `status_${l.key}` in b ? status(b[`status_${l.key}`]) : l.status, comment: `comment_${l.key}` in b ? comment(b[`comment_${l.key}`]) : l.comment };
    if (l.custom && `label_${l.key}` in b) { v.label = S(b[`label_${l.key}`], 200); if (!v.label) { removed.push(l.key); continue; } }
    next.push(v);
  }
  let n = Math.max(0, ...now.filter((l) => l.custom).map((l) => Number(l.key.slice(1)) || 0));
  for (let i = 0; i < EXTRA_ROWS; i++) {
    const label = S(b[`new_label_${i}`], 200);
    if (label) next.push({ key: `x${++n}`, label, status: status(b[`new_status_${i}`]), comment: comment(b[`new_comment_${i}`]), custom: true });
  }
  const s = signOf(c.id, kind);
  const exitDate = kind === 'exit' && 'exit_date' in b ? S(b.exit_date, 10) : s.exit_date ?? '';
  const reason = kind === 'exit' && 'reason' in b ? S(b.reason, 1000) : s.reason ?? '';
  if (exitDate && !isDate(exitDate)) return back(req, res, page, 'Choose a valid exit date. Nothing was saved.', 'err');
  if ([reason, ...next.flatMap((l) => [l.label, l.comment])].some((t) => t && looksSecret('client', t))) return back(req, res, page, 'Something typed looks like a password or a one-time code. Never record those. Nothing was saved.', 'err');
  const changed = next.filter((l) => { const o = now.find((x) => x.key === l.key); return !o ? true : o.status !== l.status || o.comment !== l.comment || o.label !== l.label; }).map((l) => l.key);
  const header = exitDate !== (s.exit_date ?? '') || reason !== (s.reason ?? '');
  if (!changed.length && !removed.length && !header) return back(req, res, page, 'Nothing changed.');
  tx(() => {
    for (const key of removed) run('DELETE FROM ops_check WHERE client_id = ? AND kind = ? AND item = ?', c.id, kind, key);
    next.forEach((l, i) => { if (changed.includes(l.key)) run(`INSERT INTO ops_check (client_id, kind, item, label, status, comment, sort, updated_by, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(client_id, kind, item) DO UPDATE SET label = excluded.label, status = excluded.status, comment = excluded.comment, updated_by = excluded.updated_by, updated_at = excluded.updated_at`, c.id, kind, l.key, l.custom ? l.label : null, l.status, l.comment || null, i, req.user!.id, iso()); });
    run(`INSERT INTO ops_signoff (client_id, kind, exit_date, reason, updated_by, updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(client_id, kind) DO UPDATE SET exit_date = excluded.exit_date, reason = excluded.reason, signed_by = NULL, signed_on = NULL, updated_by = excluded.updated_by, updated_at = excluded.updated_at`, c.id, kind, exitDate || null, reason || null, req.user!.id, iso());
    audit(req, 'ops.checklist_saved', 'client', c.id, { form: kind, items: [...changed, ...removed], details_changed: header, sign_off_removed: !!s.signed_on });
  });
  back(req, res, page, s.signed_on ? 'Saved. The earlier sign-off was removed: sign off again.' : 'Saved.');
}
function signOff(req: Request, res: Response, kind: Kind) {
  const c = client(req); if (!c) return notFound(req, res);
  const b = body(req), page = `/ops/${kind}/${c.id}`, on = S(b.signed_on, 10), by = I(b.signed_by);
  const wait = blockers(c, kind);
  if (wait.length) return back(req, res, page, `Not signed off: ${wait.join('; ')}.`, 'err');
  if (!isDate(on) || on > today()) return back(req, res, page, 'Choose a sign-off date that is not in the future.', 'err');
  if (!by || !get("SELECT 1 FROM employees WHERE id = ? AND status != 'left'", by)) return back(req, res, page, 'Choose who is signing off.', 'err');
  tx(() => {
    run(`INSERT INTO ops_signoff (client_id, kind, signed_by, signed_on, updated_by, updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(client_id, kind) DO UPDATE SET signed_by = excluded.signed_by, signed_on = excluded.signed_on, updated_by = excluded.updated_by, updated_at = excluded.updated_at`, c.id, kind, by, on, req.user!.id, iso());
    if (kind === 'exit' && c.status !== 'Exit') { run("UPDATE clients SET status = 'Exit' WHERE id = ?", c.id); audit(req, 'ops.client_updated', 'client', c.id, { status: 'Exit' }); }
    audit(req, 'ops.checklist_signed', 'client', c.id, { form: kind, signed_by: by });
  });
  back(req, res, page, 'Signed off.');
}
for (const kind of ['onboarding', 'exit'] as const) {
  opsChecklistRouter.post(`/ops/${kind}/:id`, manage, (req, res) => { save(req, res, kind); });
  opsChecklistRouter.post(`/ops/${kind}/:id/signoff`, manage, (req, res) => { signOff(req, res, kind); });
  opsChecklistRouter.get(`/ops/${kind}/:id/print`, view, (req, res) => {
    const c = client(req); if (!c) return notFound(req, res);
    res.send(printPage(c, kind));
  });
}

/* ---------- printout ---------- */
function printPage(c: ClientRow, kind: Kind): string {
  const s = signOf(c.id, kind), ls = lines(c.id, kind);
  const left = kind === 'exit' ? accessLeft(c) : [], done = kind === 'exit' ? removals(c.id) : [];
  const facts: Array<[string, string]> = [['Client', c.name], ['Team', c.team ?? ''], ['Mandate start date', c.mandate_start ? fmtDate(c.mandate_start) : '']];
  if (kind === 'exit') facts.push(['Exit date', s.exit_date ? fmtDate(s.exit_date) : ''], ['Reason and handover notes', s.reason ?? '']);
  return '<!DOCTYPE html>' + html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${TITLE[kind]} - ${c.name}</title><link rel="stylesheet" href="/static/report.css"><script src="/static/app.js" defer></script></head><body>
<div class="toolbar"><a href="/ops/${kind}/${c.id}">← Back to the form</a><button type="button" data-print>Print / Save as PDF</button></div>
<table class="page"><thead><tr><td><img class="logo" src="/static/unmaze-logo.png" alt="Un-maze"></td></tr></thead>
<tfoot><tr><td><div class="foot"><span>Confidential | For Internal Use Only</span><span>Urban Habitats Private Limited</span></div></td></tr></tfoot>
<tbody><tr><td>
<h1>${TITLE[kind]}</h1>
${s.signed_on ? '' : html`<p class="draft">Draft: not yet signed off</p>`}
<table class="grid two"><tbody>${facts.map(([k, v]) => html`<tr><td>${k}</td><td>${v}</td></tr>`)}</tbody></table>
<table class="grid checklist"><thead><tr><th>S No</th><th>Particulars</th><th>Status</th><th>Comments</th></tr></thead><tbody>
${ls.map((l) => html`<tr><td>${l.no ?? ''}</td><td>${l.label}</td><td>${l.heading ? '' : statusLabel(l.status)}</td><td>${l.comment}</td></tr>`)}</tbody></table>
${kind === 'exit' ? html`<h2>Employee access removed</h2>${done.length ? html`<table class="grid"><thead><tr><th>Employee</th><th>Access to</th><th>Removed on</th></tr></thead><tbody>${done.map((r) => html`<tr><td>${r.person}</td><td>${r.system}</td><td>${fmtDate(r.on)}</td></tr>`)}</tbody></table>` : html`<p>None recorded.</p>`}
  ${left.length ? html`<h2>Access still to remove</h2><table class="grid"><thead><tr><th>Employee</th><th>Access to</th></tr></thead><tbody>${left.map((g) => html`<tr><td>${g.person}</td><td>${SYSTEM_LABEL[g.system]}</td></tr>`)}</tbody></table>` : ''}` : ''}
<section><h2>Sign Off :</h2><div class="sign"></div><p><b>Name:</b> ${nameOf(s.signed_by)}</p><p><b>Date:</b> ${s.signed_on ? fmtDate(s.signed_on) : ''}</p></section>
</td></tr></tbody></table></body></html>`.s;
}
