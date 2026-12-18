/* Records an earlier org-chart version (e.g. one that already exists in a PowerPoint revision history) without a snapshot.
   Usage: npm run org:add-version -- --version V2 --date 2026-07-01 --author "Name" --approver "Name" --details "Text" [--snapshot]
   --snapshot stores the chart as it is now (use when the recorded version is the current structure).
   --file <deck.pptx> and --image <chart.png> attach the issued PowerPoint and its chart picture to the version.
   --attach adds files to a version that already exists (no other fields needed except --version). */
import { openDb, get, run } from '../src/db.ts';
import { iso } from '../src/clock.ts';
import { audit, SYSTEM } from '../src/audit.ts';
import { snapshotNow } from '../src/routes/orgversions.ts';
import { storeFile } from '../src/crypto.ts';
import fs from 'node:fs';
import path from 'node:path';

const arg = (k: string) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : undefined; };
const [version, date, author, approver, details] = ['version', 'date', 'author', 'approver', 'details'].map(arg);
const fileArg = arg('file'), imageArg = arg('image'), attachOnly = process.argv.includes('--attach');
const attach = (versionId: number) => {
  for (const [kind, p, mime] of [['pptx', fileArg, 'application/vnd.openxmlformats-officedocument.presentationml.presentation'], ['image', imageArg, 'image/png']] as const) {
    if (!p) continue; const buf = fs.readFileSync(p); const sf = storeFile(buf);
    if (kind === 'image' && !(buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG')) throw new Error('--image must be a PNG');
    if (kind === 'pptx' && !(buf[0] === 0x50 && buf[1] === 0x4b)) throw new Error('--file must be a .pptx');
    run('INSERT OR REPLACE INTO org_chart_files (version_id, kind, file_name, file_mime, file_path, file_sha256) VALUES (?,?,?,?,?,?)', versionId, kind, path.basename(p), mime, sf.path, sf.sha256);
    console.log(`Attached ${kind}: ${path.basename(p)}`);
  }
};
if (attachOnly && version) { openDb(); const v = get<any>('SELECT id FROM org_chart_versions WHERE version = ?', version); if (!v) { console.error(`${version} not found.`); process.exit(1); } attach(v.id); audit(SYSTEM, 'org.version_files_attached', 'org_chart_version', v.id, { version }); process.exit(0); }
if (!version || !date || !author || !approver || !details || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { console.error('Usage: npm run org:add-version -- --version V2 --date YYYY-MM-DD --author "Name" --approver "Name" --details "Text"'); process.exit(1); }
openDb();
if (get('SELECT 1 FROM org_chart_versions WHERE version = ?', version)) { console.error(`${version} already exists.`); process.exit(1); }
const find = (n: string) => get<any>("SELECT id, first_name, last_name FROM employees WHERE (first_name || ' ' || last_name) = ? COLLATE NOCASE OR first_name = ? COLLATE NOCASE ORDER BY status = 'active' DESC LIMIT 1", n, n);
const a = find(author), p = find(approver);
const snap = process.argv.includes('--snapshot') ? snapshotNow() : null;
const r = run('INSERT INTO org_chart_versions (version, effective_date, author_id, author_name, approver_id, approver_name, change_details, snapshot, headcount, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  version, date, a?.id ?? null, a ? `${a.first_name} ${a.last_name}`.trim() : author, p?.id ?? null, p ? `${p.first_name} ${p.last_name}`.trim() : approver, details, snap ? JSON.stringify(snap) : null, snap ? snap.length : null, iso());
attach(r.id);
audit(SYSTEM, 'org.version_recorded', 'org_chart_version', r.id, { version, source: 'recorded with the admin tool at the user\'s request', snapshot: !!snap, headcount: snap?.length ?? null });
console.log(`Recorded ${version} (${date}), author ${author}, approved by ${approver}; ${snap ? `snapshot of ${snap.length} people stored` : 'no chart snapshot stored'}.`);
