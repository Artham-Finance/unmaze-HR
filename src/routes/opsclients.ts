// Client Operations (OPS): the client master, with Excel download and bulk upload. Managers and HR only.
// Upload: preview first, nothing saved until confirmed, a database backup, one transaction. Blank cells keep what is saved.
// Nothing in the file is evaluated, and the audit log records which fields changed, never their values.
import { Router, type Request } from 'express';
import ExcelJS from 'exceljs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx, db } from '../db.ts';
import { config } from '../config.ts';
import { audit } from '../audit.ts';
import { needPerm, render, back, notFound, S, I, body, idParam } from '../http.ts';
import { html, raw, table, form, input, select, textarea, button, badge, opts, fmtDate } from '../views.ts';
import { today, iso } from '../clock.ts';
import { validateUpload } from '../uploads.ts';
import { fullName, activeEmployees } from '../lib.ts';
import { safeCell, rawOf, textOf, parseDate, asDate, type Cellv } from '../xlsxutil.ts';
import { looksSecret } from './setupsheets.ts';

export const opsClientsRouter = Router();
const view = needPerm('ops.view'), manage = needPerm('ops.manage');
const C = { classification: 'Confidential', wide: true } as const;
const MAX_ROWS = 2000, MAX_FILE = 5 * 1024 * 1024, TTL_MS = 30 * 60 * 1000;
export const CATEGORIES = ['A', 'B', 'C'];
export const SERVICES = ['SaaS', 'Book keeping', 'Compliance and MIS', 'Only MIS', 'Others'];
const ENTERPRISE = ['Micro', 'Small', 'Medium', 'NA'], YES_NO = ['Yes', 'No', 'NA'];

type Key = 'name' | 'url' | 'partner' | 'team' | 'delivery_head' | 'project_lead' | 'project_support_1' | 'project_support_2' | 'category' | 'service_type' | 'fees' | 'mandate_start' | 'msme' | 'msme_number' | 'msme_type' | 'msme_cert' | 'msme_name';
interface Col { key: Key; header: string; width: number; max: number; also?: string[]; derived?: boolean }
/** The client master, in the order shown on screen and in Excel. */
const COLS: Col[] = [
  { key: 'name', header: 'Name', width: 30, max: 120, also: ['client', 'clientname'] },
  { key: 'url', header: 'Unmaze URL', width: 40, max: 200, also: ['unamzeurl', 'url'] },
  { key: 'partner', header: 'Partner in charge', width: 22, max: 80 },
  { key: 'team', header: 'Team', width: 14, max: 60 },
  { key: 'delivery_head', header: 'Delivery head', width: 22, max: 80, derived: true }, // follows the team
  { key: 'project_lead', header: 'Project lead', width: 22, max: 80 },
  { key: 'project_support_1', header: 'Project support 1', width: 22, max: 120 },
  { key: 'project_support_2', header: 'Project support 2', width: 22, max: 120 },
  { key: 'category', header: 'Category (A/B/C)', width: 16, max: 1, also: ['category'] },
  { key: 'service_type', header: 'Type of services', width: 22, max: 40, also: ['typeofservice'] },
  { key: 'fees', header: 'Monthly fees', width: 16, max: 20, also: ['fees', 'fee'] },
  { key: 'mandate_start', header: 'Mandate start date', width: 18, max: 20 },
  { key: 'msme', header: 'MSME (Yes/No)', width: 16, max: 3, also: ['msme'] },
  { key: 'msme_number', header: 'MSME number', width: 24, max: 40, also: ['msmeno'] },
  { key: 'msme_type', header: 'Type of enterprise', width: 18, max: 30 },
  { key: 'msme_cert', header: 'MSME certificate copy (Yes/No)', width: 28, max: 3 },
  { key: 'msme_name', header: 'Registered name (MSME)', width: 40, max: 160 },
];
/* MSME details are kept per registered legal entity (ops_msme); a client usually has one, a group can have several. */
const MSME: Partial<Record<Key, string>> = { msme: 'msme', msme_number: 'udyam_no', msme_type: 'enterprise_type', msme_cert: 'cert_copy', msme_name: 'legal_name' };
const isMsmeKey = (k: Key) => k in MSME;
const OWN = COLS.filter((c) => !c.derived && !['name', 'url', 'team'].includes(c.key) && !isMsmeKey(c.key)).map((c) => c.key); // kept in ops_client_master
type Values = Partial<Record<Key, string | number | null>>;
type Client = Values & { id: number; status: string; name: string; entities: number };
interface Entity { id: number; client_id: number | null; legal_name: string; msme: string | null; enterprise_type: string | null; udyam_no: string | null; cert_copy: string | null }

const SELECT = `SELECT c.id, c.name, c.status, c.team, c.url, m.partner, m.project_lead, m.project_support_1, m.project_support_2, m.category, m.service_type, m.fees, m.mandate_start
  FROM clients c LEFT JOIN ops_client_master m ON m.client_id = c.id`;

/* ---------- drop-down choices: kept in the database (they are people's names), edited on the client master page ---------- */
type List = 'partner' | 'team' | 'project_lead';
const LISTS: List[] = ['partner', 'team', 'project_lead'];
const isList = (k: Key): k is List => (LISTS as string[]).includes(k);
const choices = (kind: List) => all<{ value: string; head: string | null }>('SELECT value, head FROM ops_choices WHERE kind = ? ORDER BY sort', kind);
const headOf = (team: unknown) => (team ? get<{ head: string | null }>("SELECT head FROM ops_choices WHERE kind = 'team' AND value = ? COLLATE NOCASE", String(team))?.head ?? null : null);
/** One entry per line; a team line reads "Team - Delivery head". */
export function saveChoices(text: Record<List, string>): Record<List, number> {
  const count = {} as Record<List, number>;
  tx(() => {
    for (const kind of LISTS) {
      const seen = new Set<string>();
      run('DELETE FROM ops_choices WHERE kind = ?', kind);
      for (const line of text[kind].split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 50)) {
        const [first, ...rest] = kind === 'team' ? line.split(/\s+[-–—]\s+/) : [line];
        const value = first.slice(0, 60), head = rest.join(' - ').slice(0, 60) || null;
        if (seen.has(value.toLowerCase())) continue;
        seen.add(value.toLowerCase());
        run('INSERT INTO ops_choices (kind, value, head, sort) VALUES (?,?,?,?)', kind, value, head, seen.size);
      }
      count[kind] = seen.size;
    }
  });
  return count;
}

