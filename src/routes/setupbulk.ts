/* Bulk Excel download and upload of the joining set-up sheets (Email, Unmaze app, Basecamp, Dropbox, System), HR only.
   Download: one row per current employee, pre-filled with what is saved; upload: match by employee code, preview every change and every skipped cell,
   save only when HR confirms, in one transaction, after a database backup. Blank cells leave values as they are. BGV is shown as a status for reference and never changed.
   The preview is held on the server (not in the page); nothing is evaluated from the file (formula cells are refused) and text written back into the download cannot start a formula. */
import { Router } from 'express';
import ExcelJS from 'exceljs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx, db } from '../db.ts';
import { config } from '../config.ts';
import { audit } from '../audit.ts';
import { needPerm, render, back, S, body } from '../http.ts';
import { html, form, table, button, fmtDate } from '../views.ts';
import { fullName, defaultAccessDate } from '../lib.ts';
import { today, iso } from '../clock.ts';
import { safeCell, asDate, rawOf, textOf, parseDate, type Cellv } from '../xlsxutil.ts';
import { validateUpload } from '../uploads.ts';
import { bgvRef } from './bgv.ts';
import { SETUP, STATUS_LABEL, SHEET_TO_TASK, sheetState, savedState, linkedCase, itemTask, matchTask, looksSecret, dateLabelOf, defaultOf, directoryEmails, fromOps, opsAccess, accessText, type SheetStatus } from './setupsheets.ts';

export const setupBulkRouter = Router();
const MAX_ROWS = 1000, MAX_FILE = 5 * 1024 * 1024, TTL_MS = 30 * 60 * 1000;
const ITEMS = SETUP.filter((d) => d.key !== 'bgv');
type Item = (typeof ITEMS)[number]; type Field = Item['fields'][number];
interface Col { item: Item; kind: 'status' | 'date' | 'field'; field?: Field; header: string }
const fieldCol = (d: Item, f: Field): Col => ({ item: d, kind: 'field', field: f, header: `${d.label} – ${f.label}` });
// column order follows the sheet page: Status, the request date, the date the access was given (or set up), then the details
const COLS: Col[] = ITEMS.flatMap((d) => [{ item: d, kind: 'status' as const, header: `${d.label} – Status` }, ...d.fields.filter((f) => f.key === 'request_date').map((f) => fieldCol(d, f)),
  { item: d, kind: 'date' as const, header: `${d.label} – ${dateLabelOf(d)}` }, ...d.fields.filter((f) => f.key !== 'request_date').map((f) => fieldCol(d, f))]);
