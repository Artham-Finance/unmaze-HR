/* Excel download and upload of the Training records, HR only (same style as the joining set-up and skill-matrix workbooks).
   Two sheets: "Training sessions" (one row per training) and "Attendance" (one row per training and employee).
   Natural key: there is none in the app besides its own number, so a session is identified by a "Training reference": TR-<number> for a saved one (as downloaded), or any
   label you choose for a new one (the Attendance sheet uses the same label). A new row whose title and date match a saved session is treated as that session, so re-uploading a file never duplicates it.
   Upload: preview first, nothing saved until HR confirms, a database backup, one transaction. Blank cells leave values as they are. Nothing in the file is evaluated. */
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
import { fullName } from '../lib.ts';
import { today, iso } from '../clock.ts';
import { validateUpload } from '../uploads.ts';
import { safeCell, asDate, rawOf, textOf, parseDate, dateInput, type Cellv } from '../xlsxutil.ts';
import { looksSecret } from './setupsheets.ts';
import { TRAINING_CATEGORIES, certNo } from './training.ts';

export const trainingBulkRouter = Router();
const MAX_SESSIONS = 1000, MAX_RECORDS = 5000, MAX_FILE = 5 * 1024 * 1024, TTL_MS = 30 * 60 * 1000;
const TRAINER_TYPES = ['Internal', 'External'], MODES = ['In person', 'Online', 'Self-paced'], STATUSES = ['planned', 'completed', 'cancelled'], ATTENDANCE = ['invited', 'attended', 'absent'], COMPLETION = ['pending', 'completed', 'failed'];
const norm = (h: string) => h.replace(/[–—-]+/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
const categories = (): string[] => [...new Set([...TRAINING_CATEGORIES as readonly string[], ...all<any>('SELECT DISTINCT category FROM trainings').map((r) => r.category as string)])];

interface ColDef { key: string; header: string; width: number }
const SESS: ColDef[] = [{ key: 'ref', header: 'Training reference', width: 18 }, { key: 'title', header: 'Title', width: 36 }, { key: 'category', header: 'Category', width: 20 }, { key: 'session_date', header: 'Date', width: 14 }, { key: 'duration_hours', header: 'Duration (hours)', width: 12 },
  { key: 'trainer', header: 'Trainer', width: 24 }, { key: 'trainer_type', header: 'Trainer type', width: 13 }, { key: 'mode', header: 'Mode', width: 13 }, { key: 'mandatory', header: 'Mandatory', width: 11 }, { key: 'status', header: 'Status', width: 12 }, { key: 'description', header: 'Description / agenda', width: 40 }];
const SESS_REF = ['attendees (reference)', 'completed (reference)'];
const ATT: ColDef[] = [{ key: 'ref', header: 'Training reference', width: 18 }, { key: 'code', header: 'Employee code', width: 14 }, { key: 'attendance', header: 'Attendance', width: 12 }, { key: 'completion', header: 'Completion', width: 12 },
  { key: 'score', header: 'Score (0-100)', width: 12 }, { key: 'completed_on', header: 'Completed on', width: 14 }, { key: 'fb', header: 'Feedback status', width: 22 }];
const ATT_REF = ['training title (reference)', 'name (reference)', 'certificate no. (system generated)'];
const HEAD = { font: { bold: true, color: { argb: 'FFFFFFFF' } }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF115E4D' } } } as const;
const REFHEAD = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6B7280' } } as const;
const yn = (n: number) => (n ? 'Yes' : 'No');

/* ---------- download ---------- */
async function workbook(req: any): Promise<Buffer> {
  const sessions = all<any>('SELECT * FROM trainings ORDER BY session_date, id');
  const recs = all<any>("SELECT ta.*, e.code, e.first_name, e.last_name FROM training_attendees ta JOIN employees e ON e.id = ta.employee_id WHERE e.status != 'left' AND e.is_active = 1 ORDER BY ta.training_id, e.first_name, e.last_name");
  const fb = new Map(all<any>('SELECT * FROM training_feedback_status').map((r) => [`${r.training_id}|${r.employee_id}`, r.status as string]));
  const cats = categories(); const wb = new ExcelJS.Workbook();
  const sh = wb.addWorksheet('Training sessions', { views: [{ state: 'frozen', xSplit: 2, ySplit: 1 }] }); const at = wb.addWorksheet('Attendance', { views: [{ state: 'frozen', xSplit: 3, ySplit: 1 }] });
  const sHeads = [...SESS.map((c) => c.header), 'Attendees (reference)', 'Completed (reference)']; sh.columns = sHeads.map((h, i) => ({ header: h, width: SESS[i]?.width ?? 14 }));
  const aHeads = ['Training reference', 'Training title (reference)', 'Employee code', 'Name (reference)', 'Attendance', 'Completion', 'Score (0-100)', 'Completed on', 'Certificate no. (system generated)', 'Feedback status']; at.columns = aHeads.map((h, i) => ({ header: h, width: [18, 34, 14, 26, 12, 12, 12, 14, 30, 22][i] }));
  for (const ws of [sh, at]) { const r = ws.getRow(1); r.alignment = { wrapText: true, vertical: 'middle' }; r.height = 34; r.eachCell((c) => { c.font = HEAD.font; c.fill = HEAD.fill; }); }
  [sh.getCell(1, SESS.length + 1), sh.getCell(1, SESS.length + 2), at.getCell(1, 2), at.getCell(1, 4), at.getCell(1, 9)].forEach((c) => { c.fill = REFHEAD; });
  const A = (n: number) => at.getColumn(n).letter; const lastA = MAX_RECORDS + 1, lastS = MAX_SESSIONS + 1;
  sessions.forEach((t, i) => { const r = i + 2; const n = recs.filter((x) => x.training_id === t.id).length, c = recs.filter((x) => x.training_id === t.id && x.completion === 'completed').length;
    sh.addRow([`TR-${t.id}`, safeCell(t.title), safeCell(t.category), asDate(t.session_date), t.duration_hours, safeCell(t.trainer), t.trainer_type, t.mode, yn(t.mandatory), t.status, safeCell(t.description ?? ''),
      { formula: `COUNTIF(Attendance!$A$2:$A$${lastA},A${r})`, result: n }, { formula: `COUNTIFS(Attendance!$A$2:$A$${lastA},A${r},Attendance!$${A(6)}$2:$${A(6)}$${lastA},"completed")`, result: c }]); });
  const title = new Map(sessions.map((t) => [t.id, t.title as string]));
  recs.forEach((x, i) => { const r = i + 2; at.addRow([`TR-${x.training_id}`, { formula: `IFERROR(INDEX('Training sessions'!$B$2:$B$${lastS},MATCH(A${r},'Training sessions'!$A$2:$A$${lastS},0)),"")`, result: title.get(x.training_id) ?? '' }, safeCell(x.code), safeCell(fullName(x)),
    x.attendance, x.completion, x.score ?? null, x.completed_on ? asDate(x.completed_on) : null, x.certificate_no ?? '', safeCell(fb.get(`${x.training_id}|${x.employee_id}`) ?? '')]); });
  sh.getColumn(4).numFmt = 'dd-mmm-yyyy'; at.getColumn(8).numFmt = 'dd-mmm-yyyy';
  const list = (vals: string[]) => ({ type: 'list' as const, allowBlank: true, formulae: [`"${vals.join(',')}"`], showErrorMessage: true, errorTitle: 'Allowed values', error: `Choose one of: ${vals.join(', ')}.` });
  const dv = (ws: ExcelJS.Worksheet, col: number, to: number, v: any) => { for (let r = 2; r <= to; r++) ws.getCell(r, col).dataValidation = v; };
  const sTo = sessions.length + 201, aTo = recs.length + 501; const catList = cats.join(',').length < 250 ? list(cats) : null;
  if (catList) dv(sh, 3, sTo, catList); dv(sh, 7, sTo, list(TRAINER_TYPES)); dv(sh, 8, sTo, list(MODES)); dv(sh, 9, sTo, list(['Yes', 'No'])); dv(sh, 10, sTo, list(STATUSES));
  dv(sh, 4, sTo, { type: 'date', operator: 'greaterThan', allowBlank: true, formulae: [new Date(Date.UTC(2000, 0, 1))], showErrorMessage: true, errorTitle: 'Date', error: 'Enter a real date such as 05-Jan-2026.' });
  dv(sh, 5, sTo, { type: 'decimal', operator: 'between', allowBlank: true, formulae: [0.25, 200], showErrorMessage: true, errorTitle: 'Hours', error: 'Enter hours between 0.25 and 200.' });
  dv(at, 5, aTo, list(ATTENDANCE)); dv(at, 6, aTo, list(COMPLETION));
  dv(at, 7, aTo, { type: 'decimal', operator: 'between', allowBlank: true, formulae: [0, 100], showErrorMessage: true, errorTitle: 'Score', error: 'Enter a score from 0 to 100.' });
  dv(at, 8, aTo, { type: 'date', operator: 'greaterThan', allowBlank: true, formulae: [new Date(Date.UTC(2000, 0, 1))], showErrorMessage: true, errorTitle: 'Date', error: 'Enter a real date such as 05-Jan-2026.' });
  sh.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sHeads.length } }; at.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: aHeads.length } };
  // summary: live formulas
  const sm = wb.addWorksheet('Summary'); sm.columns = [{ width: 34 }, { width: 14 }]; sm.addRow(['Measure', 'Value']).font = { bold: true };
  const rS = (c: string) => `'Training sessions'!$${c}$2:$${c}$${lastS}`, rA = (c: string) => `Attendance!$${c}$2:$${c}$${lastA}`; const done = recs.filter((x) => x.completion === 'completed').length; const scored = recs.filter((x) => x.score != null);
  sm.addRows([['Training sessions', { formula: `COUNTA(${rS('A')})`, result: sessions.length }], ['Attendance records', { formula: `COUNTA(${rA('A')})`, result: recs.length }], ['Attended', { formula: `COUNTIF(${rA('E')},"attended")`, result: recs.filter((x) => x.attendance === 'attended').length }],
    ['Completed', { formula: `COUNTIF(${rA('F')},"completed")`, result: done }], ['Completion rate', { formula: 'IF(B3=0,0,B5/B3)', result: recs.length ? done / recs.length : 0 }],
    ['Average score', { formula: `IFERROR(AVERAGE(${rA('G')}),"")`, result: scored.length ? scored.reduce((t, x) => t + x.score, 0) / scored.length : '' }], ['Total training hours (sessions)', { formula: `SUM(${rS('E')})`, result: sessions.reduce((t, x) => t + x.duration_hours, 0) }]]);
  sm.getCell('B6').numFmt = '0%'; sm.addRow([]); sm.addRow(['Sessions by category', '']).font = { bold: true };
  for (const c of cats) sm.addRow([safeCell(c), { formula: `COUNTIF(${rS('C')},A${sm.rowCount + 1})`, result: sessions.filter((t) => t.category === c).length }]);
  const ab = wb.addWorksheet('About'); ab.columns = [{ width: 30 }, { width: 100 }]; ab.getColumn(1).font = { bold: true };
  ab.addRows([['Classification', 'Confidential: training, scores and completion records of named employees. Share only with HR and delete the copy when done.'], ['Exported', iso()],
    ['Training sessions sheet', 'One row per training. Training reference is TR-<number> for a saved session. To add a new training, type any label of your choice (for example NEW-ISMS-2025) and use the same label on the Attendance sheet. A new row whose title and date match a saved session is treated as that session, so uploading twice never duplicates it.'],
    ['Required for a new training', 'Title, Category, Date and Trainer. Everything else has a default (Trainer type Internal, Mode In person, Duration 1 hour, Mandatory No, Status completed if the date has passed, otherwise planned).'],
    ['Allowed values', `Category: ${categories().join(', ')}. Trainer type: ${TRAINER_TYPES.join(', ')}. Mode: ${MODES.join(', ')}. Mandatory: Yes, No. Status: ${STATUSES.join(', ')} (completed needs a date that has passed). Duration: 0.25 to 200 hours.`],
    ['Dates', 'Real Excel dates or text such as 05-Jan-2026 (also 2026-01-05). A session may be in the future (a scheduled training). Completed on cannot be in the future or before the session date.'],
    ['Attendance sheet', 'One row per training and employee (matched by Training reference and Employee code). Attendance: invited, attended, absent. Completion: pending, completed, failed. Completed needs attendance "attended" and a session that has taken place. A new row starts as invited and pending. Setting Completed issues a numbered certificate and records the date (the session date if you leave it blank); changing it back clears the date and certificate number.'],
    ['Score', 'A number from 0 to 100.'], ['Feedback status', 'Free text up to 40 characters, as on the Training feedback page (for example Feedback Received).'],
    ['Reference columns (grey)', 'Training title, Name, Certificate no., Attendees and Completed are for information (some are formulas) and are ignored on upload. People who have left are not listed and cannot be changed by upload.'],
    ['Blank cells', 'A blank cell leaves the saved value as it is. To clear a value, edit it on the training page.'],
    ['Never put here', 'Passwords or one-time codes. Cells that look like one are refused. Cells with formulas in the input columns are refused: type the value instead.'],
    ['Not in this file', 'Uploaded certificate files, the feedback form responses and ratings, and the training plan (topics to schedule). Skill levels are never changed by a training upload.'],
    ['Uploading', 'HR only, on the Training page, Upload Excel. You see every addition and change, and every skipped cell, before anything is saved; a database backup is taken first and everything is saved in one transaction.'],
    ['Summary sheet', 'Counts there are formulas over the other sheets and update as you edit.']]);
  ab.eachRow((r) => { r.getCell(2).alignment = { wrapText: true, vertical: 'top' }; });
  audit(req, 'training.exported', 'training', null, { sessions: sessions.length, records: recs.length });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
