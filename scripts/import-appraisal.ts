/* Loads one employee's completed "Performance Document" workbook into their appraisal for the period it names.
   Usage: npm run import:appraisal -- "<workbook.xlsx>" [--dry-run]
   Reads: employee name (C1), period (C2), overall assessment (C3), designation (C4), the overall employer comments block,
   and one row per parameter: self assessment, self comments, employer assessment (if the sheet has the column) and employer comments.
   The employee and the cycle must already exist; the person's appraisal record is created if the cycle does not have one yet. */
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, get, all, run, tx, db } from '../src/db.ts';
import { config } from '../src/config.ts';
import { iso } from '../src/clock.ts';
import { audit, SYSTEM } from '../src/audit.ts';
import { ensureScores, formatDesignation } from '../src/appraisal/load.ts';
import { fullName } from '../src/lib.ts';

const file = process.argv[2]; const DRY = process.argv.includes('--dry-run');
if (!file || file.startsWith('--')) { console.error('Usage: npm run import:appraisal -- "<workbook.xlsx>" [--dry-run]'); process.exit(1); }
const LEVELS: Record<string, number> = { 'needs improvement': 1, 'meet expectations': 2, 'met expectation': 2, 'met expectations': 2, 'exceeded expectations': 3, 'do not meet expectations': 1, 'does not meet expectations': 1, 'did not meet expectations': 1, 'exceeded expectation': 3, 'superior performance': 4 };
const tx_ = (v: unknown): string => { if (v == null) return ''; const o = v as any; const s = typeof v === 'object' ? (o.richText ? o.richText.map((r: any) => r.text).join('') : String(o.result ?? o.text ?? '')) : String(v); return s.replace(/\r/g, '').trim(); };
const level = (v: string, where: string): number | null => { if (!v) return null; const n = LEVELS[v.trim().toLowerCase()]; if (!n) throw new Error(`Unknown rating "${v}" (${where})`); return n; };

const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
const ws = wb.worksheets.find((w) => w.state === 'visible')!;
const cell = (a: string) => tx_(ws.getCell(a).value);
const name = cell('C1'), period = cell('C2'), overallText = cell('C3'), designation = cell('C4');
const overall = level(overallText, 'overall assessment');
// header row → columns
let hdr = 0; for (let r = 1; r <= 30; r++) if (/^s\.?\s*no/i.test(tx_(ws.getRow(r).getCell(1).value))) { hdr = r; break; }
if (!hdr) throw new Error('Could not find the parameter table (a header row starting with "S No").');
// the overall employer comments sit in a labelled cell above the table (its row differs between workbooks; the label wording varies)
let overallComments = ''; { const above: string[] = []; for (let r = 1; r < hdr; r++) { const t = tx_(ws.getRow(r).getCell(1).value); if (t && !above.includes(t)) above.push(t); }
  const LABEL = /^(overall|employer)[^:]{0,45}:/i; const i = above.findIndex((t) => LABEL.test(t));
  if (i >= 0) { overallComments = above[i].replace(/^[^:]{0,60}:\s*/, '').trim(); if (!overallComments) overallComments = above.slice(i + 1).filter((t) => !LABEL.test(t)).join('\n').trim(); } } // the text may be in the labelled cell or in the cell below it
const col: Record<string, number> = {};
ws.getRow(hdr).eachCell((c, i) => { const h = tx_(c.value); if (/^Parameters/i.test(h)) col.param = i; else if (/^Self Assessment\s*-\s*Comments/i.test(h)) col.selfC = i; else if (/^Self Assessment/i.test(h)) col.selfR = i; else if (/^Employer Assessment\s*-\s*Comments/i.test(h) || /^Employer\s*-?\s*Comments/i.test(h)) col.empC = i; else if (/^Employer Assessment/i.test(h)) col.empR = i; });
if (!col.param) throw new Error('No "Parameters" column.');
const rows: Array<{ parameter: string; selfR: number | null; selfC: string; empR: number | null; empC: string }> = [];
for (let r = hdr + 1; r <= ws.rowCount; r++) {
  const row = ws.getRow(r); const parameter = tx_(row.getCell(col.param).value); if (!parameter) continue;
  rows.push({ parameter, selfR: col.selfR ? level(tx_(row.getCell(col.selfR).value), `${parameter}, self`) : null, selfC: col.selfC ? tx_(row.getCell(col.selfC).value) : '',
    empR: col.empR ? level(tx_(row.getCell(col.empR).value), `${parameter}, employer`) : null, empC: col.empC ? tx_(row.getCell(col.empC).value) : '' });
}

