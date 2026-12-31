/* Excel download and upload of client access (Unmaze App, Dropbox, Basecamp) for everyone at once: managers and HR.
   Download: one row per employee per client, for the clients the client master names them for and every client they already have access to,
   pre-filled with what is recorded. Upload: preview every change and every skipped row, save only on confirm, in one transaction, after a database
   backup. Blank cells change nothing. Formula cells are refused and text written into the download cannot start a formula.
   The pages of the access matrix itself are in ops.ts; this router must be registered before it (/ops/access/:id). */
import { Router, type Request } from 'express';
import ExcelJS from 'exceljs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, tx, db } from '../db.ts';
import { config } from '../config.ts';
import { audit } from '../audit.ts';
import { needPerm, render, back, S, body } from '../http.ts';
import { html, form, table, button, fmtDate } from '../views.ts';
import { fullName, activeEmployees, defaultAccessDate } from '../lib.ts';
import { today, iso } from '../clock.ts';
import { safeCell, asDate, rawOf, textOf, parseDate, type Cellv } from '../xlsxutil.ts';
import { validateUpload } from '../uploads.ts';
import { SYSTEMS, type System, hasAccess, accessChoices, peopleFor, rowFor, columnFor, setCell } from './ops.ts';

export const accessBulkRouter = Router();
const manage = needPerm('ops.manage');
const MAX_ROWS = 5000, SPARE = 200, MAX_FILE = 5 * 1024 * 1024, TTL_MS = 30 * 60 * 1000, PAGE = '/ops/access/import';
const LEVELS = ['Level 1', 'Level 2', 'Level 3', 'Level 4', 'Level 5', 'Level 6'];
const ORDER: System[] = ['unmaze', 'dropbox', 'basecamp'];

/* ---------- the columns of the Access sheet, left to right (A to J) ---------- */
const COLUMNS = [
  ['code', 'Employee code', 15], ['name', 'Employee name (reference)', 26], ['client', 'Client / project', 38], ['role', 'Role in client master (reference)', 30],
  ['unmaze', 'Unmaze level', 14], ['unmaze_on', 'Unmaze access given on', 18], ['dropbox', 'Dropbox access', 14], ['dropbox_on', 'Dropbox access given on', 18],
  ['basecamp', 'Basecamp access', 16], ['basecamp_on', 'Basecamp access given on', 18]] as const;
type Key = (typeof COLUMNS)[number][0];
const headerOf = (k: Key) => COLUMNS.find((c) => c[0] === k)![1];
const INPUTS: Key[] = ORDER.flatMap((s) => [s, `${s}_on` as Key]);
const norm = (h: string) => h.replace(/\s+/g, ' ').trim().toLowerCase();

/* ---------- what is recorded now ---------- */
interface Cell { eid: number; name: string; system: System; value: string; given: string | null; joined: string | null; rowId: number; colId: number; clientId: number | null }
const keyOf = (eid: number, name: string, system: System) => `${eid}|${name.toLowerCase()}|${system}`;
/** Every cell of the three matrices that belongs to someone in the directory, by employee, client (or project) and system. */
function recorded(): Map<string, Cell[]> {
  const out = new Map<string, Cell[]>();
  for (const x of all<any>(`SELECT k.employee_id eid, COALESCE(c.name, r.item) AS name, r.system, v.value, v.given, r.id row_id, k.id col_id, r.client_id, e.join_date FROM ops_access_cell v
    JOIN ops_access_row r ON r.id = v.row_id JOIN ops_access_col k ON k.id = v.col_id LEFT JOIN clients c ON c.id = r.client_id LEFT JOIN employees e ON e.id = k.employee_id WHERE k.employee_id IS NOT NULL ORDER BY r.id, k.id`)) {
    const key = keyOf(x.eid, x.name, x.system);
    out.set(key, [...(out.get(key) ?? []), { eid: x.eid, name: x.name, system: x.system, value: x.value, given: x.given, joined: defaultAccessDate(x.join_date), rowId: x.row_id, colId: x.col_id, clientId: x.client_id }]);
  }
  return out;
}
/** The cell that counts when the workbook brought the same person or client in twice: one that gives access. */
const best = (cells: Cell[] | undefined): Cell | undefined => cells?.find((c) => hasAccess(c.value)) ?? cells?.[0];
/** Every name access can be recorded against: the client master, then matrix rows that are not clients. */
function knownNames(): Map<string, { name: string; exited: boolean }> {
  const out = new Map<string, { name: string; exited: boolean }>();
  for (const c of all<any>('SELECT name, status FROM clients')) out.set(String(c.name).toLowerCase(), { name: c.name, exited: c.status === 'Exit' });
  for (const r of all<any>('SELECT DISTINCT item FROM ops_access_row WHERE client_id IS NULL')) if (!out.has(String(r.item).toLowerCase())) out.set(String(r.item).toLowerCase(), { name: r.item, exited: false });
  return out;
}