const norm = (h: string) => h.replace(/[–—-]+/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
const COL_BY_HEADER = new Map(COLS.map((c) => [norm(c.header), c]));
/** Client access comes from Client Operations: a column in the download to read, never taken back by an upload. */
const accessHeader = (d: Item) => `${d.label} – Client access (from Client Operations, reference only)`;
const REF_HEADERS = ['employee code', 'name (reference)', 'joining date (reference)', 'bgv status (reference only)', ...ITEMS.filter((d) => fromOps(d.key)).map((d) => norm(accessHeader(d)))];
const HEAD_FILL = ['FF115E4D', 'FF1D6F8F'];
const ST_LIST = '"Not recorded,Pending,Done,Not applicable"';
const STATUS_ORDER: SheetStatus[] = ['done', 'pending', 'not_applicable', 'not_recorded'];

/* ---------- download ---------- */
async function workbookFor(req: any, only?: string): Promise<Buffer> {
  const people = all<any>("SELECT * FROM employees WHERE status != 'left' AND is_active = 1 ORDER BY first_name, last_name");
  const items = ITEMS.filter((d) => !only || d.key === only); const cols = COLS.filter((c) => items.includes(c.item));
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Set-up', { views: [{ state: 'frozen', xSplit: 2, ySplit: 1 }] });
  const lead = ['Employee code', 'Name (reference)', 'Joining date (reference)', 'BGV status (reference only)'];
  const refs = items.filter((d) => fromOps(d.key));
  ws.columns = [...lead.map((h, i) => ({ header: h, width: [14, 26, 16, 20][i] })), ...cols.map((c) => ({ header: c.header, width: c.kind === 'status' ? 16 : c.kind === 'date' || c.field!.kind === 'date' ? 18 : c.field!.kind === 'area' ? 34 : c.field!.kind === 'select' ? 18 : 28 })), ...refs.map((d) => ({ header: accessHeader(d), width: 60 }))];
  const head = ws.getRow(1); head.alignment = { wrapText: true, vertical: 'middle' }; head.height = 36;
  head.eachCell((cell, i) => { const idx = i <= lead.length || i > lead.length + cols.length ? -1 : items.indexOf(cols[i - lead.length - 1].item); cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: idx < 0 ? 'FF6B7280' : HEAD_FILL[idx % 2] } }; });
  const tally = new Map<string, Record<SheetStatus, number>>(items.map((d) => [d.key, { done: 0, pending: 0, not_applicable: 0, not_recorded: 0 }]));
  for (const e of people) {
    const states = new Map(items.map((d) => [d.key, sheetState(e.id, d.key)])); for (const d of items) tally.get(d.key)![states.get(d.key)!.status]++;
    ws.addRow([safeCell(e.code), safeCell(fullName(e)), e.join_date ? asDate(e.join_date) : null, bgvRef(e.id),
      ...cols.map((c) => { const s = states.get(c.item.key)!;
        if (c.kind === 'status') return STATUS_LABEL[s.status]; if (c.kind === 'date') return s.status === 'done' && s.done_on ? asDate(s.done_on) : null;
        const v = s.data[c.field!.key] || defaultOf(c.field!, e); return c.field!.kind === 'date' ? (v ? asDate(v) : null) : safeCell(v); }),
      ...refs.map((d) => safeCell(opsAccess(e.id, d.key).map(accessText).join('; ')))]);
  }
  const last = Math.max(people.length + 1, 2); ws.getColumn(3).numFmt = 'dd-mmm-yyyy';
  // the drop-down list: email addresses from the employee directory
  const emails = directoryEmails(); const lists = wb.addWorksheet('Lists'); lists.columns = [{ header: 'Email addresses (employee directory)', width: 36 }];
  lists.getRow(1).font = { bold: true }; for (const m of emails) lists.addRow([safeCell(m)]);
  const listRef = (col: string, n: number) => `Lists!$${col}$2:$${col}$${Math.max(n + 1, 2)}`;
  const isDateCol = (c: Col) => c.kind === 'date' || c.field?.kind === 'date';
  cols.forEach((c, i) => { const ci = lead.length + 1 + i; if (isDateCol(c)) ws.getColumn(ci).numFmt = 'dd-mmm-yyyy';
    for (let r = 2; r <= people.length + 1; r++) { const cell = ws.getCell(r, ci);
      if (c.kind === 'status') cell.dataValidation = { type: 'list', allowBlank: true, formulae: [ST_LIST], showErrorMessage: true, errorTitle: 'Status', error: 'Choose Not recorded, Pending, Done or Not applicable.' };
      else if (isDateCol(c)) cell.dataValidation = { type: 'date', operator: 'greaterThan', allowBlank: true, formulae: [new Date(Date.UTC(2000, 0, 1))], showErrorMessage: true, errorTitle: 'Date', error: 'Enter a real date such as 05-Jan-2026.' };
      else if (c.field!.kind === 'email') cell.dataValidation = { type: 'list', allowBlank: true, formulae: [listRef('A', emails.length)], showErrorMessage: true, errorTitle: c.field!.label, error: 'Choose an address from the employee directory.' };
      else if (c.field!.kind === 'select') cell.dataValidation = { type: 'list', allowBlank: true, formulae: [`"${c.field!.options!.join(',')}"`], showErrorMessage: true, errorTitle: c.field!.label, error: `Choose one of: ${c.field!.options!.join(', ')}.` }; } });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: lead.length + cols.length + refs.length } };
  // summary: live formulas over the Set-up sheet (the cached results are what the formulas give today)
  const sm = wb.addWorksheet('Summary'); sm.columns = [{ width: 24 }, { width: 12 }, { width: 12 }, { width: 16 }, { width: 14 }, { width: 10 }];
  sm.addRow(['Item', 'Done', 'Pending', 'Not applicable', 'Not recorded', 'Total']).font = { bold: true };
  const rng = (n: number) => { const L = ws.getColumn(n).letter; return `'Set-up'!$${L}$2:$${L}$${last}`; };
  items.forEach((d) => { const ci = lead.length + 1 + cols.findIndex((c) => c.item === d && c.kind === 'status'); const r = sm.rowCount + 1; const t = tally.get(d.key)!;
    sm.addRow([d.label, ...STATUS_ORDER.map((k) => ({ formula: `COUNTIF(${rng(ci)},"${STATUS_LABEL[k]}")`, result: t[k] })), { formula: `SUM(B${r}:E${r})`, result: people.length }]); });
  const tr = sm.rowCount + 1; const tot = (k: SheetStatus) => items.reduce((n, d) => n + tally.get(d.key)![k], 0);
  sm.addRow(['All items', ...['B', 'C', 'D', 'E'].map((c, i) => ({ formula: `SUM(${c}2:${c}${tr - 1})`, result: tot(STATUS_ORDER[i]) })), { formula: `SUM(F2:F${tr - 1})`, result: people.length * items.length }]).font = { bold: true };
  sm.addRow([]); sm.addRow(['Employees listed', { formula: `COUNTA('Set-up'!$A$2:$A$${last})`, result: people.length }]);
  const ab = wb.addWorksheet('About'); ab.columns = [{ width: 28 }, { width: 100 }]; ab.getColumn(1).font = { bold: true };
  ab.addRows([['Classification', 'Confidential: work-account details of named employees. Share only with HR and delete the copy when done.'], ['Exported', iso()],
    ['What this is', `One row per current employee. For each item (${items.map((d) => d.label).join(', ')}) there is a Status, the Date access given, and the details the sheet records. The file is pre-filled with what is saved now.`],
    ['Reference columns', 'Employee code, Name, Joining date and BGV status are for reference. The code is how a row is matched; the others are ignored on upload. BGV is never changed by an upload and no BGV content is in this file.'],
    ['Status values', 'Not recorded, Pending, Done, Not applicable. A saved sheet cannot be set back to Not recorded (choose Pending or Not applicable).'],
    ['Date access given / Configuration date', 'A real Excel date or text such as 05-Jan-2026 (also 2026-01-05). Only with status Done. It cannot be in the future or before the joining date. For the Unmaze app, Basecamp and Dropbox it is the joining date until another is entered. Done needs a date, unless you tick the option on the upload page to record it as "not recorded".'], ['Email request date', 'A real date, not in the future.'],
    ['Client access', 'Which clients a person can reach in the Unmaze app, Basecamp and Dropbox is recorded under Client Operations, Access matrix. The last columns show it for reference; changes there are ignored on upload.'], ['Email and account columns', "Start as the person's work email from the employee directory. Unchanged, they do not create a sheet by themselves."], ['Blank cells', "A blank cell leaves the saved value as it is. To clear a detail, edit it on the person's sheet page."],
    ['Never put here', 'Passwords, one-time codes or PINs. Cells that look like one are refused and named in the preview.'],
    ['Text cells', 'Text is limited to the length allowed on each sheet page. Cells with formulas are refused: type the value instead. Do not rename the header row or move column A.'],
    ['Uploading', 'HR only, under Onboarding & tasks, Upload Excel. You see a preview of every change and every skipped cell first; nothing is saved until you confirm. A database backup is taken before saving.'],
    ['Summary sheet', 'Counts there are formulas over the Set-up sheet and update as you edit.']]);
  ab.eachRow((r) => { r.getCell(2).alignment = { wrapText: true, vertical: 'top' }; });
  audit(req, 'setup.exported', 'employee', null, { rows: people.length, items: items.map((d) => d.key), scope: only ? 'one item' : 'all items' });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