trainingBulkRouter.get('/training/export.xlsx', needPerm('training.manage'), async (req, res) => {
  const buf = await workbook(req);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="training-${today()}.xlsx"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).send(buf);
});

/* ---------- reading ---------- */
interface Row { line: number; cells: Map<string, Cellv> }
function readSheet(ws: ExcelJS.Worksheet, defs: ColDef[], refHeaders: string[], required: string[], ignored: string[]): { rows: Row[]; problem?: string } {
  if (ws.rowCount > (ws.name === 'Attendance' ? MAX_RECORDS : MAX_SESSIONS) + 1) return { rows: [], problem: `The ${ws.name} sheet has too many rows (up to ${ws.name === 'Attendance' ? MAX_RECORDS : MAX_SESSIONS}). Split the file.` };
  const map = new Map<number, string>(); const byHeader = new Map(defs.map((d) => [norm(d.header), d.key]));
  ws.getRow(1).eachCell({ includeEmpty: false }, (c, i) => { const h = textOf(rawOf(c)); const n = norm(h); if (byHeader.has(n)) map.set(i, byHeader.get(n)!); else if (!refHeaders.includes(n) && h) ignored.push(`${ws.name}: ${h.slice(0, 50)}`); });
  const have = new Set(map.values()); const miss = required.filter((k) => !have.has(k)); if (miss.length) return { rows: [], problem: `The ${ws.name} sheet needs the column "${defs.find((d) => d.key === miss[0])!.header}". Use the file downloaded from this page.` };
  const rows: Row[] = [];
  for (let r = 2; r <= ws.rowCount; r++) { const row = ws.getRow(r); const cells = new Map<string, Cellv>(); let any = false; for (const [i, k] of map) { const v = rawOf(row.getCell(i)); cells.set(k, v); if (v.formula || textOf(v) !== '') any = true; } if (any) rows.push({ line: r, cells }); }
  return { rows };
}