/** The date the pages show for a cell: the one entered, else the joining date. */
const dated = (c: Cell | undefined): string | null => (c && hasAccess(c.value) ? c.given ?? c.joined : null);

/* ---------- download ---------- */
async function workbookFor(req: Request): Promise<Buffer> {
  const people = activeEmployees() as any[], held = recorded(), choices = accessChoices();
  // who the client master names for each client
  const roles = new Map<string, string>(), unknown = new Set<string>(), named = new Map<number, Set<string>>();
  const add = (eid: number, name: string) => named.set(eid, (named.get(eid) ?? new Set<string>()).add(name));
  for (const name of choices) {
    const p = peopleFor(name);
    for (const u of p.unknown) unknown.add(u);
    for (const x of p.people) { const r = x.roles.filter((y) => y !== 'Access recorded').join(', '); if (r) { roles.set(`${x.e.id}|${name.toLowerCase()}`, r); add(x.e.id, name); } }
  }
  for (const cells of held.values()) { const c = best(cells)!; if (hasAccess(c.value)) add(c.eid, c.name); }

  const rows: Array<{ e: any; client: string }> = people.flatMap((e) => {
    const names = [...(named.get(e.id) ?? [])].sort((a, b) => a.localeCompare(b));
    return names.length ? names.map((client) => ({ e, client })) : [{ e, client: '' }];
  });
  const clientList = [...new Set([...choices, ...rows.map((r) => r.client).filter(Boolean)])].sort((a, b) => a.localeCompare(b));
  const last = Math.max(rows.length + 1 + SPARE, 2), listEnd = Math.max(people.length + 1, 2), clientEnd = Math.max(clientList.length + 1, 2);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Access', { views: [{ state: 'frozen', xSplit: 3, ySplit: 1 }] });
  ws.columns = COLUMNS.map(([, header, width]) => ({ header, width }));
  const head = ws.getRow(1); head.alignment = { wrapText: true, vertical: 'middle' }; head.height = 32;
  head.eachCell((cell, i) => { const key = COLUMNS[i - 1][0]; cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: key === 'name' || key === 'role' ? 'FF6B7280' : key.startsWith('dropbox') ? 'FF1D6F8F' : 'FF115E4D' } }; });
  for (let i = 0; i < last - 1; i++) {
    const r = i + 2, row = rows[i], line = ws.getRow(r);
    // the name follows the employee code, also on rows added by hand
    line.getCell(2).value = { formula: `IFERROR(VLOOKUP(A${r},Lists!$A$2:$B$${listEnd},2,FALSE),"")`, result: row ? fullName(row.e) : '' };
    if (row) {
      line.getCell(1).value = safeCell(row.e.code);
      if (row.client) { line.getCell(3).value = safeCell(row.client); line.getCell(4).value = safeCell(roles.get(`${row.e.id}|${row.client.toLowerCase()}`) ?? ''); }
      for (const s of ORDER) {
        const c = row.client ? best(held.get(keyOf(row.e.id, row.client, s))) : undefined; if (!c) continue;
        const at = COLUMNS.findIndex((x) => x[0] === s) + 1;
        line.getCell(at).value = safeCell(s === 'unmaze' ? (c.value === '-' ? 'None' : c.value) : c.value === 'Y' ? 'Yes' : c.value === 'N' ? 'No' : c.value);
        const on = dated(c); if (on) line.getCell(at + 1).value = asDate(on);
      }
    }
    const list = (f: string, title: string, error: string) => ({ type: 'list' as const, allowBlank: true, formulae: [f], showErrorMessage: true, errorTitle: title, error });
    line.getCell(1).dataValidation = list(`Lists!$A$2:$A$${listEnd}`, 'Employee code', 'Choose a code from the employee directory (see the Lists sheet).');
    line.getCell(3).dataValidation = list(`Lists!$C$2:$C$${clientEnd}`, 'Client / project', 'Choose a name from the list.');
    line.getCell(5).dataValidation = list(`"${LEVELS.join(',')},None"`, 'Unmaze level', 'Level 1 to Level 6, or None to remove access.');
    for (const c of [7, 9]) line.getCell(c).dataValidation = list('"Yes,No"', 'Access', 'Yes, or No to remove access.');
    for (const c of [6, 8, 10]) { line.getCell(c).numFmt = 'dd-mmm-yyyy'; line.getCell(c).dataValidation = { type: 'date', operator: 'greaterThan', allowBlank: true, formulae: [new Date(Date.UTC(2000, 0, 1))], showErrorMessage: true, errorTitle: 'Date', error: 'Enter a real date such as 05-Jan-2026.' }; }
  }
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: COLUMNS.length } };

  // summary: live formulas over the Access sheet (the cached results are what they give today)
  const sm = wb.addWorksheet('Summary', { views: [{ state: 'frozen', ySplit: 1 }] }); sm.columns = [{ width: 15 }, { width: 28 }, { width: 18 }, { width: 18 }, { width: 18 }];
  sm.addRow(['Employee code', 'Employee name', 'Unmaze clients', 'Dropbox clients', 'Basecamp clients']).font = { bold: true };
  const span = (col: string) => `Access!$${col}$2:$${col}$${last}`;
  const count = (eid: number, s: System) => rows.filter((r) => r.e.id === eid && r.client && hasAccess(best(held.get(keyOf(eid, r.client, s)))?.value ?? '')).length;
  const totals = [0, 0, 0];
  people.forEach((e, i) => {
    const r = i + 2, n = ORDER.map((s) => count(e.id, s)); n.forEach((v, j) => { totals[j] += v; });
    sm.addRow([{ formula: `Lists!A${r}`, result: e.code }, { formula: `Lists!B${r}`, result: fullName(e) },
      { formula: `COUNTIFS(${span('A')},A${r},${span('E')},"Level*")`, result: n[0] }, { formula: `COUNTIFS(${span('A')},A${r},${span('G')},"Yes")`, result: n[1] }, { formula: `COUNTIFS(${span('A')},A${r},${span('I')},"Yes")`, result: n[2] }]);
  });
  const foot = people.length + 1;
  sm.addRow(['Total', '', ...['C', 'D', 'E'].map((c, j) => ({ formula: `SUM(${c}2:${c}${Math.max(foot, 2)})`, result: totals[j] }))]).font = { bold: true };

  const lists = wb.addWorksheet('Lists'); lists.columns = [{ header: 'Employee code', width: 15 }, { header: 'Employee name', width: 28 }, { header: 'Client / project', width: 38 }];
  lists.getRow(1).font = { bold: true };
  for (let i = 0; i < Math.max(people.length, clientList.length); i++) lists.addRow([people[i] ? safeCell(people[i].code) : null, people[i] ? safeCell(fullName(people[i])) : null, clientList[i] ? safeCell(clientList[i]) : null]);

  const ab = wb.addWorksheet('About'); ab.columns = [{ width: 24 }, { width: 100 }]; ab.getColumn(1).font = { bold: true };
  ab.addRows([['Classification', 'Confidential: which employees can reach which clients. Share only with those who manage access and delete the copy when done.'], ['Exported', iso()],
    ['What this is', 'One row per employee per client: the clients the client master names them for, and every client they already have access to. Pre-filled with what is recorded now.'],
    ['Filling in', 'Unmaze level: Level 1 to Level 6. Dropbox and Basecamp access: Yes. The "given on" columns take the date access was given (a real date or text such as 05-Jan-2026, not in the future). Left blank, it is taken as the joining date. A date alone in Dropbox or Basecamp means Yes.'],
    ['Removing access', 'Choose None (Unmaze) or No (Dropbox, Basecamp). Deleting a row or clearing a cell removes nothing.'],
    ['Blank cells', 'A blank cell keeps what is recorded.'],
    ['Adding a row', `Use one of the empty rows at the foot of the Access sheet: choose the employee code (the name fills in) and the client. There are ${SPARE} spare rows.`],
    ['Reference columns', 'Employee name and Role in client master are for reading; they are ignored on upload.'],
    ['Uploading', 'Client Operations, Access matrix, Upload Excel. You see every change and every skipped row first; nothing is saved until you confirm, and a backup is taken before saving.'],
    ...(unknown.size ? [['Not in the directory', `Named in the client master but not found in the employee directory, so not listed: ${[...unknown].sort().join(', ')}.`]] : [])].map((x) => [x[0], safeCell(x[1])]));
  ab.eachRow((r) => { r.getCell(2).alignment = { wrapText: true, vertical: 'top' }; });
  audit(req, 'ops.access_exported', 'ops_access_row', null, { rows: rows.length, people: people.length });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