const entitiesOf = (clientId: number) => all<Entity>('SELECT * FROM ops_msme WHERE client_id = ? ORDER BY legal_name COLLATE NOCASE', clientId);
/** The register spells Yes as "MSME". */
const yesNo = (v: string | null) => (!v ? null : /^(msme|yes|y)$/i.test(v) ? 'Yes' : /^(no|n)$/i.test(v) ? 'No' : v);
function msmeValues(list: Entity[]): Values {
  if (list.length === 1) { const e = list[0]; return { msme: yesNo(e.msme), msme_number: e.udyam_no || null, msme_type: e.enterprise_type || null, msme_cert: yesNo(e.cert_copy), msme_name: e.legal_name }; }
  const flags = new Set(list.map((e) => yesNo(e.msme)));
  return { msme: !list.length ? null : flags.size === 1 ? [...flags][0] : 'Mixed', msme_number: list.length ? `${list.length} entities` : null, msme_type: null, msme_cert: null, msme_name: null };
}
const withHead = (c: Client) => { const list = entitiesOf(c.id); return Object.assign(c, { delivery_head: headOf(c.team), entities: list.length }, msmeValues(list)) as Client; };
const allClients = () => (all(`${SELECT} ORDER BY c.status = 'Exit', c.team IS NULL, c.team, c.name`) as Client[]).map(withHead);
const oneClient = (id: number) => { const c = get(`${SELECT} WHERE c.id = ?`, id) as Client | undefined; return c && withHead(c); };
const byName = (name: string) => { const c = get(`${SELECT} WHERE c.name = ? COLLATE NOCASE`, name) as Client | undefined; return c && withHead(c); };
const teams = () => all<{ team: string }>("SELECT DISTINCT team FROM clients WHERE team IS NOT NULL AND team != '' ORDER BY team").map((t) => t.team);
/* Project support is picked from the employee directory, so that list needs no upkeep here. */
const isSupport = (k: Key) => k === 'project_support_1' || k === 'project_support_2';
const staffNames = () => activeEmployees().map((e) => fullName(e));
/** Who looks after a client, under the client master's own headings; shown on the weekly meeting page. */
export function clientRoles(id: number): [string, string | null][] {
  const c = oneClient(id);
  return (['partner', 'team', 'delivery_head', 'project_lead', 'project_support_1', 'project_support_2'] as Key[]).map((k) => [COLS.find((d) => d.key === k)!.header, (c?.[k] as string | null | undefined) || null]);
}
const rupees = (v: unknown) => (v == null || v === '' ? '' : `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const show = (k: Key, v: unknown) => (v == null || v === '' ? '—' : k === 'fees' ? rupees(v) : k === 'mandate_start' ? fmtDate(String(v)) : String(v));
const simple = (t: string) => t.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

/** Turns what was typed (on screen or in a cell) into the stored value. Blank is null. */
function parse(k: Key, text: string): { value: string | number | null; problem?: string } {
  const col = COLS.find((c) => c.key === k)!, t = text.trim();
  if (!t) return { value: null };
  if (isList(k)) {
    const list = choices(k).map((c) => c.value), typed = k === 'team' ? t.split(/\s+[-–—]\s+/)[0] : t;
    if (list.length) { const v = list.find((x) => x.toLowerCase() === typed.toLowerCase()); return v ? { value: v } : { value: null, problem: `${col.header}: use one of ${list.join(', ')}` }; }
  }
  if (isSupport(k)) {
    const full = staffNames().find((n) => simple(n) === simple(t)); if (full) return { value: full };
    const first = activeEmployees().filter((e) => simple(String(e.first_name)) === simple(t)); // a first name alone, when only one person has it
    return first.length === 1 ? { value: fullName(first[0]) } : { value: null, problem: `${col.header}: choose one person from the employee directory (full name)` };
  }
  if (k === 'category') { const v = t.toUpperCase(); return CATEGORIES.includes(v) ? { value: v } : { value: null, problem: `${col.header}: use A, B or C` }; }
  if (k === 'msme' || k === 'msme_cert') { const n = simple(t); return n === 'yes' || n === 'y' || n === 'msme' ? { value: 'Yes' } : n === 'no' || n === 'n' ? { value: 'No' } : n === 'na' ? { value: 'NA' } : { value: null, problem: `${col.header}: use Yes, No or NA` }; }
  if (k === 'msme_type') { const v = ENTERPRISE.find((x) => simple(x) === simple(t)); return v ? { value: v } : { value: null, problem: `${col.header}: use one of ${ENTERPRISE.join(', ')}` }; }
  if (k === 'mandate_start') { const d = parseDate(t); return d && d >= '1990-01-01' && d <= '2100-01-01' ? { value: d } : { value: null, problem: `${col.header}: enter a date such as 01 Apr 2026` }; }
  if (k === 'service_type') {
    const n = simple(t), v = SERVICES.find((s) => simple(s) === n) ?? (n === 'bookkeeping' ? 'Book keeping' : n === 'misonly' ? 'Only MIS' : n === 'other' ? 'Others' : null);
    return v ? { value: v } : { value: null, problem: `${col.header}: use one of ${SERVICES.join(', ')}` };
  }
  if (k === 'fees') {
    const n = t.replace(/(₹|rs\.?|inr|,|\s|\/-)/gi, '');
    return /^\d+(\.\d{1,2})?$/.test(n) && Number(n) <= 1e10 ? { value: Number(n) } : { value: null, problem: `${col.header}: enter the amount as a number` };
  }
  if (t.length > col.max) return { value: null, problem: `${col.header}: too long (up to ${col.max} characters)` };
  if (k === 'url' && !/^https?:\/\/\S+$/i.test(t)) return { value: null, problem: `${col.header}: must start with http:// or https://` };
  if (k !== 'msme_number' && k !== 'msme_name' && looksSecret('client', t)) return { value: null, problem: `${col.header}: looks like a password or a one-time code. Never record those` };
  return { value: t };
}