/* ---------- checking ---------- */
interface Diff { label: string; old: string; new: string }
interface SChange { line: number; ref: string; id: number | null; isNew: boolean; note?: string; set: Record<string, string | number>; diffs: Diff[]; title: string; date: string }
interface AChange { line: number; refKey: string; trainingId: number | null; trainingTitle: string; eid: number; code: string; name: string; isNew: boolean; set: { attendance?: string; completion?: string; score?: number | null; completed_on?: string | null; fb?: string }; cert: 'issue' | 'clear' | null; diffs: Diff[] }
interface Skip { sheet: string; line: number; key: string; reason: string }
interface Checked { sessions: SChange[]; records: AChange[]; skips: Skip[]; unchanged: number; rowsRead: number }
interface TInfo { id: number | null; date: string; title: string; skipped?: boolean }
const cur = (v: unknown) => (v == null || v === '' ? '—' : String(v));
const numOf = (c: Cellv): number | null => { if (typeof c.v === 'number') return c.v; const t = textOf(c); return t !== '' && Number.isFinite(Number(t)) ? Number(t) : null; };
const pick = (t: string, list: string[]) => list.find((x) => x.toLowerCase() === t.toLowerCase()) ?? null;

function check(sessRows: Row[], attRows: Row[]): Checked {
  const out: Checked = { sessions: [], records: [], skips: [], unchanged: 0, rowsRead: sessRows.length + attRows.length }; const cats = categories();
  const skip = (sheet: string, line: number, key: string, reason: string) => out.skips.push({ sheet, line, key, reason });
  const refs = new Map<string, TInfo>(); const seenRefs = new Map<string, number>(); const newKeys = new Map<string, number>();
  const infoOfExisting = (id: number): TInfo | null => { const t = get<any>('SELECT id, title, session_date FROM trainings WHERE id = ?', id); return t ? { id: t.id, date: t.session_date, title: t.title } : null; };
  // sessions
  for (const r of sessRows) {
    const g = (k: string) => r.cells.get(k)!; const text = (k: string) => textOf(g(k)); const ref = text('ref'); const probs: string[] = [];
    if (!ref) { skip('Training sessions', r.line, '—', 'Training reference is empty. Use TR-<number> for a saved session or any label for a new one.'); continue; }
    const rk = ref.toLowerCase(); if (seenRefs.has(rk)) { skip('Training sessions', r.line, ref, `Duplicate of row ${seenRefs.get(rk)} (same Training reference). This row was skipped.`); continue; } seenRefs.set(rk, r.line);
    for (const [k, c] of r.cells) if (c.formula) probs.push(`${SESS.find((d) => d.key === k)!.header}: contains a formula; type the value instead`);
    const given = (k: string) => !g(k).formula && text(k) !== '';
    let existing: any = null; let note: string | undefined; const m = /^TR-(\d+)$/i.exec(ref);
    if (m) { existing = get<any>('SELECT * FROM trainings WHERE id = ?', Number(m[1])); if (!existing) { skip('Training sessions', r.line, ref, `No saved training ${ref}.`); continue; } }
    const set: Record<string, string | number> = {}; const val = (k: string): string | number | null => {
      if (!given(k)) return null; const t = text(k); const h = SESS.find((d) => d.key === k)!.header;
      switch (k) {
        case 'title': case 'trainer': case 'description': { const max = k === 'title' ? 150 : k === 'trainer' ? 100 : 500; if (t.length > max) { probs.push(`${h}: ${t.length} characters; the limit is ${max}`); return null; } if (looksSecret(k === 'description' ? k : 'device', t)) { probs.push(`${h}: looks like a password or a one-time code. Never record those; this cell was refused`); return null; } return t; }
        case 'category': { const o = pick(t, cats); if (!o) probs.push(`${h}: "${t.slice(0, 30)}" is not one of ${cats.join(', ')}`); return o; }
        case 'trainer_type': { const o = pick(t, TRAINER_TYPES); if (!o) probs.push(`${h}: "${t.slice(0, 20)}" is not Internal or External`); return o; }
        case 'mode': { const o = pick(t, MODES); if (!o) probs.push(`${h}: "${t.slice(0, 20)}" is not one of ${MODES.join(', ')}`); return o; }
        case 'status': { const o = pick(t, STATUSES); if (!o) probs.push(`${h}: "${t.slice(0, 20)}" is not planned, completed or cancelled`); return o; }
        case 'mandatory': { const l = t.toLowerCase(); if (['yes', 'y', 'true', '1'].includes(l)) return 1; if (['no', 'n', 'false', '0'].includes(l)) return 0; probs.push(`${h}: "${t.slice(0, 20)}" is not Yes or No`); return null; }
        case 'duration_hours': { const n = numOf(g(k)); if (n === null || n < 0.25 || n > 200) { probs.push(`${h}: "${t.slice(0, 20)}" is not a number of hours between 0.25 and 200`); return null; } return n; }
        case 'session_date': { const d = parseDate(dateInput(g(k))); if (!d) { probs.push(`${h}: "${t.slice(0, 30)}" is not a valid date (use a date or dd-mmm-yyyy)`); return null; } if (d < '2000-01-01' || d > '2100-12-31') { probs.push(`${h}: ${fmtDate(d)} is out of range`); return null; } return d; }
      } return null; };
    for (const k of ['title', 'category', 'session_date', 'duration_hours', 'trainer', 'trainer_type', 'mode', 'mandatory', 'status', 'description']) { const v = val(k); if (v !== null) set[k] = v; }
    if (!existing && set.title && set.session_date) { existing = get<any>('SELECT * FROM trainings WHERE lower(title) = lower(?) AND session_date = ?', set.title, set.session_date); if (existing) note = `matched saved training TR-${existing.id} by title and date`; }
    const isNew = !existing;
    if (isNew) for (const [k, h] of [['title', 'Title'], ['category', 'Category'], ['session_date', 'Date'], ['trainer', 'Trainer']]) if (!(k in set) && !probs.some((p) => p.startsWith(h))) probs.push(`${h}: required for a new training`);
    const eff = (k: string) => (k in set ? set[k] : existing?.[k]); const date = String(eff('session_date') ?? '');
    if (isNew) { const defaults: Record<string, string | number> = { trainer_type: 'Internal', mode: 'In person', duration_hours: 1, mandatory: 0 }; for (const [k, v] of Object.entries(defaults)) if (!(k in set)) set[k] = v; if (!('status' in set) && date) set.status = date <= today() ? 'completed' : 'planned'; if (!('description' in set)) set.description = ''; }
    if (eff('status') === 'completed' && date > today()) probs.push(`Status: completed needs a session date that has passed (${fmtDate(date)} is in the future)`);
    if (existing && 'session_date' in set && set.session_date !== existing.session_date) { const early = get<any>('SELECT MIN(completed_on) d FROM training_attendees WHERE training_id = ? AND completed_on IS NOT NULL', existing.id)?.d; if (early && early < String(set.session_date)) probs.push(`Date: moving the session to ${fmtDate(String(set.session_date))} would put it after a saved completion date (${fmtDate(early)})`); }
    if (isNew) { const nk = `${String(set.title).toLowerCase()}|${set.session_date}`; if (newKeys.has(nk)) probs.push(`Title and date: same as the new training in row ${newKeys.get(nk)}`); else newKeys.set(nk, r.line); }
    if (probs.length) { for (const p of probs) skip('Training sessions', r.line, ref, p); refs.set(rk, { id: existing?.id ?? null, date, title: String(eff('title') ?? ''), skipped: true }); continue; }
    const diffs: Diff[] = []; const lab = (k: string) => SESS.find((d) => d.key === k)!.header;
    for (const [k, v] of Object.entries(set)) { const old = existing ? existing[k] : null; if (existing && String(old ?? '') === String(v)) { delete set[k]; continue; } diffs.push({ label: lab(k), old: existing ? (k === 'mandatory' ? yn(old) : cur(old)) : '—', new: k === 'mandatory' ? yn(Number(v)) : k === 'description' ? (v ? 'text' : '—') : String(v || '—') }); }
    refs.set(rk, { id: existing?.id ?? null, date, title: String(eff('title') ?? '') });
    if (!isNew && !diffs.length) { out.unchanged++; continue; }
    out.sessions.push({ line: r.line, ref, id: existing?.id ?? null, isNew, note, set, diffs, title: String(eff('title')), date });
  }
  // attendance
  const seen = new Map<string, number>();
  for (const r of attRows) {
    const g = (k: string) => r.cells.get(k)!; const text = (k: string) => textOf(g(k)); const ref = text('ref'), code = text('code'); const probs: string[] = [];
    if (!ref || !code) { skip('Attendance', r.line, ref || code || '—', 'Training reference and Employee code are both required.'); continue; }
    const rk = ref.toLowerCase(); let info = refs.get(rk);
    if (!info) { const m = /^TR-(\d+)$/i.exec(ref); const x = m ? infoOfExisting(Number(m[1])) : null; if (!x) { skip('Attendance', r.line, `${ref} / ${code}`, m ? `No saved training ${ref}.` : `Training reference "${ref}" is not on the Training sessions sheet.`); continue; } info = x; refs.set(rk, x); }
    if (info.skipped) { skip('Attendance', r.line, `${ref} / ${code}`, 'The training row for this reference was skipped (see above).'); continue; }
    const e = get<any>('SELECT * FROM employees WHERE lower(code) = ?', code.toLowerCase());
    if (!e) { skip('Attendance', r.line, `${ref} / ${code}`, 'Unknown employee code.'); continue; }
    if (e.status === 'left' || !e.is_active) { skip('Attendance', r.line, `${ref} / ${code}`, `${fullName(e)} has left or is inactive.`); continue; }
    const dk = `${info.id ?? rk}|${e.id}`; if (seen.has(dk)) { skip('Attendance', r.line, `${ref} / ${code}`, `Duplicate of row ${seen.get(dk)} (same training and employee). This row was skipped.`); continue; } seen.set(dk, r.line);
    for (const [k, c] of r.cells) if (c.formula) probs.push(`${ATT.find((d) => d.key === k)!.header}: contains a formula; type the value instead`);
    const given = (k: string) => !g(k).formula && text(k) !== '';
    const ex = info.id ? get<any>('SELECT * FROM training_attendees WHERE training_id = ? AND employee_id = ?', info.id, e.id) : null; const fbOld = info.id ? get<any>('SELECT status FROM training_feedback_status WHERE training_id = ? AND employee_id = ?', info.id, e.id)?.status ?? '' : '';
    const base = ex ?? { attendance: 'invited', completion: 'pending', score: null, completed_on: null, certificate_no: null };
    let attendance = base.attendance as string, completion = base.completion as string, score = base.score as number | null, completedOn: string | null = null, fb: string | null = null;
    if (given('attendance')) { const o = pick(text('attendance'), ATTENDANCE); if (!o) probs.push(`Attendance: "${text('attendance').slice(0, 20)}" is not invited, attended or absent`); else attendance = o; }
    if (given('completion')) { const o = pick(text('completion'), COMPLETION); if (!o) probs.push(`Completion: "${text('completion').slice(0, 20)}" is not pending, completed or failed`); else completion = o; }
    if (given('score')) { const n = numOf(g('score')); if (n === null || n < 0 || n > 100) probs.push(`Score: "${text('score').slice(0, 20)}" is not a number from 0 to 100`); else score = n; }
    if (given('fb')) { const t = text('fb'); if (t.length > 40) probs.push(`Feedback status: ${t.length} characters; the limit is 40`); else if (looksSecret('fb', t)) probs.push('Feedback status: looks like a password or a one-time code. Never record those; this cell was refused'); else fb = t; }
    if (completion === 'completed' && attendance !== 'attended') probs.push('Completion: completed needs attendance "attended"');
    if (completion === 'completed' && info.date > today()) probs.push(`Completion: the session (${fmtDate(info.date)}) has not taken place yet`);
    let dateGiven: string | null = null; if (given('completed_on')) { dateGiven = parseDate(dateInput(g('completed_on'))); if (!dateGiven) probs.push(`Completed on: "${text('completed_on').slice(0, 30)}" is not a valid date (use a date or dd-mmm-yyyy)`);
      else if (dateGiven > today()) probs.push(`Completed on: ${fmtDate(dateGiven)} is in the future`); else if (dateGiven < info.date) probs.push(`Completed on: ${fmtDate(dateGiven)} is before the session date (${fmtDate(info.date)})`); else if (completion !== 'completed' && dateGiven !== base.completed_on) probs.push('Completed on: a date goes with completion "completed"'); }
    if (probs.length) { for (const p of probs) skip('Attendance', r.line, `${ref} / ${code}`, p); continue; }
    if (completion === 'completed') completedOn = dateGiven ?? base.completed_on ?? info.date;
    const set: AChange['set'] = {}; const diffs: Diff[] = []; let cert: AChange['cert'] = null;
    if (!ex || attendance !== base.attendance) { set.attendance = attendance; diffs.push({ label: 'Attendance', old: ex ? base.attendance : '—', new: attendance }); }
    if (!ex || completion !== base.completion) { set.completion = completion; diffs.push({ label: 'Completion', old: ex ? base.completion : '—', new: completion }); }
    if (score !== (base.score ?? null)) { set.score = score; diffs.push({ label: 'Score', old: cur(base.score), new: cur(score) }); }
    if (completedOn !== (base.completed_on ?? null)) { set.completed_on = completedOn; diffs.push({ label: 'Completed on', old: base.completed_on ? fmtDate(base.completed_on) : '—', new: completedOn ? fmtDate(completedOn) : '—' }); }
    if (completion === 'completed' && !base.certificate_no && base.completion !== 'completed') { cert = 'issue'; diffs.push({ label: 'Certificate', old: '—', new: 'to be issued' }); } else if (completion !== 'completed' && base.certificate_no) { cert = 'clear'; diffs.push({ label: 'Certificate', old: base.certificate_no, new: 'cleared' }); }
    if (fb !== null && fb !== fbOld) { set.fb = fb; diffs.push({ label: 'Feedback status', old: cur(fbOld), new: fb }); }
    if (!diffs.length) { out.unchanged++; continue; }
    out.records.push({ line: r.line, refKey: rk, trainingId: info.id, trainingTitle: info.title, eid: e.id, code: e.code, name: fullName(e), isNew: !ex, set, cert, diffs });
  }
  return out;
}