if (!rows.some((r) => r.selfR !== null || r.empR !== null || r.selfC || r.empC) && !overall && !overallComments) { console.log(`${name}: the sheet has no ratings or comments yet (only the expectations); nothing to import.`); process.exit(0); }
openDb();
// the sheet's name may be a short form ("Divya", "Harini L"): full name first, then first name, then a first-name prefix; it must end up unique
const find = (sql: string, ...p: any[]) => all<any>(`SELECT * FROM employees WHERE status != 'left' AND ${sql}`, ...p);
let emps = find("lower(first_name || ' ' || last_name) = lower(?)", name);
if (!emps.length) emps = find('lower(first_name) = lower(?)', name.split(/\s+/)[0]);
if (!emps.length) emps = find("lower(first_name) LIKE lower(?) || '%'", name.split(/\s+/)[0]);
if (emps.length !== 1) throw new Error(`"${name}" matches ${emps.length} employees; expected exactly one.`);
const e = emps[0];
const cyc = get<any>('SELECT * FROM appraisal_cycles WHERE lower(name) = lower(?)', period);
if (!cyc) throw new Error(`No appraisal cycle named "${period}".`);
let ap = get<any>('SELECT * FROM appraisals WHERE cycle_id = ? AND employee_id = ?', cyc.id, e.id);
let created = false;
const warnings: string[] = [];
if (designation && (ap?.designation ?? e.designation) && formatDesignation(designation) !== formatDesignation(ap?.designation ?? e.designation)) warnings.push(`Designation in the file (${designation}) differs from the appraisal (${ap?.designation ?? e.designation}); the appraisal's parameters are used.`);

if (!DRY) { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); fs.mkdirSync(path.join(path.dirname(config.dbFile), 'backups'), { recursive: true }); fs.copyFileSync(config.dbFile, path.join(path.dirname(config.dbFile), 'backups', `hr-before-appraisal-${iso().replace(/[:.]/g, '-')}.sqlite`)); }
try {
  tx(() => {
    if (!ap) { // the cycle was set up without this person: add their appraisal (current manager, department, designation)
      run('INSERT INTO appraisals (cycle_id, employee_id, manager_id, department, designation) VALUES (?,?,?,?,?)', cyc.id, e.id, e.manager_id, e.department, e.designation); created = true;
      ap = get<any>('SELECT * FROM appraisals WHERE cycle_id = ? AND employee_id = ?', cyc.id, e.id);
    }
    ensureScores(ap.id, ap.designation);
    const scores = all<any>('SELECT * FROM appraisal_scores WHERE appraisal_id = ?', ap.id);
    const byName = new Map(scores.map((s) => [s.parameter.trim().toLowerCase(), s]));
    const hasData = (r: typeof rows[number]) => r.selfR !== null || r.empR !== null || !!r.selfC || !!r.empC;
    const unmatched = rows.filter((r) => !byName.has(r.parameter.toLowerCase()) && hasData(r)); // a trailing note row with no ratings or comments is ignored
    if (unmatched.length) throw new Error(`Parameters in the file that the ${ap.designation} format does not have: ${unmatched.map((r) => r.parameter).join(', ')}`);
    for (const r of rows.filter((x) => byName.has(x.parameter.toLowerCase()))) run('UPDATE appraisal_scores SET self_rating = ?, self_comment = ?, mgr_rating = ?, mgr_comment = ? WHERE id = ?', r.selfR, r.selfC || null, r.empR, r.empC || null, byName.get(r.parameter.toLowerCase()).id);
    const rated = rows.filter((r) => r.selfR !== null); const avg = rated.length ? Math.round(rated.reduce((t, r) => t + r.selfR!, 0) / rated.length) : null;
    const now = iso(); const hasSelf = rows.some((r) => r.selfR !== null || r.selfC); // stages are marked submitted only when the sheet really holds that stage's input
    run(`UPDATE appraisals SET self_rating = ?, self_submitted_at = COALESCE(self_submitted_at, ?), mgr_rating = ?, mgr_comments = ?, mgr_submitted_at = COALESCE(mgr_submitted_at, ?),
         final_rating = CASE WHEN ? = 'closed' THEN COALESCE(?, final_rating) ELSE final_rating END, calibration_note = ? WHERE id = ?`,
      avg, hasSelf ? now : null, overall, overallComments || null, overall !== null ? now : null, cyc.status, overall, `Entered from ${fullName(e)}'s completed Performance Document (${period}); the sheet records the overall assessment and per-parameter employer comments.`, ap.id);
    console.log(`${DRY ? 'DRY RUN, nothing written. ' : ''}${fullName(e)} · ${cyc.name} · ${ap.designation}${created ? ' (appraisal record created)' : ''}`);
    console.log(`  parameters filled: ${rows.length}/${scores.length}`, 'employer comments on', rows.filter((r) => r.empC).length, 'parameters · overall comments', overallComments.length, 'chars ·', '· overall (employer):', overallText || '—', '· overall self (average):', avg ?? '—');
    for (const w of warnings) console.log('  note:', w);
    if (DRY) throw new Error('__DRY_RUN__');
  });
} catch (err: any) { if (err.message !== '__DRY_RUN__') { console.error('Failed, nothing changed:', err.message); process.exit(1); } process.exit(0); }
audit(SYSTEM, 'appraisal.imported', 'appraisal', ap.id, { employee: e.id, cycle: cyc.name, source: 'completed Performance Document workbook', parameters: rows.length, overall: overallText });
console.log('Done. Audit event recorded.');