function save(id: number, v: Values) {
  const cur = oneClient(id)!;
  const next = { ...cur, ...v };
  run('UPDATE clients SET name = ?, team = ?, url = ? WHERE id = ?', next.name, next.team ?? null, next.url ?? null, id);
  run(`INSERT INTO ops_client_master (client_id, ${OWN.join(', ')}) VALUES (?${', ?'.repeat(OWN.length)}) ON CONFLICT(client_id) DO UPDATE SET ${OWN.map((k) => `${k} = excluded.${k}`).join(', ')}`,
    id, ...OWN.map((k) => next[k] ?? null));
  saveMsme(id, String(next.name), v);
}
/** Writes the MSME fields to the client's one registered entity, creating it (or taking over an unmatched register entry of that name) when there is none. */
function saveMsme(clientId: number, clientName: string, v: Values) {
  const sent = (Object.keys(MSME) as Key[]).filter((k) => k in v);
  if (!sent.length) return;
  let list = entitiesOf(clientId);
  if (list.length > 1) return; // a group's entities are edited one by one
  if (!list.length) {
    if (!sent.some((k) => v[k])) return;
    const name = String(v.msme_name ?? clientName);
    const free = get<Entity>('SELECT * FROM ops_msme WHERE legal_name = ? COLLATE NOCASE', name);
    if (free && free.client_id !== null) return;
    if (free) run('UPDATE ops_msme SET client_id = ? WHERE id = ?', clientId, free.id); else run('INSERT INTO ops_msme (legal_name, client_id) VALUES (?,?)', name, clientId);
    list = entitiesOf(clientId);
  }
  for (const k of sent) {
    if (k === 'msme_name' && !v[k]) continue; // an entry always keeps a name
    const stored = k === 'msme' && v[k] === 'Yes' ? 'MSME' : v[k] ?? '';
    run(`UPDATE ops_msme SET ${MSME[k]} = ? WHERE id = ?`, stored, list[0].id);
  }
}
/** Why these MSME values cannot be saved for this client, or nothing. */
function msmeProblem(cur: Client | undefined, v: Values): string | undefined {
  const changed = (Object.keys(MSME) as Key[]).filter((k) => k in v && (v[k] ?? null) !== (cur?.[k] ?? null));
  if (!changed.length) return;
  if (cur && cur.entities > 1) return 'This client has several registered entities: change MSME details under "MSME entities" on its page';
  const name = v.msme_name ?? (cur && cur.entities ? null : cur?.name ?? v.name);
  if (!name) return;
  const other = get<Entity>('SELECT * FROM ops_msme WHERE legal_name = ? COLLATE NOCASE', String(name));
  if (!other || (cur && other.client_id === cur.id)) return;
  if (other.client_id !== null) return `Registered name (MSME): "${other.legal_name}" is already recorded for another client`;
  if (cur && cur.entities) return `Registered name (MSME): "${other.legal_name}" is waiting to be matched; match it on the client master page`;
}
const changedKeys = (cur: Values | undefined, next: Values) => COLS.map((c) => c.key).filter((k) => k in next && (next[k] ?? null) !== (cur?.[k] ?? null));

/* ---------- screen ---------- */
/** A drop-down of the configured choices. A saved value that is not on the list stays selectable, so saving does not wipe it. */
function pick(k: List, label: string, value: string) {
  const list = choices(k);
  if (!list.length) return input(k, label, value);
  const all_ = value && !list.some((c) => c.value === value) ? [...list, { value, head: null }] : list;
  return html`<label class="f"><span>${label}</span><select name="${k}" ${k === 'team' ? raw('data-team-head') : ''}><option value="">—</option>
    ${all_.map((c) => html`<option value="${c.value}" data-head="${c.head ?? ''}" ${c.value === value ? raw('selected') : ''}>${c.value}</option>`)}</select></label>`;
}
const fieldsFor = (v: Values, cols: Col[]) => html`<div class="grid3">${cols.map((c) => {
  const value = String(v[c.key] ?? '');
  if (isList(c.key)) return pick(c.key, c.header, value);
  if (c.derived) return html`<label class="f"><span>${c.header}</span><input value="${value}" readonly data-head-output><small class="muted">Filled in from the team</small></label>`;
  if (isSupport(c.key)) { const names = staffNames(); return select(c.key, c.header, opts(value && !names.includes(value) ? [...names, value] : names), value, { blank: '—' }); }
  if (c.key === 'category') return select(c.key, c.header, opts(CATEGORIES), value, { blank: '—' });
  if (c.key === 'service_type') return select(c.key, c.header, opts(SERVICES), value, { blank: '—' });
  if (c.key === 'msme') return select(c.key, 'MSME?', opts(value && !YES_NO.includes(value) ? [...YES_NO, value] : YES_NO), value, { blank: '—' });
  if (c.key === 'msme_cert') return select(c.key, 'Certificate copy available?', opts(value && !YES_NO.includes(value) ? [...YES_NO, value] : YES_NO), value, { blank: '—' });
  if (c.key === 'msme_type') return select(c.key, c.header, opts(value && !ENTERPRISE.includes(value) ? [...ENTERPRISE, value] : ENTERPRISE), value, { blank: '—' });
  if (c.key === 'mandate_start') return input(c.key, c.header, value, { type: 'date' });
  return input(c.key, c.key === 'fees' ? 'Monthly fees (₹)' : c.header, value, { required: c.key === 'name', type: c.key === 'url' ? 'url' : 'text', attrs: c.key === 'fees' ? 'inputmode="decimal"' : '' });
})}</div>`;
const fields = (v: Values, entities = 0) => html`${fieldsFor(v, COLS.filter((c) => !isMsmeKey(c.key)))}<h3>MSME details</h3>
  ${entities > 1 ? html`<p class="muted">This client has ${entities} registered entities: see "MSME entities" below.</p>` : fieldsFor(v, COLS.filter((c) => isMsmeKey(c.key)))}`;

