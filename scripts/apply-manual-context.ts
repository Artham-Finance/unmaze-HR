// One-off: replace the ISMS context / objectives records in the LIVE database with the content from the company ISMS Manual.
// Usage: npm run apply:manual   (the seed already loads the same content for new databases)
import { openDb, all, run, tx, get } from '../src/db.ts';
import { audit } from '../src/audit.ts';
import { MANUAL_RECORDS } from '../src/isms/manualContent.ts';
import { iso, today, addMonths } from '../src/clock.ts';

openDb();
const hr = get<{ id: number; first_name: string; last_name: string; email: string }>("SELECT id, first_name, last_name, email FROM employees WHERE role = 'hr' AND status != 'left' ORDER BY id LIMIT 1");
if (!hr) throw new Error('No active HR user found - run npm run reset first.');
const before = all<{ n: number }>('SELECT COUNT(*) n FROM isms_records')[0].n;
tx(() => {
  run('DELETE FROM isms_records');
  for (const r of MANUAL_RECORDS) run('INSERT INTO isms_records (kind, title, description, owner_id, measure, target, review_date, created_at) VALUES (?,?,?,?,?,?,?,?)', r.kind, r.title, r.description, hr.id, r.measure ?? null, r.target ?? null, addMonths(today(), 6), iso());
  audit({ id: hr.id, label: `${hr.first_name} ${hr.last_name} <${hr.email}> (apply-manual-context script)`, ip: null }, 'isms.context_loaded_from_manual', 'isms_record', 0, { removed: before, added: MANUAL_RECORDS.length });
});
console.log(`Replaced ${before} ISMS context records with ${MANUAL_RECORDS.length} from the ISMS Manual (owner: ${hr.first_name} ${hr.last_name}).`);