accessBulkRouter.get('/ops/access.xlsx', manage, async (req, res) => {
  const buf = await workbookFor(req);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="client-access-${today()}.xlsx"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).send(buf);
});

/* ---------- reading the file (values only, nothing is evaluated) ---------- */
interface Line { line: number; cells: Partial<Record<Key, Cellv>> }
async function readFile(buf: Buffer): Promise<{ lines: Line[]; problem?: string }> {
  const wb = new ExcelJS.Workbook(); try { await wb.xlsx.load(buf as any); } catch { return { lines: [], problem: 'That file could not be read as an Excel workbook.' }; }
  const ws = wb.getWorksheet('Access') ?? wb.worksheets.find((w) => w.state === 'visible'); if (!ws) return { lines: [], problem: 'The workbook has no sheets.' };
  if (ws.rowCount > MAX_ROWS + 1) return { lines: [], problem: `The sheet has more than ${MAX_ROWS} rows. Split the file.` };
  const at = new Map<Key, number>();
  ws.getRow(1).eachCell((c, i) => { const hit = COLUMNS.find((x) => norm(x[1]) === norm(textOf(rawOf(c)))); if (hit) at.set(hit[0], i); });
  if (!at.has('code') || !at.has('client') || !INPUTS.some((k) => at.has(k))) return { lines: [], problem: 'The header row does not match. Use the file downloaded from this page and keep its headings.' };
  const lines: Line[] = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const cells: Line['cells'] = {}; for (const [key, i] of at) if (key !== 'name' && key !== 'role') cells[key] = rawOf(ws.getRow(r).getCell(i));
    if (Object.values(cells).some((c) => c!.formula || textOf(c!) !== '')) lines.push({ line: r, cells });
  }
  return { lines };
}

