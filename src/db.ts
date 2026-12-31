import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { SCHEMA } from './schema.ts';
import { matchClientForEntity } from './msme.ts';

export type Row = Record<string, any>;
type P = string | number | null | undefined | boolean | bigint;

export let db: DatabaseSync;
/** Adds checklist_tasks.done_on to a database created before the column existed. Writes a backup copy first. Existing rows keep NULL ("not recorded"). Returns true if it migrated. */
export function migrateChecklistDoneOn(d: DatabaseSync, file: string): boolean {
  const cols = (d.prepare('PRAGMA table_info(checklist_tasks)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.length || cols.includes('done_on')) return false;
  if (file && file !== ':memory:' && fs.existsSync(file)) {
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const dir = path.join(path.dirname(file), 'backups'); fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(file, path.join(dir, `hr-before-done_on-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`));
  }
  d.exec('ALTER TABLE checklist_tasks ADD COLUMN done_on TEXT');
  return true;
}
/** The MSME register became part of the client master: each entry is linked to its client. Runs once, after a backup when there is anything to link.
    Entries that cannot be matched with certainty stay unlinked and are offered for matching on the client master page. */
export function migrateMsmeIntoClientMaster(d: DatabaseSync, file: string): boolean {
  if ((d.prepare('PRAGMA table_info(ops_msme)').all() as Array<{ name: string }>).some((c) => c.name === 'client_id')) return false;
  const entries = d.prepare('SELECT id, legal_name FROM ops_msme').all() as Array<{ id: number; legal_name: string }>;
  const typed = d.prepare("SELECT c.id, c.name, m.msme, m.msme_number FROM ops_client_master m JOIN clients c ON c.id = m.client_id WHERE COALESCE(m.msme, '') != '' OR COALESCE(m.msme_number, '') != ''").all() as Array<{ id: number; name: string; msme: string | null; msme_number: string | null }>;
  if ((entries.length || typed.length) && file && file !== ':memory:' && fs.existsSync(file)) {
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const dir = path.join(path.dirname(file), 'backups'); fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(file, path.join(dir, `hr-before-msme-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`));
  }
  d.exec('ALTER TABLE ops_msme ADD COLUMN client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL');
  const clients = d.prepare('SELECT id, name FROM clients').all() as Array<{ id: number; name: string }>;
  const link = d.prepare('UPDATE ops_msme SET client_id = ? WHERE id = ?');
  for (const e of entries) { const id = matchClientForEntity(e.legal_name, clients); if (id) link.run(id, e.id); }
  // MSME details already typed into the client master move to the client's entry (or become one)
  for (const t of typed) {
    const flag = t.msme === 'Yes' ? 'MSME' : t.msme ?? '';
    const own = d.prepare('SELECT id FROM ops_msme WHERE client_id = ?').all(t.id) as Array<{ id: number }>;
    if (own.length === 1) d.prepare("UPDATE ops_msme SET msme = COALESCE(NULLIF(?, ''), msme), udyam_no = COALESCE(NULLIF(?, ''), udyam_no) WHERE id = ?").run(flag, t.msme_number ?? '', own[0].id);
    else if (!own.length) d.prepare('INSERT OR IGNORE INTO ops_msme (legal_name, msme, udyam_no, client_id) VALUES (?,?,?,?)').run(t.name, flag, t.msme_number ?? '', t.id);
  }
  return true;
}
export function openDb(file = config.dbFile) {
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;'); // secure_delete: freed pages are zeroed
  migrateChecklistDoneOn(db, file); // before SCHEMA: an old table is altered, a missing one is created by SCHEMA
  db.exec(SCHEMA);
  // migration: the client master gained the two MSME fields; existing rows keep NULL
  const master = (db.prepare('PRAGMA table_info(ops_client_master)').all() as Array<{ name: string }>).map((c) => c.name);
  for (const col of ['msme', 'msme_number', 'mandate_start', 'project_support_1', 'project_support_2']) if (!master.includes(col)) db.exec(`ALTER TABLE ops_client_master ADD COLUMN ${col} TEXT`);
  migrateMsmeIntoClientMaster(db, file);
  // migration: the access matrix records the date each access was given; existing entries keep NULL
  if (!(db.prepare('PRAGMA table_info(ops_access_cell)').all() as Array<{ name: string }>).some((c) => c.name === 'given')) db.exec('ALTER TABLE ops_access_cell ADD COLUMN given TEXT');
  // migration: the rating scale grew from 3 to 4 levels (adds "Superior Performance"); rebuild the table to widen its CHECK, keeping rows
  const sc = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'appraisal_scores'").get() as { sql: string } | undefined;
  if (sc?.sql.includes('BETWEEN 1 AND 3')) { db.exec('ALTER TABLE appraisal_scores RENAME TO appraisal_scores_old'); db.exec(SCHEMA); db.exec('INSERT INTO appraisal_scores SELECT * FROM appraisal_scores_old; DROP TABLE appraisal_scores_old'); }
  return db;
}
const norm = (p: P[]) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v)) as (string | number | null | bigint)[];
export const all = <T = Row>(sql: string, ...p: P[]): T[] => db.prepare(sql).all(...norm(p)) as T[];
export const get = <T = Row>(sql: string, ...p: P[]): T | undefined => db.prepare(sql).get(...norm(p)) as T | undefined;
export const run = (sql: string, ...p: P[]) => { const r = db.prepare(sql).run(...norm(p)); return { id: Number(r.lastInsertRowid), changes: Number(r.changes) }; };
let depth = 0;
/** Transaction helper; nested calls become savepoints so audit() can be used anywhere. */
export function tx<T>(fn: () => T): T {
  if (depth > 0) {
    const sp = 'sp' + depth; db.exec('SAVEPOINT ' + sp); depth++;
    try { const r = fn(); db.exec('RELEASE ' + sp); return r; }
    catch (e) { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); throw e; }
    finally { depth--; }
  }
  db.exec('BEGIN IMMEDIATE'); depth = 1;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { depth = 0; }
}
/** Assign a human-readable reference such as RISK-007 after insert. */
export function setRef(table: string, id: number, prefix: string) {
  run(`UPDATE ${table} SET ref = ? WHERE id = ?`, `${prefix}-${String(id).padStart(3, '0')}`, id);
}
