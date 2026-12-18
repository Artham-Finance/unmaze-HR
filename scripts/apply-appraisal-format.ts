/* Loads the designation-based appraisal format into the live database. Usage: npm run apply:appraisal-format */
import { openDb, all } from '../src/db.ts';
import { loadAppraisalFormat } from '../src/appraisal/load.ts';
openDb();
const n = loadAppraisalFormat();
console.log(`Loaded ${n} parameters:`, all<any>('SELECT designation, COUNT(*) n FROM appraisal_params GROUP BY designation').map((r) => `${r.designation} ${r.n}`).join(', '));
