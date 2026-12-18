import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';

/* ---------- Field & file encryption at rest (AES-256-GCM) — A.8.24, A.8.11, A.5.34 ---------- */
export function encrypt(plain: string | null | undefined, aad = ''): string | null {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', config.dataKey, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
export function decrypt(blob: string | null | undefined, aad = ''): string {
  if (!blob) return '';
  try {
    const b = Buffer.from(blob.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', config.dataKey, b.subarray(0, 12));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return '[unreadable]'; }
}

export function storeFile(buf: Buffer): { path: string; sha256: string } {
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const name = crypto.randomUUID() + '.enc';
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', config.dataKey, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  fs.writeFileSync(path.join(config.filesDir, name), Buffer.concat([iv, c.getAuthTag(), ct]), { mode: 0o600 });
  return { path: name, sha256 };
}
export function readFile(name: string): Buffer {
  const safe = path.basename(name); // never trust stored path segments
  const b = fs.readFileSync(path.join(config.filesDir, safe));
  const d = crypto.createDecipheriv('aes-256-gcm', config.dataKey, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
/** Secure deletion (A.7.14 / A.8.10): overwrite with random bytes, then unlink. */
export function secureDeleteFile(name: string | null | undefined) {
  if (!name) return;
  const p = path.join(config.filesDir, path.basename(name));
  try {
    const size = fs.statSync(p).size;
    fs.writeFileSync(p, crypto.randomBytes(size));
    fs.unlinkSync(p);
  } catch { /* already gone */ }
}

/* ---------- Passwords (scrypt) ---------- */
export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
export function verifyPassword(pw: string, stored: string | null): boolean {
  if (!stored) { crypto.scryptSync(pw, 'x'.repeat(16), 64); return false; } // equalise timing
  const [, s, h] = stored.split('$');
  const calc = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const exp = Buffer.from(h, 'base64');
  return calc.length === exp.length && crypto.timingSafeEqual(calc, exp);
}

/* ---------- Tokens ---------- */
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');
export const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
export const hmac = (s: string) => crypto.createHmac('sha256', config.auditKey).update(s).digest('hex');

/* ---------- TOTP (RFC 6238, SHA-1, 6 digits, 30s) — MFA-ready auth, A.8.5 ---------- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf: Buffer): string {
  let bits = 0, val = 0, out = '';
  for (const byte of buf) { val = (val << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  let bits = 0, val = 0; const out: number[] = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(ch); if (i < 0) continue;
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));
export function totp(secret: string, atMs = Date.now()): string {
  const counter = Math.floor(atMs / 1000 / 30);
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(code % 1_000_000).padStart(6, '0');
}
export function verifyTotp(secret: string, code: string, atMs = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  for (const w of [-1, 0, 1]) if (safeEqual(totp(secret, atMs + w * 30000), code)) return true;
  return false;
}
export const totpUri = (secret: string, account: string) =>
  `otpauth://totp/${encodeURIComponent(config.company)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(config.company)}`;
