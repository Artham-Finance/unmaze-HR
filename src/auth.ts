import { Router, type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { config, secureCookies } from './config.ts';
import { all, get, run, tx } from './db.ts';
import { hashPassword, verifyPassword, randomToken, sha256, encrypt, decrypt, newTotpSecret, verifyTotp, totpUri } from './crypto.ts';
import { audit, SYSTEM } from './audit.ts';
import { iso, now } from './clock.ts';
import { render, flash, back, S, body } from './http.ts';
import { html, raw, form, input, button, table, fmtTs } from './views.ts';
import type { User, Sess } from './types.ts';

export const COOKIE = secureCookies ? '__Host-uh_sid' : 'uh_sid';

/* ---------- password policy (A.5.17, A.8.5) ---------- */
const COMMON = new Set(['password', 'password1', 'password123', 'qwerty123', 'welcome123', 'letmein123', 'admin123', 'iloveyou', 'changeme', 'urbanhabitat', 'abc12345', '123456789', 'qwertyuiop']);
export function checkPassword(pw: string, user?: { email: string; first_name: string; last_name: string }): string[] {
  const e: string[] = [];
  if (pw.length < config.passwordMinLength) e.push(`at least ${config.passwordMinLength} characters`);
  if (pw.length > 128) e.push('at most 128 characters');
  if (!/[a-z]/.test(pw)) e.push('a lowercase letter');
  if (!/[A-Z]/.test(pw)) e.push('an uppercase letter');
  if (!/\d/.test(pw)) e.push('a digit');
  if (!/[^A-Za-z0-9]/.test(pw)) e.push('a symbol');
  const lower = pw.toLowerCase();
  if (COMMON.has(lower) || [...COMMON].some((c) => c.length >= 8 && lower.includes(c))) e.push('not be a common password');
  if (user) {
    const parts = [user.email.split('@')[0], user.first_name, user.last_name].filter((x) => x.length >= 3).map((x) => x.toLowerCase());
    if (parts.some((p) => lower.includes(p))) e.push('not contain your name or email');
  }
  return e;
}
export function generateTempPassword(): string {
  const pick = (s: string) => s[crypto.randomInt(s.length)];
  const chars = [pick('ABCDEFGHJKLMNPQRSTUVWXYZ'), pick('abcdefghijkmnpqrstuvwxyz'), pick('23456789'), pick('!@#$%^&*-_=+')];
  const pool = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%^&*-_=+';
  while (chars.length < 16) chars.push(pick(pool));
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}
export function setPassword(empId: number, pw: string, temporary: boolean) {
  const h = hashPassword(pw);
  run('UPDATE employees SET pw_hash = ?, pw_changed_at = ?, must_change_pw = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?', h, iso(), temporary ? 1 : 0, empId);
  run('INSERT INTO password_history (employee_id, pw_hash, created_at) VALUES (?,?,?)', empId, h, iso());
}
export const revokeSessions = (empId: number, exceptHash?: string) =>
  run('DELETE FROM sessions WHERE employee_id = ? AND id_hash != ?', empId, exceptHash ?? '');
export const mfaRequired = (u: User) => config.mfaEnabled && config.mfaRequiredRoles.includes(u.role);
export const mfaOn = (u: User) => config.mfaEnabled && !!u.mfa_enabled;
const pwExpired = (u: User) => !!u.pw_changed_at && (now().getTime() - new Date(u.pw_changed_at).getTime()) / 86400000 > config.passwordMaxAgeDays;

/* ---------- sessions (A.8.5, A.8.1) ---------- */
function createSession(empId: number, req: Request, res: Response, mfaOk: boolean) {
  const token = randomToken(32);
  const t = now();
  run('INSERT INTO sessions (id_hash, employee_id, csrf, created_at, last_seen, expires_at, ip, user_agent, mfa_ok) VALUES (?,?,?,?,?,?,?,?,?)',
    sha256(token), empId, randomToken(24), t.toISOString(), t.toISOString(), new Date(t.getTime() + config.sessionAbsoluteHours * 3600e3).toISOString(), req.ip ?? null, S(req.get('user-agent'), 200), mfaOk);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: secureCookies, path: '/', maxAge: config.sessionAbsoluteHours * 3600e3 });
}
const readCookie = (req: Request, name: string) => {
  const m = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
};
export function loadSession(req: Request, _res: Response, next: NextFunction) {
  const token = readCookie(req, COOKIE);
  if (token) {
    const h = sha256(token);
    const s = get('SELECT * FROM sessions WHERE id_hash = ?', h);
    if (s) {
      const t = now().getTime();
      const idleOk = t - new Date(s.last_seen).getTime() < config.sessionIdleMin * 60e3;
      const absOk = t < new Date(s.expires_at).getTime();
      const u = get<User>('SELECT * FROM employees WHERE id = ?', s.employee_id);
      if (idleOk && absOk && u && u.is_active && u.status !== 'left') {
        run('UPDATE sessions SET last_seen = ? WHERE id_hash = ?', iso(), h);
        req.user = u; req.sess = s as unknown as Sess;
      } else {
        run('DELETE FROM sessions WHERE id_hash = ?', h);
        audit({ id: s.employee_id, label: u ? `${u.first_name} ${u.last_name} <${u.email}>` : `employee#${s.employee_id}`, ip: req.ip }, 'auth.session_ended', 'session', null, !idleOk ? 'idle timeout' : !absOk ? 'absolute timeout' : 'account inactive');
      }
    }
  }
  next();
}