setupBulkRouter.get('/onboarding/setup.xlsx', needPerm('onboarding.manage'), async (req, res) => {
  const only = ITEMS.find((d) => d.key === req.query.item)?.key; const buf = await workbookFor(req, only);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="joining-setup-${only ?? 'all'}-${today()}.xlsx"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).send(buf);
});

/* ---------- reading the file (values only, nothing is evaluated) ---------- */
const parseStatus = (t: string): SheetStatus | null => { const k = t.trim().toLowerCase().replace(/[_\s]+/g, ' '); return k === 'not recorded' ? 'not_recorded' : k === 'pending' ? 'pending' : k === 'done' ? 'done' : k === 'not applicable' || k === 'n/a' || k === 'na' ? 'not_applicable' : null; };

interface Row { line: number; code: string; cells: Map<Col, Cellv> }
async function readFile(buf: Buffer): Promise<{ rows: Row[]; ignored: string[]; problem?: string }> {
  const wb = new ExcelJS.Workbook(); try { await wb.xlsx.load(buf as any); } catch { return { rows: [], ignored: [], problem: 'That file could not be read as an Excel workbook.' }; }
  const ws = wb.getWorksheet('Set-up') ?? wb.worksheets.find((w) => w.state === 'visible'); if (!ws) return { rows: [], ignored: [], problem: 'The workbook has no sheets.' };
  if (ws.rowCount > MAX_ROWS + 1) return { rows: [], ignored: [], problem: `The sheet has more than ${MAX_ROWS} rows. Split the file.` };
  if (ws.columnCount > 80) return { rows: [], ignored: [], problem: 'The sheet has too many columns.' };
  const map = new Map<number, Col>(); const ignored: string[] = []; let codeCol = 0;
  ws.getRow(1).eachCell({ includeEmpty: false }, (c, i) => { const h = textOf(rawOf(c)); const n = norm(h); if (n === 'employee code') codeCol = i; else if (COL_BY_HEADER.has(n)) map.set(i, COL_BY_HEADER.get(n)!); else if (!REF_HEADERS.includes(n) && h) ignored.push(h.slice(0, 60)); });
  if (codeCol !== 1) return { rows: [], ignored, problem: 'Column A must be "Employee code" (use the file downloaded from this page).' };
  if (!map.size) return { rows: [], ignored, problem: 'No set-up columns were found (headers such as "Email access – Status"). Use the file downloaded from this page.' };
  const rows: Row[] = [];
  for (let r = 2; r <= ws.rowCount; r++) { const row = ws.getRow(r); const code = textOf(rawOf(row.getCell(1))); if (!code) continue; const cells = new Map<Col, Cellv>(); for (const [i, col] of map) cells.set(col, rawOf(row.getCell(i))); rows.push({ line: r, code, cells }); }
  return { rows, ignored };
}

