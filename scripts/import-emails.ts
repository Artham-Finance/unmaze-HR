/* Loads work emails from a spreadsheet (a Name column and an Email column) into the directory.
   Usage: npm run import:emails -- "<workbook.xlsx>" [--dry-run]
   Same matching rules as the "Import work emails" page. Backs the database up first. */
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, run, tx, db } from '../src/db.ts';
import { config } from '../src/config.ts';
import { iso } from '../src/clock.ts';
import { audit, SYSTEM } from '../src/audit.ts';
import { revokeSessions } from '../src/auth.ts';
import { matchList } from '../src/routes/emailimport.ts';
import { fullName } from '../src/lib.ts';

const file = process.argv[2]; const DRY = process.argv.includes('--dry-run');
if (!file || file.startsWith('--')) { console.error('Usage: npm run import:emails -- "<workbook.xlsx>" [--dry-run]'); process.exit(1); }
const txt = (v: unknown) => { if (v == null) return ''; const o = v as any; return typeof v === 'object' ? String(o.text ?? o.result ?? (o.richText ? o.richText.map((r: any) => r.text).join('') : '')) : String(v); };
const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
const ws = wb.worksheets.find((w) => w.state === 'visible')!;
let nameCol = 1, mailCol = 2; const head = ws.getRow(1);
head.eachCell((c, i) => { const h = txt(c.value).toLowerCase(); if (/mail/.test(h)) mailCol = i; else if (/name|employee/.test(h)) nameCol = i; });
const list: Array<{ line: number; name: string; email: string }> = [];
ws.eachRow((row, n) => { const name = txt(row.getCell(nameCol).value).trim(); const email = txt(row.getCell(mailCol).value).trim().toLowerCase(); if (!name && !email) return; if (!email.includes('@') && /mail/i.test(email + name)) return; list.push({ line: n, name, email }); });

openDb();
const rows = matchList(list);
for (const r of rows) console.log(`${String(r.line).padStart(3)}  ${r.status.padEnd(9)} ${r.name.padEnd(24)} ${r.email.padEnd(34)} ${r.emp ? '→ ' + fullName(r.emp) : ''} ${r.reason ?? ''}`);
const todo = rows.filter((r) => r.status === 'ok');
console.log(`\n${todo.length} to update, ${rows.filter((r) => r.status === 'unchanged').length} unchanged, ${rows.filter((r) => r.status === 'error').length} skipped.`);
if (DRY || !todo.length) { console.log(DRY ? 'DRY RUN: nothing written.' : 'Nothing to do.'); process.exit(0); }
db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); fs.mkdirSync(path.join(path.dirname(config.dbFile), 'backups'), { recursive: true });
fs.copyFileSync(config.dbFile, path.join(path.dirname(config.dbFile), 'backups', `hr-before-emails-${iso().replace(/[:.]/g, '-')}.sqlite`));
tx(() => { for (const r of todo) { run('UPDATE employees SET email = ? WHERE id = ?', r.email, r.emp.id); revokeSessions(r.emp.id); audit(SYSTEM, 'employee.email_changed', 'employee', r.emp.id, { from: r.emp.email, to: r.email, via: 'spreadsheet import' }); } });
audit(SYSTEM, 'employee.email_import', 'employee', 0, { updated: todo.length, skipped: rows.length - todo.length, via: 'spreadsheet import' });
console.log('Done. Next: use "Reset password" on each person to issue a temporary password.');