/* ---------- checking ---------- */
interface Change { eid: number; code: string; who: string; client: string; system: System; value: string; typed: string; from: string; to: string; fromDate: string | null; toDate: string | null }
interface Skip { line: number; who: string; reason: string }
interface Checked { changes: Change[]; skips: Skip[]; unchanged: number; rows: number }
const show = (v: string) => (v === 'Y' ? 'Yes' : v === 'N' || v === '-' ? 'None' : v || '—');
function check(lines: Line[]): Checked {
  const out: Checked = { changes: [], skips: [], unchanged: 0, rows: 0 };
  const held = recorded(), names = knownNames(), seen = new Map<string, number>();
  for (const l of lines) {
    const text = (k: Key) => (l.cells[k] ? textOf(l.cells[k]!) : '');
    const code = text('code'), client = text('client');
    const filled = INPUTS.some((k) => l.cells[k]?.formula || text(k) !== '');
    if (!filled) continue; // listed with nothing entered
    out.rows++;
    const who = [code, client].filter(Boolean).join(' · ') || '—';
    const skip = (reason: string) => { out.skips.push({ line: l.line, who, reason }); };
    const formula = (['code', 'client', ...INPUTS] as Key[]).find((k) => l.cells[k]?.formula);
    if (formula) { skip(`${headerOf(formula)} contains a formula; type the value instead`); continue; }
    if (!code) { skip('The employee code is missing'); continue; }
    if (!client) { skip('Choose the client or project'); continue; }
    const e = get<any>('SELECT * FROM employees WHERE lower(code) = ?', code.toLowerCase());
    if (!e) { skip('Unknown employee code'); continue; }
    if (e.status === 'left') { skip(`${fullName(e)} has left`); continue; }
    const known = names.get(client.toLowerCase());
    if (!known) { skip(`"${client.slice(0, 60)}" is not in the client master or the access matrix`); continue; }
    const pair = `${e.id}|${known.name.toLowerCase()}`;
    if (seen.has(pair)) { skip(`Same employee and client as row ${seen.get(pair)}`); continue; }
    seen.set(pair, l.line);
    for (const system of ORDER) {
      const onKey = `${system}_on` as Key, entry = text(system), dateText = text(onKey);
      if (!entry && !dateText) continue;
      const cells = held.get(keyOf(e.id, known.name, system)) ?? [], cur = best(cells), has = !!cur && hasAccess(cur.value);
      let date = '';
      if (dateText) {
        const v = l.cells[onKey]!.v; const d = parseDate(v instanceof Date || typeof v === 'number' ? v : dateText);
        if (!d) { skip(`${headerOf(onKey)}: "${dateText.slice(0, 30)}" is not a valid date (use a date or dd-mmm-yyyy)`); continue; }
        if (d > today() && d !== dated(cur)) { skip(`${headerOf(onKey)}: ${fmtDate(d)} is in the future`); continue; } // one already recorded stays re-uploadable
        date = d;
      }
      let value = '';
      if (entry) {
        const level = /^(?:level\s*)?([1-6])$/i.exec(entry);
        if (cur && entry.toLowerCase() === cur.value.toLowerCase()) value = cur.value;
        else if (system === 'unmaze') value = level ? `Level ${level[1]}` : /^(none|no|-)$/i.test(entry) ? '-' : '';
        else value = /^(y|yes)$/i.test(entry) ? 'Y' : /^(n|no|none|-)$/i.test(entry) ? 'N' : '';
        if (!value) { skip(`${headerOf(system)}: "${entry.slice(0, 30)}" is not ${system === 'unmaze' ? 'Level 1 to Level 6 or None' : 'Yes or No'}`); continue; }
      } else if (system !== 'unmaze') value = 'Y'; // a date alone means the access was given
      else if (has) value = cur!.value;
      else { skip(`Choose the Unmaze level for the date given`); continue; }
      const gives = hasAccess(value);
      if (date && !gives && date !== dated(cur)) { skip(`${headerOf(onKey)}: a date goes with access; clear it, or give ${system === 'unmaze' ? 'a level' : 'Yes'}`); continue; }
      if (gives && !has && known.exited) { skip(`${known.name} has exited: access can only be removed`); continue; }
      const toDate = gives ? date || dated(cur) || defaultAccessDate(e.join_date) : null;
      // "none" for someone without access changes nothing; otherwise the level and the date must both match
      if (gives ? has && cur!.value === value && dated(cur) === toDate : !has) { out.unchanged++; continue; }
      out.changes.push({ eid: e.id, code: e.code, who: fullName(e), client: known.name, system, value, typed: date, from: cur?.value ?? '', to: value, fromDate: dated(cur), toDate });
    }
  }
  return out;
}

