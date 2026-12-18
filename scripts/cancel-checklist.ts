/* HR correction: cancel an open checklist that was started by mistake (the same audited action as the "Cancel this checklist" button).
   Usage: npm run cancel:checklist -- --case <id> --reason "text" [--close-tasks]     (list open cases with: npm run cancel:checklist -- --list)
   The employee's record is not changed. A backup of the database is written to data/backups first. */
import fs from 'node:fs';
import path from 'node:path';
import { openDb, all, db } from '../src/db.ts';
import { config } from '../src/config.ts';
import { iso } from '../src/clock.ts';
import { cancelChecklist, closeOpenTasks } from '../src/lib.ts';
import { audit } from '../src/audit.ts';
import { get } from '../src/db.ts';

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : undefined; };
openDb();
if (process.argv.includes('--list')) {
  for (const c of all<any>("SELECT c.id, c.kind, c.anchor_date, c.status, e.first_name, e.last_name FROM checklist_cases c JOIN employees e ON e.id = c.employee_id ORDER BY c.id")) console.log(`${c.id}  ${c.kind.padEnd(11)} ${c.status.padEnd(9)} ${c.anchor_date}  ${c.first_name} ${c.last_name}`);
  process.exit(0);
}
const id = Number(arg('--case')), reason = arg('--reason') ?? '';
if (!Number.isInteger(id) || !reason) { console.error('Usage: npm run cancel:checklist -- --case <id> --reason "text"   (or --list)'); process.exit(1); }
db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); fs.mkdirSync(path.join(path.dirname(config.dbFile), 'backups'), { recursive: true });
const b = path.join(path.dirname(config.dbFile), 'backups', `hr-before-cancel-checklist-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, b);
const actor = { id: null, label: 'system (HR correction script, requested by HR)', ip: null };
if (process.argv.includes('--close-tasks')) { // for a checklist that was cancelled before cancelling also closed its tasks
  const c = get<any>('SELECT * FROM checklist_cases WHERE id = ?', id); if (!c || c.status !== 'cancelled') { console.error('Not changed: the checklist must already be cancelled.'); process.exit(1); }
  const n = closeOpenTasks(id, reason); audit(actor, 'checklist.tasks_closed', 'checklist_case', id, { employee: c.employee_id, tasks_closed: n, reason }); console.log(`${n} open task(s) of checklist ${id} closed. Backup: ${b}`); process.exit(0);
}
const err = cancelChecklist(id, reason, actor);
if (err) { console.error('Not changed:', err); process.exit(1); }
console.log(`Checklist ${id} cancelled. Backup: ${b}`);
