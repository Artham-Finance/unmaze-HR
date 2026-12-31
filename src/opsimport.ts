// Client Operations (OPS): imports the "Client Operations - Database" workbook. Nothing about real clients or people is written
// in this source file: names come from the workbook, and nicknames are resolved by data/ops-aliases.json (not in git).
import type { Workbook, Worksheet, Cell } from 'exceljs';
import { all, get, run, tx } from './db.ts';
import { matchClientForEntity } from './msme.ts';

export interface Aliases { clients?: Record<string, string>; people?: Record<string, string> }
export const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function cellText(c: Cell): string {
  let v: any = c.value;
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('result' in v || 'formula' in v || 'sharedFormula' in v) v = v.result ?? '';
    else if ('richText' in v) v = v.richText.map((t: any) => t.text).join('');
    else if ('text' in v) v = typeof v.text === 'object' ? v.text.richText.map((t: any) => t.text).join('') : v.text;
  }
  return String(v ?? '').trim().slice(0, 500);
}

/** A person named in the workbook → employee id, only when exactly one employee fits. */
export function matchPerson(name: string, aliases: Record<string, string> = {}): number | null {
  const alias = Object.entries(aliases).find(([k]) => norm(k) === norm(name))?.[1];
  const want = norm(alias ?? name);
  if (!want) return null;
  const emps = all<{ id: number; first_name: string; last_name: string }>('SELECT id, first_name, last_name FROM employees WHERE anonymised = 0');
  const full = emps.filter((e) => norm(e.first_name + e.last_name) === want);
  if (full.length === 1) return full[0].id;
  const first = emps.filter((e) => norm(e.first_name) === want);
  return first.length === 1 ? first[0].id : null;
}
export function matchClient(name: string, aliases: Record<string, string> = {}): number | null {
  const alias = Object.entries(aliases).find(([k]) => norm(k) === norm(name))?.[1];
  const want = norm(alias ?? name);
  return all<{ id: number; name: string }>('SELECT id, name FROM clients').find((c) => norm(c.name) === want)?.id ?? null;
}

/** Keeps the access level shown under Clients & staffing the same as the Unmaze App matrix. */
export function syncStaffLevel(clientId: number | null, employeeId: number | null, value: string) {
  if (!clientId || !employeeId) return;
  const m = /^level\s*([1-6])$/i.exec(value.trim()), level = m ? Number(m[1]) : null;
  const ex = get<{ id: number }>('SELECT id FROM client_staff WHERE client_id = ? AND employee_id = ?', clientId, employeeId);
  if (ex) run('UPDATE client_staff SET access_level = ?, access_granted = ? WHERE id = ?', level, level === null ? 0 : 1, ex.id);
  else if (level !== null) run('INSERT INTO client_staff (client_id, employee_id, assigned, access_level, access_granted) VALUES (?,?,0,?,1)', clientId, employeeId, level);
}

/** The other direction: a level chosen on Clients & staffing is shown in the Unmaze App matrix, when the client has a row there. */
export function syncMatrixLevel(clientId: number, employeeId: number, person: string, level: number | null) {
  const row = get<{ id: number }>("SELECT id FROM ops_access_row WHERE system = 'unmaze' AND client_id = ?", clientId);
  if (!row) return;
  let col = get<{ id: number }>("SELECT id FROM ops_access_col WHERE system = 'unmaze' AND employee_id = ?", employeeId)?.id;
  if (!col) {
    if (level === null || get("SELECT 1 FROM ops_access_col WHERE system = 'unmaze' AND person = ?", person)) return;
    col = run("INSERT INTO ops_access_col (system, person, employee_id, sort) VALUES ('unmaze', ?, ?, (SELECT COALESCE(MAX(sort),0)+1 FROM ops_access_col WHERE system = 'unmaze'))", person, employeeId).id;
  }
  run('INSERT INTO ops_access_cell (row_id, col_id, value) VALUES (?,?,?) ON CONFLICT(row_id, col_id) DO UPDATE SET value = excluded.value, given = CASE WHEN excluded.value = \'-\' THEN NULL ELSE given END', row.id, col, level === null ? '-' : `Level ${level}`);
}

const sheet = (wb: Workbook, re: RegExp): Worksheet => {
  const ws = wb.worksheets.find((w) => re.test(w.name));
  if (!ws) throw new Error(`The workbook has no sheet matching "${re.source}".`);
  return ws;
};
const headerRow = (ws: Worksheet, col: number, re: RegExp): number => {
  for (let r = 1; r <= Math.min(ws.rowCount, 10); r++) if (re.test(cellText(ws.getCell(r, col)))) return r;
  throw new Error(`Sheet "${ws.name}": heading row not found.`);
};
const addField = (kind: string, grp: string, label: string, sort: number): string => {
  const key = norm(`${grp} ${label}`);
  run('INSERT INTO ops_fields (kind, key, grp, label, sort) VALUES (?,?,?,?,?) ON CONFLICT(kind, key) DO UPDATE SET grp = excluded.grp, label = excluded.label, sort = excluded.sort', kind, key, grp, label, sort);
  return key;
};

