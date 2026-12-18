// Prints the current MFA code for a demo user (by email) or for a raw base32 secret. Demo/testing helper only.
import { openDb, get } from '../src/db.ts';
import { decrypt, totp } from '../src/crypto.ts';

const arg = process.argv[2];
if (!arg) { console.error('usage: npm run totp -- <email | base32-secret>'); process.exit(1); }
let secret = arg;
if (arg.includes('@')) {
  openDb();
  const e = get('SELECT mfa_secret_enc FROM employees WHERE email = ?', arg.toLowerCase());
  if (!e?.mfa_secret_enc) { console.error('No MFA secret enrolled for that user.'); process.exit(1); }
  secret = decrypt(e.mfa_secret_enc, 'mfa');
}
console.log(totp(secret));