/** Same-origin + CSRF token checks for every state-changing request (A.8.26). */
export function csrfGuard(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin'), site = req.get('sec-fetch-site');
  if (site && !['same-origin', 'none'].includes(site)) return res.status(403).send('Cross-site request blocked');
  if (origin && origin !== 'null') { try { if (new URL(origin).host !== req.get('host')) return res.status(403).send('Cross-origin request blocked'); } catch { return res.status(403).send('Bad origin'); } }
  else if (origin === 'null' && site !== 'same-origin') return res.status(403).send('Opaque origin blocked'); // browsers send Origin: null on some same-origin posts; Sec-Fetch-Site disambiguates
  if (req.path === '/login') return next(); // pre-auth form: protected by same-origin check + SameSite=Strict
  const tok = String(body(req)._csrf ?? req.get('x-csrf-token') ?? '');
  if (!req.sess || tok.length !== req.sess.csrf.length || !crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(req.sess.csrf))) {
    audit(req, 'security.csrf_rejected', 'route', req.method + ' ' + req.path);
    return res.status(403).send('Invalid or missing CSRF token. Reload the page and try again.');
  }
  next();
}

export function requireLogin(req: Request, res: Response, next: NextFunction) {
  if (req.path.startsWith('/static/') || req.path === '/login' || req.path === '/healthz') return next();
  const u = req.user, s = req.sess;
  if (!u || !s) return req.method === 'GET' ? res.redirect(303, '/login') : res.status(401).send('Sign in required');
  let need: string | null = null;
  if (mfaOn(u) && !s.mfa_ok) need = '/login/mfa';
  else if (u.must_change_pw || pwExpired(u)) need = '/account/password';
  else if (mfaRequired(u) && !mfaOn(u)) need = '/account/mfa';
  if (need && !(req.path === need || req.path.startsWith(need + '/') || req.path === '/logout')) return res.redirect(303, need);
  next();
}

/* ---------- login rate limit (A.8.5) ---------- */
const hits = new Map<string, number[]>();
function limited(ip: string) {
  const t = Date.now(); const arr = (hits.get(ip) ?? []).filter((x) => t - x < 60e3);
  arr.push(t); hits.set(ip, arr); return arr.length > 20;
}
export const resetRateLimit = () => hits.clear();

function lockCheck(u: User): boolean { return !!u.locked_until && new Date(u.locked_until).getTime() > now().getTime(); }
function registerFailure(u: User, req: Request, why: string) {
  const n = u.failed_attempts + 1;
  if (n >= config.maxFailedLogins) {
    run('UPDATE employees SET failed_attempts = 0, locked_until = ? WHERE id = ?', new Date(now().getTime() + config.lockoutMinutes * 60e3).toISOString(), u.id);
    audit(req, 'auth.account_locked', 'employee', u.id, `after ${n} failed ${why} attempts`);
  } else run('UPDATE employees SET failed_attempts = ? WHERE id = ?', n, u.id);
  audit({ id: u.id, label: `${u.first_name} ${u.last_name} <${u.email}>`, ip: req.ip }, 'auth.login_failed', 'employee', u.id, why);
}

export const authRouter = Router();