/** Saves one change, to every matrix cell that stands for this person and client. Returns true when something was written. */
function apply(req: Request, ch: Change, held: Map<string, Cell[]>): boolean {
  const e = get<any>("SELECT * FROM employees WHERE id = ? AND status != 'left'", ch.eid); if (!e) return false;
  const cells = held.get(keyOf(ch.eid, ch.client, ch.system)) ?? [];
  const write = (rowId: number, colId: number, clientId: number | null, given: string | null) =>
    setCell(req, ch.system, { id: rowId, clientId }, { id: colId, employeeId: ch.eid }, ch.value, ch.typed || given || '', 'excel_upload');
  if (!hasAccess(ch.value)) return cells.filter((c) => hasAccess(c.value)).map((c) => write(c.rowId, c.colId, c.clientId, null)).some(Boolean);
  if (cells.length) return cells.map((c) => write(c.rowId, c.colId, c.clientId, c.given)).some(Boolean);
  const row = rowFor(ch.system, ch.client), col = columnFor(ch.system, e, fullName(e));
  return write(row.id, col, row.clientId, get<{ given: string | null }>('SELECT given FROM ops_access_cell WHERE row_id = ? AND col_id = ?', row.id, col)?.given ?? null);
}

/* ---------- pages ---------- */
interface Pending { uid: number; at: number; changes: Change[]; skipped: number }
const PENDING = new Map<string, Pending>();
const sweep = () => { for (const [k, v] of PENDING) if (Date.now() - v.at > TTL_MS) PENDING.delete(k); };
const C = { classification: 'Confidential', wide: true } as const;

