/* Imports the "Client Operations - Database" workbook into the OPS section.
   Usage: npm run import:ops -- "C:/path/Client Operations - Database.xlsx"
   A backup of the database is written to data/backups first. Optional data/ops-aliases.json maps names used in the workbook
   to the names in the app: {"clients": {"Short name": "Client name in the app"}, "people": {"Nickname": "First Last"}}. */
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { openDb, db } from '../src/db.ts';
import { config, dataDir } from '../src/config.ts';
import { iso } from '../src/clock.ts';
import { audit, SYSTEM } from '../src/audit.ts';
import { importOps, type Aliases } from '../src/opsimport.ts';

const file = process.argv[2];
if (!file || !fs.existsSync(file)) { console.error('Usage: npm run import:ops -- <path to the workbook.xlsx>'); process.exit(1); }
const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile(file);
openDb();
const aliasFile = path.join(dataDir, 'ops-aliases.json');
const aliases: Aliases = fs.existsSync(aliasFile) ? JSON.parse(fs.readFileSync(aliasFile, 'utf8')) : {};
db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
const dir = path.join(path.dirname(config.dbFile), 'backups'); fs.mkdirSync(dir, { recursive: true });
const backup = path.join(dir, `hr-before-ops-import-${iso().replace(/[:.]/g, '-')}.sqlite`); fs.copyFileSync(config.dbFile, backup);
console.log('Backup written:', backup);
const r = importOps(wb, aliases);
audit(SYSTEM, 'ops.imported', 'ops', 0, { weeklyMetrics: r.weeklyMetrics, clients: r.clients, clientsAdded: r.clientsAdded, msme: r.msme, mfaPeople: r.mfaPeople, accessRows: r.accessRows, backup: path.basename(backup) });
console.log(r);