/* ---------- checking ---------- */
interface Change { eid: number; code: string; name: string; key: string; label: string; status: { old: SheetStatus; new: SheetStatus }; done_on: { old: string | null; new: string | null }; set: Record<string, string>; fields: Array<{ label: string; old: string; new: string }>; outOfStep: boolean }
interface Skip { line: number; code: string; where: string; reason: string }
interface Checked { changes: Change[]; skips: Skip[]; rowsRead: number; people: number; unchanged: number; outOfStep: number }
function check(rows: Row[], blankDateOk: boolean): Checked {
  const out: Checked = { changes: [], skips: [], rowsRead: rows.length, people: 0, unchanged: 0, outOfStep: 0 }; const seen = new Map<string, number>(); const touched = new Set<number>();
  for (const r of rows) {
    const key = r.code.toLowerCase();
    if (seen.has(key)) { out.skips.push({ line: r.line, code: r.code, where: 'Whole row', reason: `Duplicate of row ${seen.get(key)} (same employee code). This row was skipped.` }); continue; } seen.set(key, r.line);
    const e = get<any>('SELECT * FROM employees WHERE lower(code) = ?', key);
    if (!e) { out.skips.push({ line: r.line, code: r.code, where: 'Whole row', reason: 'Unknown employee code.' }); continue; }
    if (e.status === 'left' || !e.is_active) { out.skips.push({ line: r.line, code: r.code, where: 'Whole row', reason: `${fullName(e)} has left or is inactive.` }); continue; }
    for (const d of ITEMS) {
      const cols = COLS.filter((c) => c.item === d && r.cells.has(c)); if (!cols.length) continue; const probs: string[] = [];
      const cell = (c: Col) => r.cells.get(c)!; const blank = (c: Col) => { const x = cell(c); return !x.formula && textOf(x) === ''; };
      for (const c of cols) if (cell(c).formula) probs.push(`${c.header}: contains a formula; type the value instead`);
      const given = cols.filter((c) => !cell(c).formula && !blank(c)); if (!given.length && !probs.length) continue;
      const cur = sheetState(e.id, d.key); const sc = cols.find((c) => c.kind === 'status'); const dc = cols.find((c) => c.kind === 'date');
      let parsed: SheetStatus | null = null;
      if (sc && given.includes(sc)) { parsed = parseStatus(textOf(cell(sc)));
        if (!parsed) probs.push(`${sc.header}: "${textOf(cell(sc)).slice(0, 30)}" is not a status (Not recorded, Pending, Done, Not applicable)`);
        else if (parsed === 'not_recorded' && cur.row) probs.push(`${sc.header}: a saved sheet cannot be set back to Not recorded; choose Pending or Not applicable`); }
      let dateIso: string | null = null;
      if (dc && given.includes(dc)) { const v = cell(dc).v; dateIso = parseDate(v instanceof Date || typeof v === 'number' ? v : textOf(cell(dc)));
        if (!dateIso) probs.push(`${dc.header}: "${textOf(cell(dc)).slice(0, 30)}" is not a valid date (use a date or dd-mmm-yyyy)`);
        else if (dateIso > today()) probs.push(`${dc.header}: ${fmtDate(dateIso)} is in the future`);
        else if (e.join_date && dateIso < e.join_date) probs.push(`${dc.header}: ${fmtDate(dateIso)} is before the joining date (${fmtDate(e.join_date)})`); }
      const set: Record<string, string> = {}; const fields: Change['fields'] = []; const untouched = new Set<Col>(); // email / account cells still showing the default
      for (const c of cols.filter((x) => x.kind === 'field' && given.includes(x))) {
        const f = c.field!; const t = textOf(cell(c)); let v: string | null = null;
        const had = cur.data[f.key] ?? '';
        if (f.kind !== 'date' && looksSecret(f.key, t)) probs.push(`${c.header}: looks like a password or a one-time code. Never record those; this cell was refused`);
        else if (f.kind === 'date') { const x = cell(c).v; const dt = parseDate(x instanceof Date || typeof x === 'number' ? x : t); if (!dt) probs.push(`${c.header}: "${t.slice(0, 30)}" is not a valid date (use a date or dd-mmm-yyyy)`); else if (dt > today()) probs.push(`${c.header}: ${fmtDate(dt)} is in the future`); else v = dt; }
        else if (f.kind === 'email') { const x = t === had ? had : directoryEmails().find((m) => m.toLowerCase() === t.toLowerCase()); if (!x) probs.push(`${c.header}: "${t.slice(0, 40)}" is not an address in the employee directory`); else v = x; }
        else if (f.kind === 'select') { const o = f.options!.find((x) => x.toLowerCase() === t.toLowerCase()); if (!o) probs.push(`${c.header}: "${t.slice(0, 30)}" is not one of ${f.options!.join(', ')}`); else v = o; }
        else if (t.length > (f.max ?? 300)) probs.push(`${c.header}: ${t.length} characters; the limit is ${f.max ?? 300}`);
        else v = t;
        if (v !== null && !had && v && v.toLowerCase() === defaultOf(f, e).toLowerCase()) untouched.add(c);
        if (v !== null && v !== had) { set[f.key] = v; fields.push({ label: f.label, old: had, new: v }); }
      }
      let status: SheetStatus = parsed && parsed !== 'not_recorded' ? parsed : cur.status;
      const anyInput = (parsed && parsed !== 'not_recorded') || dateIso || cols.some((c) => c.kind === 'field' && given.includes(c) && !untouched.has(c));
      if (!anyInput && !probs.length) continue; if (status === 'not_recorded') status = 'pending';
      // the joining date pre-filled by default may stay in the cell when the status is changed away from Done
      if (dateIso && status !== 'done' && !(fromOps(d.key) && dateIso === defaultAccessDate(e.join_date))) probs.push(`${dc!.header}: a date goes with status Done`);
      let done_on: string | null = null;
      if (status === 'done') { done_on = dateIso ?? (cur.status === 'done' ? cur.done_on : null);
        if (!done_on && cur.status !== 'done' && !blankDateOk && !probs.length) probs.push(`${sc ? sc.header : `${d.label} – Status`}: Done needs a date (or tick the option to record it as "not recorded")`); }
      if (probs.length) { for (const p of probs) out.skips.push({ line: r.line, code: r.code, where: `${d.label} (item skipped for ${fullName(e)})`, reason: p }); continue; }
      const onlyDefaults = fields.every((x) => [...untouched].some((c) => c.field!.label === x.label)); // the pre-filled email / account is not a change on its own
      if (status === cur.status && done_on === cur.done_on && onlyDefaults) { out.unchanged++; continue; }
      const c = linkedCase(e.id); const t = c && c.status === 'open' ? itemTask(c.id, d.key) : null;
      const oos = !!t && (t.status !== SHEET_TO_TASK[status] || (status === 'done' && !!done_on && t.done_on !== done_on));
      out.changes.push({ eid: e.id, code: e.code, name: fullName(e), key: d.key, label: d.label, status: { old: cur.status, new: status }, done_on: { old: cur.done_on, new: done_on }, set, fields, outOfStep: oos });
      if (oos) out.outOfStep++; touched.add(e.id);
    }
  }
  out.people = touched.size; return out;
}