/* ---------- pages ---------- */
interface Pending { uid: number; at: number; c: Checked }
const PENDING = new Map<string, Pending>();
const sweep = () => { for (const [k, v] of PENDING) if (Date.now() - v.at > TTL_MS) PENDING.delete(k); };

trainingBulkRouter.get('/training/import', needPerm('training.manage'), (req, res) => {
  res.send(render(req, 'Upload training records from Excel', html`<div class="card"><ol><li><a class="btn" href="/training/export.xlsx">Download template / current data (Excel)</a>: the Training sessions and Attendance sheets, pre-filled with what is saved.</li>
  <li>Edit existing rows, or add new ones. For a <b>new training</b> type any label in Training reference and use the same label on the Attendance sheet; a saved one is <b>TR-&lt;number&gt;</b>. A blank cell keeps the saved value. Never type passwords or one-time codes.</li>
  <li>Upload it here. You see every addition and change and every skipped cell first; nothing is saved until you confirm, and a backup is taken before saving.</li></ol>
  ${form(req.sess!.csrf, '/training/import/preview', html`<label class="f"><span>Excel file (.xlsx, up to 5 MB) <b class="req">*</b></span><input type="file" name="file" accept=".xlsx" required></label>${button('Preview', 'primary')}`, { multipart: true })}
  <p class="muted small">HR only. Certificate files, feedback form responses and skill levels are not part of this upload and are not changed. <a href="/training">← Back to Training</a></p></div>`, { classification: 'Confidential' }));
});

