import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Minimal .env loader (no dependency).
const root = path.resolve(import.meta.dirname, '..');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const env = (k: string, d = '') => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]!);
export const isProd = env('NODE_ENV') === 'production';
export const dataDir = path.resolve(env('DATA_DIR', path.join(root, 'data')));
fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true });

function loadKey(name: 'DATA_KEY' | 'AUDIT_KEY'): Buffer {
  const v = env(name);
  if (v) {
    const b = Buffer.from(v, 'base64');
    if (b.length !== 32) throw new Error(`${name} must be 32 bytes, base64-encoded`);
    return b;
  }
  if (isProd) throw new Error(`${name} is required in production (A.8.24 key management)`);
  // Development convenience only: persist generated keys outside source control.
  const f = path.join(dataDir, 'dev-keys.json');
  const keys: Record<string, string> = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  if (!keys[name]) {
    keys[name] = crypto.randomBytes(32).toString('base64');
    fs.writeFileSync(f, JSON.stringify(keys, null, 2), { mode: 0o600 });
  }
  return Buffer.from(keys[name], 'base64');
}

export const config = {
  port: Number(env('PORT', '3000')),
  dbFile: env('DB_FILE', path.join(dataDir, 'hr.sqlite')),
  filesDir: path.join(dataDir, 'files'),
  dataKey: loadKey('DATA_KEY'),
  auditKey: loadKey('AUDIT_KEY'),
  tlsKeyFile: env('TLS_KEY_FILE'),
  tlsCertFile: env('TLS_CERT_FILE'),
  trustProxy: env('TRUST_PROXY', '0') === '1',
  sessionIdleMin: Number(env('SESSION_IDLE_MINUTES', '15')),
  sessionAbsoluteHours: Number(env('SESSION_ABSOLUTE_HOURS', '8')),
  passwordMaxAgeDays: Number(env('PASSWORD_MAX_AGE_DAYS', '90')),
  passwordHistory: 5,
  passwordMinLength: 12,
  maxFailedLogins: 5,
  lockoutMinutes: 15,
  // Two-step verification (OTP) is switched OFF by default for now; set MFA_ENABLED=1 to turn it back on.
  mfaEnabled: env('MFA_ENABLED', '0') === '1',
  mfaRequiredRoles: env('MFA_REQUIRED_ROLES', 'hr').split(',').map((s) => s.trim()).filter(Boolean),
  tz: env('COMPANY_TZ', 'Asia/Kolkata'),
  company: 'Urban Habitat Private Limited',
  weekend: [0, 6], // Sunday, Saturday
  maxUploadBytes: 10 * 1024 * 1024,
};
export const tlsEnabled = !!(config.tlsKeyFile && config.tlsCertFile);
export const secureCookies = isProd || tlsEnabled || config.trustProxy;