/* ---------- pages ---------- */
interface Pending { uid: number; at: number; changes: Change[]; blankDateOk: boolean; counts: { rows: number; skipped: number; unchanged: number } }
const PENDING = new Map<string, Pending>();
const sweep = () => { for (const [k, v] of PENDING) if (Date.now() - v.at > TTL_MS) PENDING.delete(k); };
const st = (s: SheetStatus) => STATUS_LABEL[s];

setupBulkRouter.get('/onboarding/setup/import', needPerm('onboarding.manage'), (req, res) => {
  res.send(render(req, 'Upload joining set-up from Excel', html`<div class="card"><ol><li><a class="btn" href="/onboarding/setup.xlsx">Download template / current data (Excel)</a>: one row per current employee, pre-filled with what is saved.</li>
  <li>Edit the Status, date and detail columns on the <b>Set-up</b> sheet. A blank cell keeps the saved value. Do not change column A or the header row. Never type passwords or one-time codes.</li>
  <li>Upload it here. You see every change and every skipped cell first; nothing is saved until you confirm, and a backup is taken before saving.</li></ol>
  ${form(req.sess!.csrf, '/onboarding/setup/import/preview', html`<label class="f"><span>Excel file (.xlsx, up to 5 MB, ${MAX_ROWS} people) <b class="req">*</b></span><input type="file" name="file" accept=".xlsx" required></label>
    <label class="chk"><input type="checkbox" name="blank_dates" value="1"> Status Done with no date: accept it and record the date as "not recorded" (otherwise such items are skipped)</label>${button('Preview', 'primary')}`, { multipart: true })}
  <p class="muted small">HR only. BGV is not part of this upload and is never changed. <a href="/onboarding">← Back to Onboarding &amp; tasks</a></p></div>`, { classification: 'Confidential' }));
});