export interface OpsImportResult { weeklyMetrics: number; clients: number; clientsAdded: number; urlsDiffer: string[]; urlsShared: string[]; msme: number; mfaPeople: number; accessRows: number; accessPeople: number; unmatchedPeople: string[]; unlinkedRows: string[] }

/** Loads every sheet. Re-running replaces what an earlier run stored with what the workbook says now. */
export function importOps(wb: Workbook, aliases: Aliases = {}): OpsImportResult {
  return tx(() => {
    const unmatched = new Set<string>(), unlinked = new Set<string>(), urlsDiffer: string[] = [], urlsShared = new Set<string>();
    const person = (n: string) => { const id = matchPerson(n, aliases.people); if (!id) unmatched.add(n); return id; };

    // 1. Weekly meeting matrix: the row headings are the weekly tracker's metrics
    const wk = sheet(wb, /weekly meeting/i);
    const fix = (s: string) => s.replace(/\bBesic\b/g, 'Basic').replace(/Compliants/g, 'Complaints');
    let metrics = 0, parent = '';
    for (let r = headerRow(wk, 1, /^type$/i) + 1; r <= wk.rowCount; r++) {
      const grp = fix(cellText(wk.getCell(r, 1))); let label = fix(cellText(wk.getCell(r, 2)));
      if (!label) continue;
      if (/^Q[1-4]$/i.test(label) && parent) label = `${parent}: ${label}`; else parent = label;
      addField('weekly', grp || label, label, ++metrics);
    }

    // 2. Client master: team, status, exit date and the checklist columns
    const cm = sheet(wb, /client master/i);
    const h = headerRow(cm, 2, /^client$/i);
    const checkCols: Array<{ col: number; key: string }> = [];
    for (let c = 6; c <= cm.columnCount; c++) {
      const grp = cellText(cm.getCell(h, c)); if (!grp) continue;
      checkCols.push({ col: c, key: addField('check', grp, cellText(cm.getCell(h + 1, c)) || grp, c) });
    }
    let clients = 0, added = 0; const notes: string[] = [];
    for (let r = h + 2; r <= cm.rowCount; r++) {
      const name = cellText(cm.getCell(r, 2)); const note = cellText(cm.getCell(r, cm.columnCount));
      if (note && !checkCols.some((x) => x.col === cm.columnCount)) notes.push(note);
      if (!name) continue;
      const team = cellText(cm.getCell(r, 3)) || null, raw = cellText(cm.getCell(r, 4));
      const status = /exit(?!i)/i.test(raw) ? 'Exit' : /new/i.test(raw) ? 'New' : 'Existing';
      const doe = cellText(cm.getCell(r, 5));
      let id = matchClient(name, aliases.clients);
      if (id) run('UPDATE clients SET team = COALESCE(?, team), status = ? WHERE id = ?', team, status, id);
      else { id = run('INSERT INTO clients (name, status, team) VALUES (?,?,?)', name, status, team).id; added++; }
      const checks = Object.fromEntries(checkCols.map((x) => [x.key, cellText(cm.getCell(r, x.col))]).filter(([, v]) => v));
      run('INSERT INTO ops_client (client_id, doe, checks) VALUES (?,?,?) ON CONFLICT(client_id) DO UPDATE SET doe = excluded.doe, checks = excluded.checks', id, /^\d{4}-\d\d-\d\d$/.test(doe) ? doe : null, JSON.stringify(checks));
      clients++;
    }
    if (notes.length) run("INSERT INTO ops_notes (key, body) VALUES ('exit', ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body", notes.join('\n'));

    // 3. MSME customer data
    const ms = sheet(wb, /msme/i);
    let msme = 0;
    for (let r = headerRow(ms, 2, /customer/i) + 1; r <= ms.rowCount; r++) {
      const name = cellText(ms.getCell(r, 2)); if (!name) continue;
      run(`INSERT INTO ops_msme (legal_name, msme, enterprise_type, udyam_no, cert_copy) VALUES (?,?,?,?,?)
        ON CONFLICT(legal_name) DO UPDATE SET msme = excluded.msme, enterprise_type = excluded.enterprise_type, udyam_no = excluded.udyam_no, cert_copy = excluded.cert_copy`,
      name, cellText(ms.getCell(r, 3)), cellText(ms.getCell(r, 4)), cellText(ms.getCell(r, 5)), cellText(ms.getCell(r, 6)));
      msme++;
    }
    // link each entry to its client where the name makes it certain; a link someone already chose is kept
    const known = all<{ id: number; name: string }>('SELECT id, name FROM clients');
    for (const e of all<{ id: number; legal_name: string }>('SELECT id, legal_name FROM ops_msme WHERE client_id IS NULL')) { const id = matchClientForEntity(e.legal_name, known); if (id) run('UPDATE ops_msme SET client_id = ? WHERE id = ?', id, e.id); }

    // 4. MFA status per person and system
    const mf = sheet(wb, /^mfa/i);
    const mh = headerRow(mf, 2, /^name$/i);
    const systems: Array<{ col: number; key: string }> = [];
    for (let c = 3; c <= mf.columnCount; c++) { const s = cellText(mf.getCell(mh, c)); if (s) systems.push({ col: c, key: addField('mfa', 'MFA', s, c) }); }
    let mfaPeople = 0;
    for (let r = mh + 1; r <= mf.rowCount; r++) {
      const name = cellText(mf.getCell(r, 2)); if (!name) continue;
      run('INSERT INTO ops_mfa_person (person, employee_id, sort) VALUES (?,?,?) ON CONFLICT(person) DO UPDATE SET employee_id = COALESCE(excluded.employee_id, employee_id), sort = excluded.sort', name, person(name), r);
      const pid = get<{ id: number }>('SELECT id FROM ops_mfa_person WHERE person = ?', name)!.id;
      for (const s of systems) {
        run('DELETE FROM ops_mfa WHERE person_id = ? AND system = ?', pid, s.key);
        const v = cellText(mf.getCell(r, s.col)); if (v) run('INSERT INTO ops_mfa (person_id, system, status) VALUES (?,?,?)', pid, s.key, v);
      }
      mfaPeople++;
    }

    // 5. Access matrices
    let rows = 0; const people = new Set<number>();
    for (const [system, re] of [['unmaze', /access.*unmaz/i], ['basecamp', /access.*basec/i], ['dropbox', /access.*dropb/i]] as const) {
      const ws = sheet(wb, re);
      const ah = headerRow(ws, 2, /^client$/i);
      let urlCol = 0, teamCol = 0; const cols: Array<{ col: number; id: number; emp: number | null }> = [];
      for (let c = 3; c <= ws.columnCount; c++) {
        const t = cellText(ws.getCell(ah, c)); if (!t) continue;
        if (/^url$/i.test(t)) { urlCol = c; continue; }
        if (/^team$/i.test(t)) { teamCol = c; continue; }
        const emp = person(t);
        run('INSERT INTO ops_access_col (system, person, employee_id, sort) VALUES (?,?,?,?) ON CONFLICT(system, person) DO UPDATE SET employee_id = COALESCE(excluded.employee_id, employee_id), sort = excluded.sort', system, t, emp, c);
        const id = get<{ id: number }>('SELECT id FROM ops_access_col WHERE system = ? AND person = ?', system, t)!.id;
        cols.push({ col: c, id, emp: get<{ employee_id: number | null }>('SELECT employee_id FROM ops_access_col WHERE id = ?', id)!.employee_id }); people.add(id);
      }
      for (let r = ah + 1; r <= ws.rowCount; r++) {
        const item = cellText(ws.getCell(r, 2)); if (!item) continue;
        const client = matchClient(item, aliases.clients); if (!client) unlinked.add(item);
        const team = teamCol ? cellText(ws.getCell(r, teamCol)) : '';
        run('INSERT INTO ops_access_row (system, item, team, client_id, sort) VALUES (?,?,?,?,?) ON CONFLICT(system, item) DO UPDATE SET team = excluded.team, client_id = excluded.client_id, sort = excluded.sort', system, item, team || null, client, r);
        const rowId = get<{ id: number }>('SELECT id FROM ops_access_row WHERE system = ? AND item = ?', system, item)!.id;
        run('DELETE FROM ops_access_cell WHERE row_id = ?', rowId);
        for (const c of cols) {
          const v = cellText(ws.getCell(r, c.col)); if (!v) continue;
          run('INSERT INTO ops_access_cell (row_id, col_id, value) VALUES (?,?,?)', rowId, c.id, v);
          if (system === 'unmaze') syncStaffLevel(client, c.emp, v);
        }
        const url = urlCol ? cellText(ws.getCell(r, urlCol)) : '';
        if (client && /^https?:\/\//i.test(url)) {
          const cur = get<{ url: string | null; name: string }>('SELECT url, name FROM clients WHERE id = ?', client)!;
          const other = get<{ name: string }>('SELECT name FROM clients WHERE url = ? AND id != ?', url, client)?.name; // one site cannot belong to two clients
          if (other) urlsShared.add(`${cur.name} has the same site address as ${other}`);
          if (!cur.url) { if (!other) run('UPDATE clients SET url = ? WHERE id = ?', url, client); }
          else if (cur.url !== url) urlsDiffer.push(cur.name);
        }
        rows++;
      }
    }
    return { weeklyMetrics: metrics, clients, clientsAdded: added, urlsDiffer, urlsShared: [...urlsShared], msme, mfaPeople, accessRows: rows, accessPeople: people.size, unmatchedPeople: [...unmatched], unlinkedRows: [...unlinked] };
  });
}