trainingBulkRouter.post('/training/import/preview', needPerm('training.manage'), async (req, res) => {
  const f = (req as any).file as Express.Multer.File | undefined; const bad = f ? validateUpload(f) : 'Choose an Excel file.'; const page = '/training/import';
  if (bad || !f || !f.originalname.toLowerCase().endsWith('.xlsx')) return back(req, res, page, bad ?? 'Please upload an .xlsx file.', 'err');
  if (f.size > MAX_FILE) return back(req, res, page, 'The file is larger than 5 MB.', 'err');
  const wb = new ExcelJS.Workbook(); try { await wb.xlsx.load(f.buffer as any); } catch { return back(req, res, page, 'That file could not be read as an Excel workbook.', 'err'); }
  const ignored: string[] = []; const ws1 = wb.getWorksheet('Training sessions'), ws2 = wb.getWorksheet('Attendance');
  if (!ws1 && !ws2) return back(req, res, page, 'The workbook needs a "Training sessions" sheet and/or an "Attendance" sheet (use the file downloaded from this page).', 'err');
  const a = ws1 ? readSheet(ws1, SESS, SESS_REF, ['ref'], ignored) : { rows: [] as Row[] }; if (a.problem) return back(req, res, page, a.problem, 'err');
  const b = ws2 ? readSheet(ws2, ATT, ATT_REF, ['ref', 'code'], ignored) : { rows: [] as Row[] }; if (b.problem) return back(req, res, page, b.problem, 'err');
  if (!a.rows.length && !b.rows.length) return back(req, res, page, 'The sheets have no rows to read (data starts on row 2).', 'err');
  const c = check(a.rows, b.rows); sweep(); const mine = [...PENDING].filter(([, v]) => v.uid === req.user!.id); if (mine.length >= 5) PENDING.delete(mine[0][0]);
  const token = crypto.randomBytes(18).toString('base64url'); PENDING.set(token, { uid: req.user!.id, at: Date.now(), c });
  const sNew = c.sessions.filter((x) => x.isNew).length, aNew = c.records.filter((x) => x.isNew).length; const n = c.sessions.length + c.records.length;
  audit(req, 'training.bulk_previewed', 'training', 0, { rows_read: c.rowsRead, sessions_to_add: sNew, sessions_to_change: c.sessions.length - sNew, records_to_add: aNew, records_to_change: c.records.length - aNew, unchanged: c.unchanged, skipped: c.skips.length });
  const SHOW = 150;
  res.send(render(req, 'Preview: training upload', html`<div class="card"><p><b>${c.rowsRead}</b> row(s) read · sessions: <b>${sNew}</b> to add, <b>${c.sessions.length - sNew}</b> to change · attendance: <b>${aNew}</b> to add, <b>${c.records.length - aNew}</b> to change · ${c.unchanged} already match · <b>${c.skips.length}</b> cell(s) or row(s) skipped. <b>Nothing has been saved yet.</b></p>
  ${ignored.length ? html`<p class="muted small">Columns ignored: ${ignored.join(', ')}.</p>` : ''}
  ${c.skips.length ? html`<div class="card"><h2>Skipped (${c.skips.length})</h2>${table(['Sheet', 'Row', 'Reference / employee', 'Reason'], c.skips.slice(0, SHOW).map((s) => [s.sheet, s.line, s.key, s.reason]))}${c.skips.length > SHOW ? html`<p class="muted small">…and ${c.skips.length - SHOW} more.</p>` : ''}</div>` : ''}
  ${c.sessions.length ? html`<h2>Training sessions</h2>${table(['Row', 'Training', 'Action', 'Details (old → new)'], c.sessions.slice(0, SHOW).map((s) => [s.line, `${s.title} (${fmtDate(s.date)})`, s.isNew ? 'Add' : `Change TR-${s.id}${s.note ? ` (${s.note})` : ''}`, s.diffs.map((d) => `${d.label}: ${d.old} → ${d.new}`).join('; ') || '—']))}${c.sessions.length > SHOW ? html`<p class="muted small">Showing the first ${SHOW} of ${c.sessions.length}; all are saved when you confirm.</p>` : ''}` : ''}
  ${c.records.length ? html`<h2>Attendance</h2>${table(['Row', 'Training', 'Employee', 'Action', 'Details (old → new)'], c.records.slice(0, SHOW).map((x) => [x.line, x.trainingTitle, `${x.name} (${x.code})`, x.isNew ? 'Add' : 'Change', x.diffs.map((d) => `${d.label}: ${d.old} → ${d.new}`).join('; ')]))}${c.records.length > SHOW ? html`<p class="muted small">Showing the first ${SHOW} of ${c.records.length}; all are saved when you confirm.</p>` : ''}` : ''}
  ${n ? form(req.sess!.csrf, '/training/import/apply', html`<input type="hidden" name="token" value="${token}">${button(`Save ${n} change(s)`, 'primary')}`, { confirm: `Save ${c.sessions.length} session change(s) and ${c.records.length} attendance change(s)? A backup is taken first.` }) : html`<p>No changes found in this file.</p>`}
  <p><a href="/training/import">← Upload a different file</a></p></div>`, { classification: 'Confidential' }));
});