setupBulkRouter.post('/onboarding/setup/import/preview', needPerm('onboarding.manage'), async (req, res) => {
  const f = (req as any).file as Express.Multer.File | undefined; const bad = f ? validateUpload(f) : 'Choose an Excel file.'; const page = '/onboarding/setup/import';
  if (bad || !f || !f.originalname.toLowerCase().endsWith('.xlsx')) return back(req, res, page, bad ?? 'Please upload an .xlsx file.', 'err');
  if (f.size > MAX_FILE) return back(req, res, page, 'The file is larger than 5 MB.', 'err');
  const m = await readFile(f.buffer); if (m.problem) return back(req, res, page, m.problem, 'err');
  if (!m.rows.length) return back(req, res, page, 'The sheet has no people in it (data starts on row 2).', 'err');
  const blankDateOk = S(body(req).blank_dates, 2) === '1'; const c = check(m.rows, blankDateOk);
  sweep(); const mine = [...PENDING].filter(([, v]) => v.uid === req.user!.id); if (mine.length >= 5) PENDING.delete(mine[0][0]);
  const token = crypto.randomBytes(18).toString('base64url'); PENDING.set(token, { uid: req.user!.id, at: Date.now(), changes: c.changes, blankDateOk, counts: { rows: c.rowsRead, skipped: c.skips.length, unchanged: c.unchanged } });
  audit(req, 'setup.bulk_previewed', 'employee', 0, { rows_read: c.rowsRead, people: c.people, items_to_change: c.changes.length, skipped: c.skips.length, unchanged: c.unchanged, blank_dates_allowed: blankDateOk });
  const SHOW = 150;
  res.send(render(req, 'Preview: joining set-up upload', html`<div class="card"><p><b>${c.rowsRead}</b> row(s) read · <b>${c.changes.length}</b> sheet(s) to change for <b>${c.people}</b> people · ${c.unchanged} already match · <b>${c.skips.length}</b> cell(s) or row(s) skipped. <b>Nothing has been saved yet.</b></p>
  <p class="muted small">Done without a date: ${blankDateOk ? 'accepted, the date is recorded as "not recorded"' : 'not accepted, such items are skipped'}.${m.ignored.length ? ` Columns ignored: ${m.ignored.join(', ')}.` : ''}</p>
  ${c.skips.length ? html`<div class="card"><h2>Skipped (${c.skips.length})</h2>${table(['Row', 'Code', 'Where', 'Reason'], c.skips.slice(0, SHOW).map((s) => [s.line, s.code, s.where, s.reason]))}${c.skips.length > SHOW ? html`<p class="muted small">…and ${c.skips.length - SHOW} more.</p>` : ''}</div>` : ''}
  ${table(['Employee', 'Item', 'Status', 'Date access given', 'Details changed (old → new)', 'Checklist'], c.changes.slice(0, SHOW).map((x) => [`${x.name} (${x.code})`, x.label, x.status.old === x.status.new ? st(x.status.new) : `${st(x.status.old)} → ${st(x.status.new)}`,
    x.done_on.old === x.done_on.new ? (x.done_on.new ? fmtDate(x.done_on.new) : '—') : `${x.done_on.old ? fmtDate(x.done_on.old) : '—'} → ${x.done_on.new ? fmtDate(x.done_on.new) : '—'}`, x.fields.map((fl) => `${fl.label}: ${fl.old || '—'} → ${fl.new || '—'}`).join('; ') || '—', x.outOfStep ? 'task out of step' : '—']), { empty: 'No changes found in this file.' })}
  ${c.changes.length > SHOW ? html`<p class="muted small">Showing the first ${SHOW} of ${c.changes.length} changes; all are saved when you confirm.</p>` : ''}
  ${c.changes.length ? form(req.sess!.csrf, '/onboarding/setup/import/apply', html`<input type="hidden" name="token" value="${token}">
    ${c.outOfStep ? html`<label class="chk"><input type="checkbox" name="match_tasks" value="1"> Also bring the <b>${c.outOfStep}</b> onboarding checklist task(s) that would be out of step in line with these sheets (otherwise they are left as they are, and each sheet page offers "Make the task match this sheet")</label>` : ''}
    ${button(`Save ${c.changes.length} change(s)`, 'primary')}`, { confirm: `Save ${c.changes.length} set-up sheet change(s) for ${c.people} people? A backup is taken first.` }) : ''}
  <p><a href="/onboarding/setup/import">← Upload a different file</a></p></div>`, { classification: 'Confidential' }));
});