authRouter.get('/login', (req, res) => {
  if (req.user) return res.redirect(303, '/');
  res.send(render(req, 'Sign in', html`<div class="card narrow"><p class="muted">${config.company} · HR portal</p>
  ${form('', '/login', html`${input('email', 'Work email', '', { type: 'email', required: true, attrs: 'autocomplete="username"' })}${input('password', 'Password', '', { type: 'password', required: true, attrs: 'autocomplete="current-password"' })}${button('Sign in', 'primary')}`)}
  <p class="muted small">Authorised users only. Activity is logged and monitored.</p></div>`));
});
authRouter.post('/login', (req, res) => {
  const ip = req.ip ?? 'unknown';
  if (limited(ip)) { audit({ id: null, label: 'anonymous', ip }, 'auth.rate_limited'); return res.status(429).send('Too many attempts. Wait a minute and try again.'); }
  const b = body(req);
  const email = S(b.email, 200).toLowerCase(), pw = typeof b.password === 'string' ? b.password.slice(0, 200) : '';
  const u = get<User>('SELECT * FROM employees WHERE email = ?', email);
  const fail = (msg = 'Invalid email or password.') => res.status(401).send(render(req, 'Sign in', html`<div class="flash err">${msg}</div><div class="card narrow"><p><a href="/login">Try again</a></p></div>`));
  if (!u || !u.is_active || u.status === 'left') {
    verifyPassword(pw, null);
    audit({ id: null, label: 'anonymous', ip }, 'auth.login_failed', 'employee', null, 'unknown or inactive account');
    return fail();
  }
  if (lockCheck(u)) { audit({ id: u.id, label: u.email, ip }, 'auth.login_blocked_locked', 'employee', u.id); return fail('This account is temporarily locked. Try again later or ask HR.'); }
  if (!verifyPassword(pw, u.pw_hash)) { registerFailure(u, req, 'bad password'); return fail(); }
  run('UPDATE employees SET failed_attempts = 0, last_login_at = ? WHERE id = ?', iso(), u.id);
  const old = readCookie(req, COOKIE); if (old) run('DELETE FROM sessions WHERE id_hash = ?', sha256(old)); // rotate: no session fixation
  createSession(u.id, req, res, !mfaOn(u));
  audit({ id: u.id, label: `${u.first_name} ${u.last_name} <${u.email}>`, ip }, 'auth.login', 'employee', u.id, mfaOn(u) ? 'password ok, MFA pending' : 'password ok');
  res.redirect(303, '/');
});

authRouter.use(['/login/mfa', '/account/mfa'], (req, res, next) => (config.mfaEnabled ? next() : res.redirect(303, '/')));

authRouter.get('/login/mfa', (req, res) => {
  res.send(render(req, 'Two-step verification', html`<div class="card narrow"><p>Enter the 6-digit code from your authenticator app, or a recovery code.</p>
  ${form(req.sess!.csrf, '/login/mfa', html`${input('code', 'Code', '', { required: true, attrs: 'inputmode="numeric" autocomplete="one-time-code" autofocus' })}${button('Verify', 'primary')}`)}</div>`));
});
authRouter.post('/login/mfa', (req, res) => {
  const u = req.user!; const code = S(body(req).code, 30).replace(/\s/g, '');
  if (lockCheck(u)) return res.status(423).send('Account locked. Try later.');
  const secret = decrypt(u.mfa_secret_enc, 'mfa');
  let ok = verifyTotp(secret, code);
  if (!ok && code.length >= 8) { // recovery code (single use)
    const rc = get('SELECT id FROM recovery_codes WHERE employee_id = ? AND code_hash = ? AND used_at IS NULL', u.id, sha256(code.toUpperCase()));
    if (rc) { run('UPDATE recovery_codes SET used_at = ? WHERE id = ?', iso(), rc.id); ok = true; audit(req, 'auth.mfa_recovery_code_used', 'employee', u.id); }
  }
  if (!ok) {
    registerFailure(u, req, 'bad MFA code');
    const again = get<User>('SELECT * FROM employees WHERE id = ?', u.id)!;
    if (lockCheck(again)) { run('DELETE FROM sessions WHERE id_hash = ?', req.sess!.id_hash); return res.redirect(303, '/login'); }
    flash(req, 'Invalid code.', 'err'); return res.redirect(303, '/login/mfa');
  }
  run('UPDATE sessions SET mfa_ok = 1 WHERE id_hash = ?', req.sess!.id_hash);
  run('UPDATE employees SET failed_attempts = 0 WHERE id = ?', u.id);
  audit(req, 'auth.mfa_ok', 'employee', u.id);
  res.redirect(303, '/');
});