accessBulkRouter.get(PAGE, manage, (req, res) => {
  res.send(render(req, 'Upload client access from Excel', html`<div class="card"><ol><li><a class="btn" href="/ops/access.xlsx">Download template / current data (Excel)</a>: every employee against their clients, pre-filled with what is recorded.</li>
  <li>On the <b>Access</b> sheet fill in the Unmaze level, Yes for Dropbox and Basecamp, and the dates access was given (left blank, the joining date is used). A blank cell keeps what is recorded; <b>None</b> or <b>No</b> removes access. Keep the heading row.</li>
  <li>Upload it here. You see every change and every skipped row first; nothing is saved until you confirm, and a backup is taken before saving.</li></ol>
  ${form(req.sess!.csrf, `${PAGE}/preview`, html`<label class="f"><span>Excel file (.xlsx, up to 5 MB) <b class="req">*</b></span><input type="file" name="file" accept=".xlsx" required></label>${button('Preview', 'primary')}`, { multipart: true })}
  <p class="muted small"><a href="/ops/access">← Back to the access matrix</a></p></div>`, C));
});

accessBulkRouter.post(`${PAGE}/preview`, manage, async (req, res) => {
  const f = (req as any).file as Express.Multer.File | undefined; const bad = f ? validateUpload(f) : 'Choose an Excel file.';
  if (bad || !f || !f.originalname.toLowerCase().endsWith('.xlsx')) return back(req, res, PAGE, bad ?? 'Please upload an .xlsx file.', 'err');
  if (f.size > MAX_FILE) return back(req, res, PAGE, 'The file is larger than 5 MB.', 'err');
  const m = await readFile(f.buffer); if (m.problem) return back(req, res, PAGE, m.problem, 'err');
  const c = check(m.lines);
  sweep(); const mine = [...PENDING].filter(([, v]) => v.uid === req.user!.id); if (mine.length >= 5) PENDING.delete(mine[0][0]);
  const token = crypto.randomBytes(18).toString('base64url'); PENDING.set(token, { uid: req.user!.id, at: Date.now(), changes: c.changes, skipped: c.skips.length });
  const people = new Set(c.changes.map((x) => x.eid)).size;
  audit(req, 'ops.access_bulk_previewed', 'ops_access_row', null, { rows_read: c.rows, changes: c.changes.length, people, skipped: c.skips.length, unchanged: c.unchanged });
  const SHOW = 300;
  res.send(render(req, 'Preview: client access upload', html`<div class="card"><p><b>${c.changes.length}</b> access change(s) for <b>${people}</b> people · ${c.unchanged} already match · <b>${c.skips.length}</b> skipped. <b>Nothing has been saved yet.</b></p>
  ${c.skips.length ? html`<h2>Skipped (${c.skips.length})</h2>${table(['Row', 'Employee and client', 'Reason'], c.skips.slice(0, SHOW).map((s) => [s.line, s.who, s.reason]))}${c.skips.length > SHOW ? html`<p class="muted small">…and ${c.skips.length - SHOW} more.</p>` : ''}<h2>Changes</h2>` : ''}
  ${table(['Employee', 'Client / project', 'System', 'Access (now → new)', 'Given on (now → new)'], c.changes.slice(0, SHOW).map((x) => [`${x.who} (${x.code})`, x.client, SYSTEMS[x.system],
    x.from === x.to ? show(x.to) : `${show(x.from)} → ${show(x.to)}`, x.fromDate === x.toDate ? (x.toDate ? fmtDate(x.toDate) : '—') : `${x.fromDate ? fmtDate(x.fromDate) : '—'} → ${x.toDate ? fmtDate(x.toDate) : '—'}`]), { empty: 'No changes found in this file.' })}
  ${c.changes.length > SHOW ? html`<p class="muted small">Showing the first ${SHOW} of ${c.changes.length} changes; all are saved when you confirm.</p>` : ''}
  ${c.changes.length ? form(req.sess!.csrf, `${PAGE}/apply`, html`<input type="hidden" name="token" value="${token}">${button(`Save ${c.changes.length} change(s)`, 'primary')}`, { confirm: `Save ${c.changes.length} access change(s) for ${people} people? A backup is taken first.` }) : ''}
  <p><a href="${PAGE}">← Upload a different file</a></p></div>`, C));
});