setupBulkRouter.post('/onboarding/setup/import/apply', needPerm('onboarding.manage'), (req, res) => {
  const u = req.user!; const page = '/onboarding/setup/import'; const token = S(body(req).token, 40); const p = PENDING.get(token);
  if (!p || p.uid !== u.id || Date.now() - p.at > TTL_MS) { if (p && p.uid === u.id) PENDING.delete(token); return back(req, res, page, 'That preview has expired. Please upload the file again.', 'err'); } // someone else's attempt never discards your preview
  PENDING.delete(token); const matchTasks = S(body(req).match_tasks, 2) === '1';
  let backup: string;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const dir = path.join(path.dirname(config.dbFile), 'backups'); fs.mkdirSync(dir, { recursive: true }); backup = path.join(dir, `hr-before-setup-upload-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, backup); }
  catch { return back(req, res, page, 'The backup could not be made, so nothing was saved.', 'err'); }
  const stat = { saved: 0, skipped: 0, people: new Set<number>(), matched: 0 };
  try {
    tx(() => {
      for (const ch of p.changes) { // everything is checked again: things may have changed since the preview
        const e = get<any>("SELECT * FROM employees WHERE id = ? AND status != 'left' AND is_active = 1", ch.eid);
        if (!e || (ch.done_on.new && (ch.done_on.new > today() || (e.join_date && ch.done_on.new < e.join_date)))) { stat.skipped++; continue; }
        const cur = savedState(ch.eid, ch.key); const data = { ...cur.data, ...ch.set };
        run('INSERT INTO employee_setup (employee_id, item, status, done_on, data, updated_by, updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(employee_id, item) DO UPDATE SET status = excluded.status, done_on = excluded.done_on, data = excluded.data, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
          ch.eid, ch.key, ch.status.new, ch.done_on.new, JSON.stringify(data), u.id, iso());
        const chg: Record<string, unknown> = {}; if (cur.status !== ch.status.new) chg.status = { old: cur.status, new: ch.status.new }; if (cur.done_on !== ch.done_on.new) chg.done_on = { old: cur.done_on, new: ch.done_on.new };
        audit(req, 'setup.sheet_saved', 'employee', ch.eid, { item: ch.key, fields_changed: Object.keys(ch.set), ...chg, source: 'excel_upload' }); stat.saved++; stat.people.add(ch.eid);
      }
      if (matchTasks) for (const ch of p.changes.filter((x) => x.outOfStep)) { const e = get<any>('SELECT * FROM employees WHERE id = ?', ch.eid); const r = matchTask(req, e, ch.key); if (r.changed) stat.matched++; }
      const oos = p.changes.filter((x) => x.outOfStep).length;
      audit(req, 'setup.bulk_imported', 'employee', 0, { rows_read: p.counts.rows, people_changed: stat.people.size, sheets_changed: stat.saved, skipped_in_preview: p.counts.skipped, skipped_at_save: stat.skipped, unchanged: p.counts.unchanged, tasks_matched: stat.matched, tasks_left_out_of_step: oos - stat.matched, blank_dates_allowed: p.blankDateOk, backup: path.basename(backup) });
    });
  } catch {
    audit(req, 'setup.bulk_failed', 'employee', 0, { sheets_attempted: p.changes.length, backup: path.basename(backup) });
    return back(req, res, page, 'The save failed, so nothing was changed. Please try again or contact an administrator.', 'err');
  }
  back(req, res, '/onboarding', `Saved ${stat.saved} sheet(s) for ${stat.people.size} people${stat.skipped ? `; ${stat.skipped} skipped` : ''}${matchTasks ? `; ${stat.matched} checklist task(s) brought in line` : ''}. A backup was taken first (${path.basename(backup)}).`);
});