authRouter.post('/logout', (req, res) => {
  if (req.sess) { run('DELETE FROM sessions WHERE id_hash = ?', req.sess.id_hash); audit(req, 'auth.logout', 'employee', req.user!.id); }
  res.clearCookie(COOKIE, { path: '/' });
  res.redirect(303, '/login');
});

/* ---------- account: password + MFA ---------- */
authRouter.get('/account', (req, res) => {
  const u = req.user!;
  const sessions = all('SELECT created_at, last_seen, ip, user_agent, id_hash FROM sessions WHERE employee_id = ? ORDER BY last_seen DESC', u.id);
  res.send(render(req, 'My account', html`
  <div class="card"><h2>Security</h2><dl class="kv"><dt>Email</dt><dd>${u.email}</dd><dt>Role</dt><dd>${u.role}</dd><dt>Password last changed</dt><dd>${fmtTs(u.pw_changed_at)}</dd>${config.mfaEnabled ? html`<dt>Two-step verification</dt><dd>${u.mfa_enabled ? 'Enabled' : 'Not enabled'}${mfaRequired(u) ? ' (required for your role)' : ''}</dd>` : ''}</dl>
  <p><a class="btn" href="/account/password">Change password</a> ${config.mfaEnabled ? html`<a class="btn" href="/account/mfa">${u.mfa_enabled ? 'Manage' : 'Set up'} two-step verification</a>` : ''}</p></div>
  <div class="card"><h2>Active sessions</h2>${table(['Started', 'Last seen', 'IP', 'Browser', ''], sessions.map((s) => [fmtTs(s.created_at), fmtTs(s.last_seen), s.ip, String(s.user_agent ?? '').slice(0, 60), s.id_hash === req.sess!.id_hash ? 'this session' : ''] ))}
  ${form(req.sess!.csrf, '/account/sessions/revoke', button('Sign out all other sessions'))}</div>`, { classification: 'Confidential' }));
});
authRouter.post('/account/sessions/revoke', (req, res) => {
  const r = revokeSessions(req.user!.id, req.sess!.id_hash); audit(req, 'auth.sessions_revoked', 'employee', req.user!.id, `${r.changes} sessions`);
  back(req, res, '/account', 'Other sessions signed out.');
});

authRouter.get('/account/password', (req, res) => {
  const u = req.user!;
  res.send(render(req, 'Change password', html`<div class="card narrow">${u.must_change_pw ? html`<p class="flash err">You must set a new password before continuing.</p>` : ''}
  <p class="muted small">Policy: ${config.passwordMinLength}+ characters with upper-case, lower-case, digit and symbol; not a common password; must not contain your name or email; cannot reuse your last ${config.passwordHistory} passwords; expires every ${config.passwordMaxAgeDays} days.</p>
  ${form(req.sess!.csrf, '/account/password', html`${input('current', 'Current password', '', { type: 'password', required: true, attrs: 'autocomplete="current-password"' })}${input('next', 'New password', '', { type: 'password', required: true, attrs: 'autocomplete="new-password"' })}${input('confirm', 'Confirm new password', '', { type: 'password', required: true, attrs: 'autocomplete="new-password"' })}${button('Change password', 'primary')}`)}</div>`, { classification: 'Confidential' }));
});
authRouter.post('/account/password', (req, res) => {
  const u = req.user!; const b = body(req);
  const cur = String(b.current ?? ''), next = String(b.next ?? ''), conf = String(b.confirm ?? '');
  const bad = (m: string) => back(req, res, '/account/password', m, 'err');
  if (!verifyPassword(cur, u.pw_hash)) { audit(req, 'auth.password_change_failed', 'employee', u.id, 'wrong current password'); return bad('Current password is incorrect.'); }
  if (next !== conf) return bad('New password and confirmation do not match.');
  const errs = checkPassword(next, u);
  if (errs.length) return bad('New password must have: ' + errs.join(', ') + '.');
  const hist = all<{ pw_hash: string }>('SELECT pw_hash FROM password_history WHERE employee_id = ? ORDER BY id DESC LIMIT ?', u.id, config.passwordHistory);
  if (hist.some((h) => verifyPassword(next, h.pw_hash))) return bad(`You cannot reuse any of your last ${config.passwordHistory} passwords.`);
  tx(() => { setPassword(u.id, next, false); revokeSessions(u.id, req.sess!.id_hash); });
  audit(req, 'auth.password_changed', 'employee', u.id);
  back(req, res, '/', 'Password changed. Other sessions were signed out.');
});

