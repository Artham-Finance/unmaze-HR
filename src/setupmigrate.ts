/* One-time, safe move of the old per-task set-up sheets (table setup_sheets, keyed on a checklist task) onto the per-employee structure (employee_setup).
   - A database backup is taken first, and only if there is something to move.
   - Nothing is deleted: the old table stays untouched as a read-only archive.
   - Nothing is invented: a sheet moves with its own details; its status and date come from its own checklist task (done with the date recorded there, skipped, or pending).
   - Checklists and tasks are never created, cancelled or changed here.
   - Safe to run on every start: a person and item that already has a sheet is left alone. */
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx, db } from './db.ts';
import { config } from './config.ts';
import { iso } from './clock.ts';
import { audit, SYSTEM } from './audit.ts';
import { setupDef } from './routes/setupsheets.ts';

export function migrateSetupSheets(): { moved: number; skipped: number; backup: string | null } {
  if (!get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'setup_sheets'")) return { moved: 0, skipped: 0, backup: null };
  const rows = all<any>(`SELECT s.task_id, s.data, s.updated_by, s.updated_at, t.title, t.status tstatus, t.done_on, c.employee_id, c.kind FROM setup_sheets s JOIN checklist_tasks t ON t.id = s.task_id JOIN checklist_cases c ON c.id = t.case_id ORDER BY s.updated_at DESC, s.task_id DESC`);
  const todo = rows.filter((r) => r.kind === 'onboarding' && setupDef(r.title) && setupDef(r.title)!.key !== 'bgv' && !get('SELECT 1 FROM employee_setup WHERE employee_id = ? AND item = ?', r.employee_id, setupDef(r.title)!.key));
  if (!todo.length) return { moved: 0, skipped: rows.length, backup: null };
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const dir = path.join(path.dirname(config.dbFile), 'backups'); fs.mkdirSync(dir, { recursive: true });
  const backup = path.join(dir, `hr-before-setup-sheets-migration-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, backup);
  let moved = 0;
  tx(() => { for (const r of todo) { const key = setupDef(r.title)!.key;
    if (get('SELECT 1 FROM employee_setup WHERE employee_id = ? AND item = ?', r.employee_id, key)) continue; // the newest sheet of a person and item wins
    const status = r.tstatus === 'done' ? 'done' : r.tstatus === 'skipped' ? 'not_applicable' : 'pending';
    run('INSERT INTO employee_setup (employee_id, item, status, done_on, data, updated_by, updated_at) VALUES (?,?,?,?,?,?,?)', r.employee_id, key, status, status === 'done' ? r.done_on ?? null : null, r.data, r.updated_by ?? null, r.updated_at); moved++; }
    audit(SYSTEM, 'setup.migrated', 'employee', 0, { sheets_moved: moved, sheets_found: rows.length, source: 'setup_sheets (per task)', backup: path.basename(backup) }); });
  return { moved, skipped: rows.length - moved, backup };
}