/** Reads the posted form; returns the first problem in words. */
function fromForm(req: Request, cur?: Client): { values: Values; problem?: string } {
  const b = body(req), values: Values = {};
  for (const c of COLS) {
    if (c.derived || !(c.key in b)) continue; // a field that was not sent is left as it is
    const text = S(b[c.key], 300);
    if (cur && text === String(cur[c.key] ?? '')) continue; // unchanged values are not re-checked
    const p = parse(c.key, text); if (p.problem) return { values, problem: p.problem };
    values[c.key] = p.value;
  }
  if (cur ? 'name' in values && !values.name : !values.name) return { values, problem: 'Name is required.' };
  return { values, problem: msmeProblem(cur, values) };
}

opsClientsRouter.get('/ops/clients', view, (req, res) => {
  const team = S(req.query.team, 60);
  const rows = allClients().filter((c) => !team || c.team === team);
  const shown = COLS.filter((c) => c.key !== 'msme_name'); // the registered name is on the client's own page
  const loose = all<Entity>('SELECT * FROM ops_msme WHERE client_id IS NULL ORDER BY legal_name COLLATE NOCASE');
  const clientOptions = all<{ id: number; name: string }>('SELECT id, name FROM clients ORDER BY name COLLATE NOCASE').map((c) => [c.id, c.name] as [number, string]);
  res.send(render(req, 'Client master', html`
  <p><a class="btn" href="/ops/clients/export.xlsx">Download Excel</a> <a class="btn" href="/ops/clients/import">Bulk upload from Excel</a></p>
  <form method="get" action="/ops/clients" class="filters">${select('team', 'Team', opts(teams()), team, { blank: 'All teams' })}<button class="btn" type="submit">Show</button></form>
  ${table(shown.map((c) => (c.key === 'category' ? 'Category' : c.key === 'msme' ? 'MSME?' : c.key === 'msme_cert' ? 'MSME certificate' : c.header)), rows.map((c) => shown.map((col) => {
    if (col.key === 'name') return html`<a href="/ops/clients/${c.id}">${c.name}</a>${c.status === 'Exit' ? html` ${badge('exited', 'muted')}` : ''}`;
    if (col.key === 'url') return /^https?:\/\//i.test(String(c.url ?? '')) ? html`<a href="${c.url}" target="_blank" rel="noopener noreferrer">${String(c.url).replace(/^https?:\/\//i, '').replace(/\/$/, '')}</a>` : '—';
    return show(col.key, c[col.key]);
  })), { empty: 'No clients.' })}
  <div id="msme">${loose.length ? html`<div class="card"><h2>MSME entries not yet matched to a client <small class="muted">${loose.length}</small></h2>
    <p class="muted">Choose the client each registered name belongs to, then save. A group client can have several.</p>
    ${form(req.sess!.csrf, '/ops/clients/msme-links', html`${table(['Registered name', 'MSME', 'Type', 'Registration no.', 'Certificate', 'Client'], loose.map((e) => [e.legal_name, yesNo(e.msme) ?? '—', e.enterprise_type || '—', e.udyam_no || '—', e.cert_copy || '—',
      html`<select name="link_${e.id}" aria-label="Client for ${e.legal_name}"><option value="">—</option>${clientOptions.map(([id, name]) => html`<option value="${id}">${name}</option>`)}</select>`]))}${button('Save matches', 'primary')}`)}</div>` : ''}</div>
  <div class="card"><details class="editbox"><summary>Add a client</summary>${form(req.sess!.csrf, '/ops/clients', html`${fields({})}${button('Add client', 'primary')}`)}</details></div>
  <div class="card"><details class="editbox"><summary>Edit drop-down choices</summary>${form(req.sess!.csrf, '/ops/clients/choices', html`<div class="grid3">
    ${textarea('partner', 'Partner in charge (one per line)', choices('partner').map((c) => c.value).join('\n'), { rows: 5 })}
    ${textarea('team', 'Team - Delivery head (one per line)', choices('team').map((c) => (c.head ? `${c.value} - ${c.head}` : c.value)).join('\n'), { rows: 5 })}
    ${textarea('project_lead', 'Project lead (one per line)', choices('project_lead').map((c) => c.value).join('\n'), { rows: 5 })}
  </div>${button('Save choices', 'primary')}`)}</details></div>`, C));
});

// before /ops/clients/:id, which would otherwise take this address
opsClientsRouter.post('/ops/clients/msme-links', manage, (req, res) => {
  const b = body(req);
  let linked = 0;
  tx(() => {
    for (const e of all<Entity>('SELECT * FROM ops_msme WHERE client_id IS NULL')) {
      const id = I(b[`link_${e.id}`]);
      if (!id || !get('SELECT 1 FROM clients WHERE id = ?', id)) continue;
      run('UPDATE ops_msme SET client_id = ? WHERE id = ?', id, e.id);
      audit(req, 'ops.msme_saved', 'ops_msme', e.id, { client: id }); linked++;
    }
  });
  back(req, res, '/ops/clients#msme', linked ? `${linked} MSME entr${linked === 1 ? 'y' : 'ies'} matched.` : 'Nothing changed.');
});

opsClientsRouter.post('/ops/clients/choices', manage, (req, res) => {
  const b = body(req);
  const count = saveChoices({ partner: S(b.partner, 3000), team: S(b.team, 3000), project_lead: S(b.project_lead, 3000) });
  audit(req, 'ops.choices_updated', 'ops', null, count);
  back(req, res, '/ops/clients', 'Choices saved.');
});

opsClientsRouter.post('/ops/clients', manage, (req, res) => {
  const { values, problem } = fromForm(req);
  if (problem) return back(req, res, '/ops/clients', problem, 'err');
  if (byName(String(values.name))) return back(req, res, '/ops/clients', 'That client is already on the list.', 'err');
  let id = 0;
  tx(() => { id = Number(run("INSERT INTO clients (name, status) VALUES (?, 'New')", values.name).id); save(id, values); audit(req, 'ops.client_added', 'client', id); });
  back(req, res, `/ops/clients/${id}`, 'Client added.');
});

/* ---------- Excel download ---------- */
async function workbook(): Promise<Buffer> {
  const rows = allClients().filter((c) => c.status !== 'Exit');
  const wb = new ExcelJS.Workbook(); wb.creator = 'Artham HR App';
  const ws = wb.addWorksheet('Clients', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
  ws.columns = COLS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  for (const r of rows) ws.addRow(COLS.map((c) => (c.derived || (isMsmeKey(c.key) && r.entities > 1) ? null : c.key === 'fees' ? r.fees ?? null : c.key === 'mandate_start' ? (r.mandate_start ? asDate(String(r.mandate_start)) : null) : r[c.key] == null ? null : safeCell(r[c.key]))));
  ws.getColumn('mandate_start').numFmt = 'dd mmm yyyy';
  const ent = wb.addWorksheet('MSME entities', { views: [{ state: 'frozen', ySplit: 1 }] });
  ent.columns = [{ header: 'Client', width: 30 }, { header: 'Registered name', width: 46 }, { header: 'MSME', width: 10 }, { header: 'Type of enterprise', width: 20 }, { header: 'MSME number', width: 26 }, { header: 'Certificate copy', width: 18 }];
  ent.getRow(1).font = { bold: true };
  for (const e of all<any>('SELECT e.*, c.name client FROM ops_msme e LEFT JOIN clients c ON c.id = e.client_id ORDER BY c.name IS NULL, c.name, e.legal_name')) ent.addRow([safeCell(e.client ?? 'Not matched yet'), safeCell(e.legal_name), safeCell(yesNo(e.msme)), safeCell(e.enterprise_type), safeCell(e.udyam_no), safeCell(e.cert_copy)]);
  const lists = wb.addWorksheet('Lists'); lists.columns = [{ header: 'Team', width: 18 }, { header: 'Delivery head', width: 22 }, { header: 'Partner in charge', width: 22 }, { header: 'Project lead', width: 22 }, { header: 'Employees', width: 28 }];
  const staff = staffNames(); staff.forEach((n, i) => { lists.getCell(i + 2, 5).value = safeCell(n); });
  lists.getRow(1).font = { bold: true };
  const put = (kind: List, column: number, head = false) => choices(kind).forEach((c, i) => { lists.getCell(i + 2, column).value = safeCell(c.value); if (head) lists.getCell(i + 2, column + 1).value = safeCell(c.head ?? ''); });
  put('team', 1, true); put('partner', 3); put('project_lead', 4);
  const letter = (key: Key) => ws.getColumn(COLS.findIndex((c) => c.key === key) + 1).letter;
  const lastRow = rows.length + 301, teamCount = choices('team').length;
  // Delivery head is a live formula on the team, also on the empty rows where new clients are typed.
  if (teamCount) for (let r = 2; r <= lastRow; r++) ws.getCell(`${letter('delivery_head')}${r}`).value = { formula: `IFERROR(VLOOKUP(${letter('team')}${r},Lists!$A$2:$B$${teamCount + 1},2,FALSE)&"","")`, result: rows[r - 2]?.delivery_head ? String(rows[r - 2].delivery_head) : '' };
  ws.getRow(1).font = { bold: true }; ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: COLS.length } };
  ws.getColumn('fees').numFmt = '#,##0.##';
  const validate = (key: Key, source: string, error: string) => { const n = COLS.findIndex((c) => c.key === key) + 1; for (let r = 2; r <= lastRow; r++) ws.getCell(r, n).dataValidation = { type: 'list', allowBlank: true, formulae: [source], showErrorMessage: true, error }; };
  const fixed = (key: Key, values: string[]) => validate(key, `"${values.join(',')}"`, `Use one of: ${values.join(', ')}`);
  fixed('category', CATEGORIES); fixed('service_type', SERVICES); fixed('msme', YES_NO); fixed('msme_cert', YES_NO); fixed('msme_type', ENTERPRISE);
  for (const [kind, column] of [['team', 'A'], ['partner', 'C'], ['project_lead', 'D']] as const) { const n = choices(kind).length; if (n) validate(kind, `Lists!$${column}$2:$${column}$${n + 1}`, 'Pick a value from the list'); }

  if (staff.length) for (const k of ['project_support_1', 'project_support_2'] as const) validate(k, `Lists!$E$2:$E$${staff.length + 1}`, 'Pick a person from the list');

  // Totals are live formulas over the Clients sheet, so they follow any edit made there.
  const sum = wb.addWorksheet('Fees summary'); sum.columns = [{ width: 28 }, { width: 12 }, { width: 18 }];
  const col = (key: Key) => { const L = ws.getColumn(COLS.findIndex((c) => c.key === key) + 1).letter; return `Clients!$${L}$2:$${L}$${MAX_ROWS + 1}`; };
  const block = (title: string, key: Key, labels: string[]) => {
    if (!labels.length) return;
    sum.addRow([title, 'Clients', 'Monthly fees']).font = { bold: true };
    for (const label of labels) {
      const mine = rows.filter((r) => String(r[key] ?? '').toLowerCase() === label.toLowerCase());
      const row = sum.addRow([safeCell(label)]);
      row.getCell(2).value = { formula: `COUNTIF(${col(key)},A${row.number})`, result: mine.length };
      row.getCell(3).value = { formula: `SUMIF(${col(key)},A${row.number},${col('fees')})`, result: mine.reduce((t, r) => t + Number(r.fees ?? 0), 0) };
    }
    sum.addRow([]);
  };
  block('Category', 'category', CATEGORIES);
  block('Type of services', 'service_type', SERVICES);
  block('Team', 'team', [...new Set(rows.map((r) => String(r.team ?? '')).filter(Boolean))].sort());
  const total = sum.addRow(['All clients']); total.font = { bold: true };
  total.getCell(2).value = { formula: `COUNTA(${col('name')})`, result: rows.length };
  total.getCell(3).value = { formula: `SUM(${col('fees')})`, result: rows.reduce((t, r) => t + Number(r.fees ?? 0), 0) };
  sum.getColumn(3).numFmt = '#,##0.##';
  return Buffer.from(await wb.xlsx.writeBuffer());
}
opsClientsRouter.get('/ops/clients/export.xlsx', view, async (req, res) => {
  const buf = await workbook();
  audit(req, 'ops.client_master_exported', 'client', 0);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="client-master-${today()}.xlsx"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).send(buf);
});

/* ---------- Excel upload ---------- */
interface Change { line: number; name: string; isNew: boolean; values: Values; diffs: string }
interface Checked { rowsRead: number; unchanged: number; changes: Change[]; skips: { line: number; name: string; reason: string }[] }
const PENDING = new Map<string, { uid: number; at: number; c: Checked }>();

function readRows(ws: ExcelJS.Worksheet, ignored: string[]): { rows: { line: number; cells: Map<Key, Cellv> }[]; problem?: string } {
  if (ws.rowCount > MAX_ROWS + 1) return { rows: [], problem: `The sheet has too many rows (up to ${MAX_ROWS}).` };
  const known = new Map<string, Key>(COLS.filter((c) => !c.derived).flatMap((c) => [c.header, ...(c.also ?? [])].map((h) => [simple(h), c.key] as [string, Key])));
  const map = new Map<number, Key>();
  ws.getRow(1).eachCell({ includeEmpty: false }, (c, i) => { const h = textOf(rawOf(c)), k = known.get(simple(h)); if (k) map.set(i, k); else if (h && !COLS.some((d) => d.derived && simple(d.header) === simple(h))) ignored.push(h.slice(0, 50)); });
  if (![...map.values()].includes('name')) return { rows: [], problem: 'The first sheet needs a "Name" column. Use the file downloaded from this page.' };
  const rows: { line: number; cells: Map<Key, Cellv> }[] = [];
  for (let r = 2; r <= ws.rowCount; r++) { const cells = new Map<Key, Cellv>(); let any = false; for (const [i, k] of map) { const v = rawOf(ws.getRow(r).getCell(i)); cells.set(k, v); if (v.formula || textOf(v) !== '') any = true; } if (any) rows.push({ line: r, cells }); }
  return { rows };
}

function check(rows: { line: number; cells: Map<Key, Cellv> }[]): Checked {
  const out: Checked = { rowsRead: rows.length, unchanged: 0, changes: [], skips: [] };
  const seen = new Set<string>();
  for (const r of rows) {
    const values: Values = {}, problems: string[] = [];
    const typed = r.cells.get('name'), saved = typed && !typed.formula && textOf(typed) ? byName(textOf(typed)) : undefined;
    for (const [k, cell] of r.cells) {
      if (cell.formula) { problems.push(`${COLS.find((c) => c.key === k)!.header}: holds a formula; type the value itself`); continue; }
      const text = k === 'mandate_start' && typeof cell.v === 'number' ? parseDate(cell.v) ?? textOf(cell) : textOf(cell);
      if (saved && (k === 'name' || text.toLowerCase() === String(saved[k] ?? '').toLowerCase())) continue; // matched by name; unchanged values are not re-checked
      const p = parse(k, text); if (p.problem) problems.push(p.problem); else if (p.value !== null) values[k] = p.value; // blank keeps what is saved
    }
    const name = saved?.name ?? String(values.name ?? '');
    const msme = problems.length ? undefined : msmeProblem(saved, saved ? values : { ...values, name });
    if (msme) problems.push(msme);
    if (!name && !problems.length) problems.push('Name is missing');
    else if (name && seen.has(name.toLowerCase())) problems.push('This name appears twice in the file');
    if (problems.length) { for (const reason of problems) out.skips.push({ line: r.line, name, reason }); continue; }
    seen.add(name.toLowerCase());
    const cur = saved;
    const keys = changedKeys(cur, values);
    if (cur && !keys.length) { out.unchanged++; continue; }
    const diffs = keys.filter((k) => k !== 'name').map((k) => { const h = COLS.find((c) => c.key === k)!.header; return cur ? `${h}: ${show(k, cur[k])} → ${show(k, values[k])}` : `${h}: ${show(k, values[k])}`; }).join('; ');
    out.changes.push({ line: r.line, name: cur?.name ?? name, isNew: !cur, values, diffs });
  }
  return out;
}

opsClientsRouter.get('/ops/clients/import', manage, (req, res) => {
  res.send(render(req, 'Bulk upload: client master', html`<div class="card"><ol><li><a class="btn" href="/ops/clients/export.xlsx">Download Excel (template with current data)</a></li>
  <li>Fill in or change the rows on the <b>Clients</b> sheet (MSME details included; a client with several registered entities is edited on its page); add new clients at the bottom. Clients are matched by <b>Name</b>. A blank cell keeps the saved value.</li>
  <li>Upload it here. You see every addition, change and skipped row first; nothing is saved until you confirm, and a backup is taken before saving.</li></ol>
  ${form(req.sess!.csrf, '/ops/clients/import/preview', html`<label class="f"><span>Excel file (.xlsx, up to 5 MB) <b class="req">*</b></span><input type="file" name="file" accept=".xlsx" required></label>${button('Preview', 'primary')}`, { multipart: true })}
  <p class="muted small">Never type passwords or one-time codes into the file. <a href="/ops/clients">← Back to Client master</a></p></div>`, { classification: 'Confidential' }));
});

opsClientsRouter.post('/ops/clients/import/preview', manage, async (req, res) => {
  const f = (req as any).file as Express.Multer.File | undefined; const bad = f ? validateUpload(f) : 'Choose an Excel file.'; const page = '/ops/clients/import';
  if (bad || !f || !f.originalname.toLowerCase().endsWith('.xlsx')) return back(req, res, page, bad ?? 'Please upload an .xlsx file.', 'err');
  if (f.size > MAX_FILE) return back(req, res, page, 'The file is larger than 5 MB.', 'err');
  const wb = new ExcelJS.Workbook(); try { await wb.xlsx.load(f.buffer as any); } catch { return back(req, res, page, 'That file could not be read as an Excel workbook.', 'err'); }
  const ws = wb.getWorksheet('Clients') ?? wb.worksheets[0]; if (!ws) return back(req, res, page, 'The workbook has no sheets.', 'err');
  const ignored: string[] = []; const read = readRows(ws, ignored); if (read.problem) return back(req, res, page, read.problem, 'err');
  if (!read.rows.length) return back(req, res, page, 'There are no rows to read (data starts on row 2).', 'err');
  const c = check(read.rows);
  for (const [k, v] of PENDING) if (Date.now() - v.at > TTL_MS || v.uid === req.user!.id) PENDING.delete(k); // one open preview per person
  const token = crypto.randomBytes(18).toString('base64url'); PENDING.set(token, { uid: req.user!.id, at: Date.now(), c });
  const added = c.changes.filter((x) => x.isNew).length;
  audit(req, 'ops.client_upload_previewed', 'client', 0, { rows_read: c.rowsRead, to_add: added, to_change: c.changes.length - added, unchanged: c.unchanged, skipped: c.skips.length });
  res.send(render(req, 'Preview: client master upload', html`<div class="card"><p><b>${c.rowsRead}</b> row(s) read: <b>${added}</b> to add, <b>${c.changes.length - added}</b> to change, ${c.unchanged} already match, <b>${c.skips.length}</b> problem(s) skipped. <b>Nothing has been saved yet.</b></p>
  ${ignored.length ? html`<p class="muted small">Columns ignored: ${ignored.join(', ')}.</p>` : ''}
  ${c.skips.length ? html`<h2>Skipped</h2>${table(['Row', 'Name', 'Reason'], c.skips.slice(0, 200).map((s) => [s.line, s.name, s.reason]))}` : ''}
  ${c.changes.length ? html`<h2>Changes</h2>${table(['Row', 'Name', 'Action', 'Details (old → new)'], c.changes.map((x) => [x.line, x.name, x.isNew ? 'Add' : 'Change', x.diffs || '—']))}
  ${form(req.sess!.csrf, '/ops/clients/import/apply', html`<input type="hidden" name="token" value="${token}">${button(`Save ${c.changes.length} client(s)`, 'primary')}`, { confirm: `Save ${added} new and ${c.changes.length - added} changed client(s)? A backup is taken first.` })}` : html`<p>No changes found in this file.</p>`}
  <p><a href="/ops/clients/import">← Upload a different file</a></p></div>`, C));
});

opsClientsRouter.post('/ops/clients/import/apply', manage, (req, res) => {
  const page = '/ops/clients/import', token = S(body(req).token, 40), p = PENDING.get(token);
  if (!p || p.uid !== req.user!.id || Date.now() - p.at > TTL_MS) return back(req, res, page, 'That preview has expired. Please upload the file again.', 'err');
  PENDING.delete(token);
  let backup: string;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const dir = path.join(path.dirname(config.dbFile), 'backups'); fs.mkdirSync(dir, { recursive: true }); backup = path.join(dir, `hr-before-client-upload-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, backup); }
  catch { return back(req, res, page, 'The backup could not be made, so nothing was saved.', 'err'); }
  let added = 0, changed = 0;
  try {
    tx(() => {
      for (const x of p.c.changes) { // matched again: things may have changed since the preview
        let cur = byName(x.name);
        const isNew = !cur;
        if (!cur) cur = oneClient(Number(run("INSERT INTO clients (name, status) VALUES (?, 'New')", x.name).id))!;
        const keys = changedKeys(cur, x.values);
        save(cur.id, x.values);
        audit(req, isNew ? 'ops.client_added' : 'ops.client_updated', 'client', cur.id, { fields_changed: keys, source: 'excel_upload' });
        if (isNew) added++; else changed++;
      }
      audit(req, 'ops.clients_imported', 'client', 0, { added, changed, skipped_in_preview: p.c.skips.length, backup: path.basename(backup) });
    });
  } catch {
    return back(req, res, page, 'The save failed, so nothing was changed. Please try again.', 'err');
  }
  back(req, res, '/ops/clients', `Saved: ${added} client(s) added, ${changed} changed. A backup was taken first (${path.basename(backup)}).`);
});