authRouter.get('/account/mfa', async (req, res) => {
  const u = req.user!;
  if (u.mfa_enabled) {
    const left = get<{ n: number }>('SELECT COUNT(*) n FROM recovery_codes WHERE employee_id = ? AND used_at IS NULL', u.id)!.n;
    return res.send(render(req, 'Two-step verification', html`<div class="card narrow"><p>Two-step verification is <b>enabled</b>. Unused recovery codes: ${left}.</p>
    ${mfaRequired(u) ? html`<p class="muted">Required for your role, so it cannot be turned off. If you lose your device, HR can reset it after verifying your identity.</p>` : form(req.sess!.csrf, '/account/mfa/disable', html`${input('current', 'Confirm with your password', '', { type: 'password', required: true })}${button('Turn off', 'danger')}`)}</div>`, { classification: 'Confidential' }));
  }
  const secret = newTotpSecret();
  run('UPDATE employees SET mfa_secret_enc = ? WHERE id = ?', encrypt(secret, 'mfa'), u.id);
  const svg = await QRCode.toString(totpUri(secret, u.email), { type: 'svg', margin: 1, width: 200 });
  res.send(render(req, 'Set up two-step verification', html`<div class="card narrow"><ol><li>Scan the QR code with an authenticator app (or enter the key manually).</li><li>Enter the 6-digit code to confirm.</li></ol>
  <div class="qr">${raw(svg)}</div><p>Manual key: <code>${secret}</code></p>
  ${form(req.sess!.csrf, '/account/mfa/enable', html`${input('code', '6-digit code', '', { required: true, attrs: 'inputmode="numeric" autocomplete="one-time-code"' })}${button('Enable', 'primary')}`)}</div>`, { classification: 'Confidential' }));
});
authRouter.post('/account/mfa/enable', (req, res) => {
  const u = get<User>('SELECT * FROM employees WHERE id = ?', req.user!.id)!;
  const secret = decrypt(u.mfa_secret_enc, 'mfa');
  if (!secret || !verifyTotp(secret, S(body(req).code, 10))) return back(req, res, '/account/mfa', 'That code is not valid. Try again with the current code.', 'err');
  const codes = Array.from({ length: 8 }, () => randomToken(6).toUpperCase().replace(/[-_]/g, 'X'));
  tx(() => {
    run('UPDATE employees SET mfa_enabled = 1 WHERE id = ?', u.id);
    run('DELETE FROM recovery_codes WHERE employee_id = ?', u.id);
    for (const c of codes) run('INSERT INTO recovery_codes (employee_id, code_hash) VALUES (?,?)', u.id, sha256(c));
    run('UPDATE sessions SET mfa_ok = 1 WHERE id_hash = ?', req.sess!.id_hash);
  });
  audit(req, 'auth.mfa_enabled', 'employee', u.id);
  res.send(render(req, 'Two-step verification enabled', html`<div class="card narrow"><p><b>Save these recovery codes now.</b> Each works once; they will not be shown again.</p><pre>${codes.join('\n')}</pre><p><a class="btn primary" href="/">Continue</a></p></div>`, { classification: 'Confidential' }));
});
authRouter.post('/account/mfa/disable', (req, res) => {
  const u = req.user!;
  if (mfaRequired(u)) return back(req, res, '/account/mfa', 'Two-step verification is required for your role.', 'err');
  if (!verifyPassword(String(body(req).current ?? ''), u.pw_hash)) return back(req, res, '/account/mfa', 'Password incorrect.', 'err');
  run('UPDATE employees SET mfa_enabled = 0, mfa_secret_enc = NULL WHERE id = ?', u.id); run('DELETE FROM recovery_codes WHERE employee_id = ?', u.id);
  audit(req, 'auth.mfa_disabled', 'employee', u.id);
  back(req, res, '/account', 'Two-step verification turned off.');
});
export { SYSTEM };
