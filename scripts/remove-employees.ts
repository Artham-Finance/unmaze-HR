/* Removes every employee except the one(s) you keep, together with the records that are ABOUT those people
   (leave, attendance, appraisals, skills, training attendance/feedback, onboarding/exit cases, tool access, files checklist, client assignments, logins).
   Company-level records stay (clients, job descriptions, training sessions/plan, appraisal cycles and format, ISMS records, policies, org chart versions, audit log);
   where they pointed at a removed person (owner, approver, assignee …) the link is cleared or moved to the first kept person.
   Usage: npm run remove:employees -- --keep krithika@un-maze.com [--keep other@x.com] [--dry-run]
   A backup of the database is written to data/backups first. The audit log records the removal (counts only, no names). */
import fs from 'node:fs';
import path from 'node:path';
import { openDb, all, get, run, tx, db } from '../src/db.ts';
import { config } from '../src/config.ts';
import { iso } from '../src/clock.ts';
import { audit, SYSTEM } from '../src/audit.ts';
import { secureDeleteFile } from '../src/crypto.ts';

const DRY = process.argv.includes('--dry-run');
const keepEmails: string[] = []; process.argv.forEach((a, i) => { if (a === '--keep' && process.argv[i + 1]) keepEmails.push(process.argv[i + 1].toLowerCase()); });
if (!keepEmails.length) { console.error('Usage: npm run remove:employees -- --keep <email> [--keep <email>] [--dry-run]'); process.exit(1); }
// rows in these tables are about one person (column employee_id): they are deleted with the person
const PERSON = ['password_history', 'recovery_codes', 'sessions', 'leave_entitlements', 'leave_requests', 'attendance', 'regularisations', 'checklist_cases', 'appraisals', 'acknowledgements', 'training_attendees',
  'employee_skills', 'access_review_items', 'jml_events', 'employee_extra', 'employee_docs', 'tool_access', 'client_staff', 'training_feedback', 'training_feedback_status', 'conduct_records', 'bgv_records', 'employee_setup', 'ops_access_col', 'ops_mfa_person', 'ops_exit_removal'];

openDb();
const keep = keepEmails.map((e) => get<any>('SELECT id, first_name, last_name, email, role, status FROM employees WHERE email = ? COLLATE NOCASE', e));
keep.forEach((k, i) => { if (!k) { console.error(`No employee with email ${keepEmails[i]}.`); process.exit(1); } });
if (!keep.some((k) => k.role === 'hr' && k.status === 'active')) { console.error('At least one kept person must be an active HR user, otherwise nobody can sign in.'); process.exit(1); }
const keepIds = keep.map((k) => k.id as number); const owner = keepIds[0];
const gone = all<any>(`SELECT id FROM employees WHERE id NOT IN (${keepIds.join(',')})`).map((r) => r.id as number);
const IN = `(${gone.join(',') || 'NULL'})`;
console.log(`${DRY ? 'DRY RUN: ' : ''}keeping ${keep.map((k) => `${k.first_name} ${k.last_name}`).join(', ')}; removing ${gone.length} employee(s).`);

if (!DRY) {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); fs.mkdirSync(path.join(path.dirname(config.dbFile), 'backups'), { recursive: true });
  const b = path.join(path.dirname(config.dbFile), 'backups', `hr-before-removal-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, b); console.log('Backup written:', b);
}
const bgvFiles = all<any>(`SELECT f.file_path FROM bgv_files f JOIN bgv_records b ON b.id = f.bgv_id WHERE b.employee_id IN ${IN}`).map((x) => x.file_path as string); // encrypted attachments are removed from disk after the database change commits
const report: Record<string, string> = {};
try {
  tx(() => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    // 1. rows about the removed people (children of their cases first)
    run(`DELETE FROM checklist_tasks WHERE case_id IN (SELECT id FROM checklist_cases WHERE employee_id IN ${IN})`);
    run(`DELETE FROM bgv_files WHERE bgv_id IN (SELECT id FROM bgv_records WHERE employee_id IN ${IN})`);
    for (const t of PERSON) { if (!all<any>(`PRAGMA table_info(${t})`).some((c) => c.name === 'employee_id')) continue; const r = run(`DELETE FROM ${t} WHERE employee_id IN ${IN}`); if (r.changes) report[t] = `${r.changes} deleted`; }
    // 2. every other reference to a removed person: clear it (nullable) or move it to the first kept person (required)
    for (const { name } of all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
      const cols = all<any>(`PRAGMA table_info(${name})`); const fks = new Set(all<any>(`PRAGMA foreign_key_list(${name})`).filter((f) => f.table === 'employees').map((f) => f.from as string));
      for (const c of fks) { const nn = cols.find((x) => x.name === c)?.notnull; const r = run(`UPDATE ${name} SET ${c} = ${nn ? '?' : 'NULL'} WHERE ${c} IN ${IN}${name === 'employees' ? ` AND id NOT IN (${gone.join(',') || 'NULL'})` : ''}`, ...(nn ? [owner] : [])); if (r.changes) report[`${name}.${c}`] = `${r.changes} ${nn ? 'moved to ' + keep[0].first_name : 'cleared'}`; }
    }
    run(`DELETE FROM employees WHERE id IN ${IN}`);
    const bad = all<any>('PRAGMA foreign_key_check'); if (bad.length) throw new Error('Foreign-key problems after removal: ' + JSON.stringify(bad.slice(0, 5)));
    if (DRY) throw new Error('__DRY_RUN__');
  });
} catch (e: any) { if (e.message !== '__DRY_RUN__') { console.error('Failed, nothing changed:', e.message); process.exit(1); } }
for (const [k, v] of Object.entries(report)) console.log('  ', k.padEnd(34), v);
if (DRY) { console.log('DRY RUN: nothing written.'); process.exit(0); }
for (const p of bgvFiles) secureDeleteFile(p);
audit(SYSTEM, 'employee.bulk_removed', 'employee', 0, { removed: gone.length, kept: keepIds, reason: 'Removed at the HR user\'s request so employees can be re-added from Excel' });
console.log(`Done. ${gone.length} employee(s) removed; ${all<any>('SELECT id FROM employees').length} remain.`);