/* ---------- one client (kept last: /ops/clients/:id must not swallow the routes above) ---------- */
opsClientsRouter.get('/ops/clients/:id', view, (req, res) => {
  const c = oneClient(idParam(req));
  if (!c) return notFound(req, res);
  const exited = c.status === 'Exit', active = c.status === 'Existing' || c.status === 'New';
  const entities = entitiesOf(c.id), editing = entities.find((e) => e.id === I(req.query.entity));
  const entityForm = (e: Partial<Entity>) => html`${e.id ? html`<input type="hidden" name="entity" value="${e.id}">` : ''}<div class="grid3">${input('legal_name', 'Registered name', e.legal_name ?? '', { required: true })}
    ${select('msme', 'MSME?', opts(YES_NO), yesNo(e.msme ?? null) ?? '', { blank: '—' })}${select('msme_type', 'Type of enterprise', opts(ENTERPRISE), e.enterprise_type ?? '', { blank: '—' })}
    ${input('msme_number', 'MSME number', e.udyam_no ?? '')}${select('msme_cert', 'Certificate copy available?', opts(YES_NO), yesNo(e.cert_copy ?? null) ?? '', { blank: '—' })}</div>`;
  res.send(render(req, c.name, html`<p><a href="/ops/clients">← Client master</a> · <a href="/ops/onboarding/${c.id}">Client onboarding checklist</a> · <a href="/ops/exit/${c.id}">Client exit form</a></p>
  <div class="card">${form(req.sess!.csrf, `/ops/clients/${c.id}`, html`${fields(c, c.entities)}${button('Save', 'primary')}`)}</div>
  ${entities.length ? html`<div class="card" id="entities"><h2>MSME entities <small class="muted">${entities.length}</small></h2>
    ${entities.length > 1 ? table(['Registered name', 'MSME', 'Type', 'Registration no.', 'Certificate', ''], entities.map((e) => [e.legal_name, yesNo(e.msme) ?? '—', e.enterprise_type || '—', e.udyam_no || '—', e.cert_copy || '—', html`<a href="/ops/clients/${c.id}?entity=${e.id}#entities">Edit</a>`])) : ''}
    ${editing && entities.length > 1 ? html`<h3>Edit ${editing.legal_name}</h3>${form(req.sess!.csrf, `/ops/clients/${c.id}/entity`, html`${entityForm(editing)}${button('Save entity', 'primary')} <a href="/ops/clients/${c.id}">Cancel</a>`)}` : ''}
    <details class="editbox"><summary>Add another registered entity (group clients)</summary>${form(req.sess!.csrf, `/ops/clients/${c.id}/entity`, html`${entityForm({})}${button('Add entity', 'primary')}`)}</details></div>` : ''}
  <div class="card"><p>${exited ? 'This client has exited.' : active ? 'This client is active and appears in the weekly meeting.' : 'This client is not in the weekly meeting.'}</p>
  ${form(req.sess!.csrf, `/ops/clients/${c.id}/status`, html`<input type="hidden" name="to" value="${active ? 'Exit' : 'Existing'}">${button(active ? 'Mark as exited' : 'Make active')}`,
    active ? { confirm: `Mark ${c.name} as exited? It leaves the weekly meeting and its access is listed for removal.` } : {})}</div>`, { classification: 'Confidential' }));
});