accessBulkRouter.post(`${PAGE}/apply`, manage, (req, res) => {
  const u = req.user!, token = S(body(req).token, 40), p = PENDING.get(token);
  if (!p || p.uid !== u.id || Date.now() - p.at > TTL_MS) { if (p && p.uid === u.id) PENDING.delete(token); return back(req, res, PAGE, 'That preview has expired. Please upload the file again.', 'err'); } // someone else's attempt never discards your preview
  PENDING.delete(token);
  let backup: string;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const dir = path.join(path.dirname(config.dbFile), 'backups'); fs.mkdirSync(dir, { recursive: true }); backup = path.join(dir, `hr-before-access-upload-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, backup); }
  catch { return back(req, res, PAGE, 'The backup could not be made, so nothing was saved.', 'err'); }
  let saved = 0; const people = new Set<number>();
  try {
    tx(() => {
      for (const ch of p.changes) if (apply(req, ch, recorded())) { saved++; people.add(ch.eid); } // read afresh: things may have changed since the preview
      audit(req, 'ops.access_bulk_imported', 'ops_access_row', null, { changes: saved, people: people.size, skipped_in_preview: p.skipped, backup: path.basename(backup) });
    });
  } catch {
    audit(req, 'ops.access_bulk_failed', 'ops_access_row', null, { changes_attempted: p.changes.length, backup: path.basename(backup) });
    return back(req, res, PAGE, 'The save failed, so nothing was changed. Please try again or contact an administrator.', 'err');
  }
  back(req, res, '/ops/access', `Saved ${saved} access change(s) for ${people.size} people. A backup was taken first (${path.basename(backup)}).`);
});
