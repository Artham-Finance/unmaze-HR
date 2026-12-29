import { all, get, run, tx } from './db.ts';
import { audit, SYSTEM, type Actor } from './audit.ts';
import { secureDeleteFile } from './crypto.ts';
import { addMonths, today, iso } from './clock.ts';

// Retention & secure deletion (A.5.33, A.5.34, A.7.14, A.8.10). Periods are configurable placeholders — Legal must confirm.
export const DEFAULT_RULES = [
  { entity: 'sessions', label: 'Expired login sessions', retain_months: 1, action: 'delete', basis: 'Technical data; no business need after expiry' },
  { entity: 'attendance', label: 'Attendance records', retain_months: 36, action: 'delete', basis: 'Placeholder: confirm statutory period with Legal' },
  { entity: 'leave_requests', label: 'Leave requests', retain_months: 60, action: 'delete', basis: 'Placeholder: confirm statutory period with Legal' },
  { entity: 'leaver_profiles', label: 'Leaver personal data (months after leaving)', retain_months: 84, action: 'anonymise', basis: 'Placeholder: confirm with Legal; HR keeps anonymised service history' },
  { entity: 'training_certificates', label: 'Uploaded certificate files of leavers (months after leaving)', retain_months: 24, action: 'delete', basis: 'No ongoing need once employment ends' },
  { entity: 'bgv_records', label: 'Background verification records and documents of leavers (months after leaving)', retain_months: 24, action: 'delete', basis: 'Placeholder: confirm with Legal; the outcome is only needed for onboarding and a short audit window' },
  { entity: 'audit_log', label: 'Security audit log', retain_months: 84, action: 'retain', basis: 'Append-only evidence; archive externally, never edited or deleted by the app' },
] as const;

export function cleanupSessions() {
  run('DELETE FROM sessions WHERE expires_at < ?', addMonths(today(), -1));
}

export interface RetentionResult { entity: string; affected: number; detail: string }

/** Applies rules. dryRun lists what would happen without changing anything. */
export function runRetention(actor: Actor, dryRun = false, asOf = today()): RetentionResult[] {
  const out: RetentionResult[] = [];
  const rule = (e: string) => get('SELECT * FROM retention_rules WHERE entity = ?', e);
  const cutoff = (months: number) => addMonths(asOf, -months);
  tx(() => {
    let r = rule('sessions');
    if (r) {
      const c = get<{ n: number }>('SELECT COUNT(*) n FROM sessions WHERE expires_at < ?', cutoff(r.retain_months))!.n;
      if (!dryRun) run('DELETE FROM sessions WHERE expires_at < ?', cutoff(r.retain_months));
      out.push({ entity: 'sessions', affected: c, detail: 'deleted' });
    }
    r = rule('attendance');
    if (r) {
      const c = get<{ n: number }>('SELECT COUNT(*) n FROM attendance WHERE date < ?', cutoff(r.retain_months))!.n;
      if (!dryRun && c) run('DELETE FROM attendance WHERE date < ?', cutoff(r.retain_months));
      out.push({ entity: 'attendance', affected: c, detail: 'deleted' });
    }
    r = rule('leave_requests');
    if (r) {
      const c = get<{ n: number }>('SELECT COUNT(*) n FROM leave_requests WHERE end_date < ?', cutoff(r.retain_months))!.n;
      if (!dryRun && c) run('DELETE FROM leave_requests WHERE end_date < ?', cutoff(r.retain_months));
      out.push({ entity: 'leave_requests', affected: c, detail: 'deleted' });
    }
    r = rule('training_certificates');
    if (r) {
      const rows = all("SELECT ta.id, ta.cert_file_path FROM training_attendees ta JOIN employees e ON e.id = ta.employee_id WHERE ta.cert_file_path IS NOT NULL AND e.status = 'left' AND e.left_at < ?", cutoff(r.retain_months));
      if (!dryRun) for (const x of rows) { secureDeleteFile(x.cert_file_path); run('UPDATE training_attendees SET cert_file_path = NULL, cert_file_name = NULL WHERE id = ?', x.id); }
      out.push({ entity: 'training_certificates', affected: rows.length, detail: 'files overwritten and deleted' });
    }
    r = rule('bgv_records');
    if (r) {
      const rows = all<any>("SELECT b.employee_id FROM bgv_records b JOIN employees e ON e.id = b.employee_id WHERE e.status = 'left' AND e.left_at < ?", cutoff(r.retain_months));
      if (!dryRun) for (const x of rows) purgeBgv(x.employee_id);
      out.push({ entity: 'bgv_records', affected: rows.length, detail: 'records and attached documents securely deleted' });
    }
    r = rule('leaver_profiles');
    if (r) {
      const rows = all("SELECT id FROM employees WHERE status = 'left' AND anonymised = 0 AND left_at < ?", cutoff(r.retain_months));
      if (!dryRun) for (const x of rows) anonymise(x.id);
      out.push({ entity: 'leaver_profiles', affected: rows.length, detail: 'personal data erased; name, e-mail and contact details anonymised' });
    }
    out.push({ entity: 'audit_log', affected: 0, detail: 'retained (append-only)' });
    if (!dryRun) run('UPDATE retention_rules SET last_run = ?', iso());
  });
  audit(actor, dryRun ? 'retention.dry_run' : 'retention.run', 'retention', null, out.filter((o) => o.affected).map((o) => `${o.entity}:${o.affected}`).join(', ') || 'nothing due');
  return out;
}

