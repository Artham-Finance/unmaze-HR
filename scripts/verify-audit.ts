// Verifies the tamper-evident audit-log chain from the command line (A.8.15). Exit code 1 if broken.
import { openDb } from '../src/db.ts';
import { verifyAuditChain } from '../src/audit.ts';

openDb();
const r = verifyAuditChain();
if (r.ok) { console.log(`OK: ${r.count} events, head hash ${r.head}`); } else { console.error(`BROKEN at event #${r.brokenAt}: ${r.reason}`); process.exit(1); }