opsClientsRouter.post('/ops/clients/:id', manage, (req, res) => {
  const c = oneClient(idParam(req));
  if (!c) return notFound(req, res);
  const page = `/ops/clients/${c.id}`, { values, problem } = fromForm(req, c);
  if (problem) return back(req, res, page, problem, 'err');
  if (values.name && get('SELECT 1 FROM clients WHERE name = ? COLLATE NOCASE AND id != ?', values.name, c.id)) return back(req, res, page, 'Another client already has that name.', 'err');
  const keys = changedKeys(c, values);
  if (!keys.length) return back(req, res, page, 'Nothing changed.');
  tx(() => { save(c.id, values); audit(req, 'ops.client_updated', 'client', c.id, { fields_changed: keys }); });
  back(req, res, page, 'Saved.');
});

opsClientsRouter.post('/ops/clients/:id/entity', manage, (req, res) => {
  const c = oneClient(idParam(req));
  if (!c) return notFound(req, res);
  const b = body(req), page = `/ops/clients/${c.id}`, id = I(b.entity), name = S(b.legal_name, 160);
  if (!name) return back(req, res, page, 'Registered name is required.', 'err');
  if (id && !get('SELECT 1 FROM ops_msme WHERE id = ? AND client_id = ?', id, c.id)) return notFound(req, res);
  if (get('SELECT 1 FROM ops_msme WHERE legal_name = ? COLLATE NOCASE AND id != ?', name, id ?? 0)) return back(req, res, page, 'That registered name is already recorded.', 'err');
  const values: Record<string, string> = {};
  for (const k of ['msme', 'msme_type', 'msme_number', 'msme_cert'] as const) {
    const p = parse(k, S(b[k], 80)); if (p.problem) return back(req, res, page, p.problem, 'err');
    values[k] = k === 'msme' && p.value === 'Yes' ? 'MSME' : String(p.value ?? '');
  }
  const v = [name, values.msme, values.msme_type, values.msme_number, values.msme_cert];
  let row = id;
  if (id) run('UPDATE ops_msme SET legal_name = ?, msme = ?, enterprise_type = ?, udyam_no = ?, cert_copy = ? WHERE id = ?', ...v, id);
  else row = run('INSERT INTO ops_msme (legal_name, msme, enterprise_type, udyam_no, cert_copy, client_id) VALUES (?,?,?,?,?,?)', ...v, c.id).id;
  audit(req, 'ops.msme_saved', 'ops_msme', row, { client: c.id });
  back(req, res, page, 'Saved.');
});

opsClientsRouter.post('/ops/clients/:id/status', manage, (req, res) => {
  const c = oneClient(idParam(req));
  if (!c) return notFound(req, res);
  const to = S(body(req).to, 10), page = `/ops/clients/${c.id}`;
  if (to !== 'Exit' && to !== 'Existing') return back(req, res, page, 'Choose a status.', 'err');
  run('UPDATE clients SET status = ? WHERE id = ?', to, c.id);
  audit(req, 'ops.client_updated', 'client', c.id, { status: to });
  if (to === 'Exit') return back(req, res, `/ops/exit/${c.id}`, 'Marked as exited. Work through this form so that all access is removed.');
  back(req, res, page, 'Now active.');
});
