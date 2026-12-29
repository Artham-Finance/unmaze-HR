/* For someone locked out who cannot use the in-app "Reset password" button: issues a one-time temporary password.
   Usage: npm run reset:password -- <work email>
   Run it yourself in a terminal on the server: the password is printed once, here only, and must be changed at sign-in.
   Also clears a sign-in lockout and ends the person's open sessions. The audit log records the reset, never the password. */
import { openDb, get, tx } from '../src/db.ts';
import { setPassword, generateTempPassword, revokeSessions } from '../src/auth.ts';
import { audit, SYSTEM } from '../src/audit.ts';

const email = process.argv[2]?.trim();
if (!email) { console.error('Usage: npm run reset:password -- <work email>'); process.exit(1); }
openDb();
const e = get<{ id: number; first_name: string; last_name: string }>("SELECT id, first_name, last_name FROM employees WHERE email = ? COLLATE NOCASE AND status != 'left' AND is_active = 1", email);
if (!e) { console.error('No active employee has that work email.'); process.exit(1); }
const temp = generateTempPassword();
tx(() => { setPassword(e.id, temp, true); revokeSessions(e.id); audit(SYSTEM, 'auth.password_reset_by_script', 'employee', e.id); });
console.log(`\nTemporary password for ${e.first_name} ${e.last_name} (shown once):  ${temp}\nSign in with it, then choose a new password when asked.\n`);