trainingBulkRouter.post('/training/import/apply', needPerm('training.manage'), (req, res) => {
  const u = req.user!; const page = '/training/import'; const token = S(body(req).token, 40); const p = PENDING.get(token);
  if (!p || p.uid !== u.id || Date.now() - p.at > TTL_MS) { if (p && p.uid === u.id) PENDING.delete(token); return back(req, res, page, 'That preview has expired. Please upload the file again.', 'err'); }
  PENDING.delete(token); const c = p.c;
  let backup: string;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const dir = path.join(path.dirname(config.dbFile), 'backups'); fs.mkdirSync(dir, { recursive: true }); backup = path.join(dir, `hr-before-training-upload-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, backup); }
  catch { return back(req, res, page, 'The backup could not be made, so nothing was saved.', 'err'); }
  const st = { sAdd: 0, sChg: 0, rAdd: 0, rChg: 0, skipped: 0 }; const ids = new Map<string, number>();
  const SCOLS = ['title', 'category', 'session_date', 'duration_hours', 'trainer', 'trainer_type', 'mode', 'mandatory', 'status', 'description'];
  try {
    tx(() => {
      for (const s of c.sessions) { // checked again: things may have changed since the preview
        if (s.isNew) { if (get('SELECT 1 FROM trainings WHERE lower(title) = lower(?) AND session_date = ?', String(s.set.title), String(s.set.session_date))) { st.skipped++; continue; }
          const r = run('INSERT INTO trainings (title, category, description, trainer, trainer_type, mode, session_date, duration_hours, mandatory, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', s.set.title, s.set.category, s.set.description ?? '', s.set.trainer, s.set.trainer_type, s.set.mode, s.set.session_date, s.set.duration_hours, s.set.mandatory, s.set.status, u.id, iso());
          ids.set(s.ref.toLowerCase(), r.id); st.sAdd++; audit(req, 'training.created', 'training', r.id, { category: s.set.category, session_date: s.set.session_date, mode: s.set.mode, trainer_type: s.set.trainer_type, mandatory: s.set.mandatory, status: s.set.status, source: 'excel_upload' }); continue; }
        const t = get<any>('SELECT * FROM trainings WHERE id = ?', s.id); if (!t) { st.skipped++; continue; } ids.set(s.ref.toLowerCase(), t.id);
        const keys = Object.keys(s.set).filter((k) => SCOLS.includes(k)); if (!keys.length) continue;
        run(`UPDATE trainings SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => s.set[k]), t.id);
        const chg: Record<string, unknown> = {}; for (const k of keys) if (!['title', 'trainer', 'description'].includes(k)) chg[k] = { old: t[k], new: s.set[k] };
        audit(req, 'training.updated', 'training', t.id, { fields_changed: keys, ...chg, source: 'excel_upload' }); st.sChg++;
      }
      for (const a of c.records) {
        const tid = a.trainingId ?? ids.get(a.refKey); const e = get<any>("SELECT * FROM employees WHERE id = ? AND status != 'left' AND is_active = 1", a.eid); const t = tid ? get<any>('SELECT * FROM trainings WHERE id = ?', tid) : null;
        if (!tid || !t || !e) { st.skipped++; continue; }
        if ((a.set.completion === 'completed' || a.set.completed_on) && t.session_date > today()) { st.skipped++; continue; }
        const ex = get<any>('SELECT * FROM training_attendees WHERE training_id = ? AND employee_id = ?', tid, e.id);
        const attendance = a.set.attendance ?? ex?.attendance ?? 'invited', completion = a.set.completion ?? ex?.completion ?? 'pending'; const score = 'score' in a.set ? a.set.score : ex?.score ?? null;
        const completedOn = 'completed_on' in a.set ? a.set.completed_on : ex?.completed_on ?? null; const certificate = a.cert === 'issue' ? certNo(tid, e.code) : a.cert === 'clear' ? null : ex?.certificate_no ?? null;
        if (ex) run('UPDATE training_attendees SET attendance = ?, completion = ?, score = ?, completed_on = ?, certificate_no = ? WHERE id = ?', attendance, completion, score, completedOn, certificate, ex.id);
        else run('INSERT INTO training_attendees (training_id, employee_id, attendance, completion, score, completed_on, certificate_no) VALUES (?,?,?,?,?,?,?)', tid, e.id, attendance, completion, score, completedOn, certificate);
        if (a.set.fb !== undefined) run('INSERT INTO training_feedback_status (training_id, employee_id, status) VALUES (?,?,?) ON CONFLICT(training_id, employee_id) DO UPDATE SET status = excluded.status', tid, e.id, a.set.fb);
        const chg: Record<string, unknown> = {}; if (attendance !== (ex?.attendance ?? null)) chg.attendance = { old: ex?.attendance ?? null, new: attendance }; if (completion !== (ex?.completion ?? null)) chg.completion = { old: ex?.completion ?? null, new: completion }; if (completedOn !== (ex?.completed_on ?? null)) chg.completed_on = { old: ex?.completed_on ?? null, new: completedOn };
        audit(req, 'training.record_updated', 'training_attendee', ex?.id ?? `${tid}:${e.id}`, { training: tid, employee: e.id, is_new: !ex, ...chg, score_changed: score !== (ex?.score ?? null), certificate: a.cert, feedback_status_changed: a.set.fb !== undefined, source: 'excel_upload' }); if (ex) st.rChg++; else st.rAdd++;
      }
      audit(req, 'training.bulk_imported', 'training', 0, { rows_read: c.rowsRead, sessions_added: st.sAdd, sessions_changed: st.sChg, records_added: st.rAdd, records_changed: st.rChg, unchanged: c.unchanged, skipped_in_preview: c.skips.length, skipped_at_save: st.skipped, backup: path.basename(backup) });
    });
  } catch {
    audit(req, 'training.bulk_failed', 'training', 0, { sessions_attempted: c.sessions.length, records_attempted: c.records.length, backup: path.basename(backup) });
    return back(req, res, page, 'The save failed, so nothing was changed. Please try again or contact an administrator.', 'err');
  }
  back(req, res, '/training', `Saved: ${st.sAdd} session(s) added, ${st.sChg} changed; ${st.rAdd} attendance record(s) added, ${st.rChg} changed${st.skipped ? `; ${st.skipped} skipped` : ''}. A backup was taken first (${path.basename(backup)}).`);
});