/** Securely deletes a person's BGV record and attachments (retention, anonymisation, removal). Returns the number of records removed. */
export function purgeBgv(empId: number): number {
  const r = get<any>('SELECT id FROM bgv_records WHERE employee_id = ?', empId); if (!r) return 0;
  for (const f of all<any>('SELECT file_path FROM bgv_files WHERE bgv_id = ?', r.id)) secureDeleteFile(f.file_path);
  run('DELETE FROM bgv_files WHERE bgv_id = ?', r.id); run('DELETE FROM bgv_records WHERE id = ?', r.id); return 1;
}
/** Adds any default retention rule that an older database does not have yet (existing rules are never changed). */
export function ensureRetentionRules() {
  if (!get<{ n: number }>('SELECT COUNT(*) n FROM retention_rules')!.n) return;
  for (const r of DEFAULT_RULES) run('INSERT OR IGNORE INTO retention_rules (entity, label, retain_months, action, basis) VALUES (?,?,?,?,?)', r.entity, r.label, r.retain_months, r.action, r.basis);
}

/** Irreversibly strips personal data from a leaver but keeps non-identifying service history for reporting. */
export function anonymise(empId: number) {
  const e = get('SELECT * FROM employees WHERE id = ?', empId);
  if (!e) return;
  run(`UPDATE employees SET first_name = 'Former', last_name = 'Employee', email = ?, phone_enc = NULL, address_enc = NULL, dob_enc = NULL, emergency_enc = NULL, pw_hash = NULL, mfa_secret_enc = NULL, mfa_enabled = 0, anonymised = 1 WHERE id = ?`, `anon-${empId}@deleted.invalid`, empId);
  run('DELETE FROM password_history WHERE employee_id = ?', empId);
  run('DELETE FROM recovery_codes WHERE employee_id = ?', empId);
  run('DELETE FROM sessions WHERE employee_id = ?', empId);
  for (const f of all('SELECT cert_file_path FROM training_attendees WHERE employee_id = ? AND cert_file_path IS NOT NULL', empId)) secureDeleteFile(f.cert_file_path);
  run('UPDATE training_attendees SET cert_file_path = NULL, cert_file_name = NULL WHERE employee_id = ?', empId);
  purgeBgv(empId);
  run('DELETE FROM ops_exit_removal WHERE employee_id = ?', empId);
  run('DELETE FROM ops_access_col WHERE employee_id = ?', empId); run('DELETE FROM ops_mfa_person WHERE employee_id = ?', empId); // the workbook's name for a leaver goes with their access records
  run("UPDATE employee_setup SET data = '{}' WHERE employee_id = ?", empId); // work-account details of a leaver (email address, device ...) are not kept; status and dates stay
}
export { SYSTEM };
