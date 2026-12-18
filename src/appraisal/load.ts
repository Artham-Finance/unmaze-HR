import { all, get, run, tx } from '../db.ts';
import { APPRAISAL_FORMAT } from './format.ts';

/** Loads the designation-based assessment format (parameters / expectation / measurement) into the database. Re-runnable: updates text, keeps ids. */
export function loadAppraisalFormat(): number {
  let n = 0;
  tx(() => {
    for (const [designation, rows] of Object.entries(APPRAISAL_FORMAT)) {
      rows.forEach((r, i) => {
        run(`INSERT INTO appraisal_params (designation, sort, parameter, expectation, measurement) VALUES (?,?,?,?,?)
             ON CONFLICT(designation, sort) DO UPDATE SET parameter = excluded.parameter, expectation = excluded.expectation, measurement = excluded.measurement`, designation, i + 1, r.parameter, r.expectation || null, r.measurement || null);
        n++;
      });
    }
  });
  return n;
}

/** "Project lead", "project lead." and "Sr Associate" / "Senior Associate" all find the format sheet "Project Lead" / "Sr. Associate": designations arrive as free text (Excel upload). */
const canon = (s: string) => s.toLowerCase().replace(/\./g, ' ').replace(/\bsenior\b/g, 'sr').replace(/\s+/g, ' ').trim();
export function formatDesignation(designation: string | null | undefined): string | null {
  if (!designation) return null; const c = canon(designation);
  return all<{ designation: string }>('SELECT DISTINCT designation FROM appraisal_params WHERE active = 1').find((r) => canon(r.designation) === c)?.designation ?? null;
}

/** Copies the designation's parameters onto an appraisal (a snapshot, so later format edits never change a started appraisal). Does nothing if rows exist. */
export function ensureScores(appraisalId: number, designation: string | null): void {
  const fmt = formatDesignation(designation);
  if (!fmt || get<{ n: number }>('SELECT COUNT(*) n FROM appraisal_scores WHERE appraisal_id = ?', appraisalId)!.n) return;
  for (const p of all<any>('SELECT * FROM appraisal_params WHERE designation = ? AND active = 1 ORDER BY sort', fmt))
    run('INSERT INTO appraisal_scores (appraisal_id, sort, parameter, expectation, measurement) VALUES (?,?,?,?,?)', appraisalId, p.sort, p.parameter, p.expectation, p.measurement);
}
