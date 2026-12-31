// End-to-end tests: real HTTP against the real app on a temporary database. Fictional data only.
import { describe, it, before, after } from 'node:test';
import ExcelJS from 'exceljs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'artham-test-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';
process.env.MFA_ENABLED = '1'; // two-step verification is off by default; the tests cover it switched on

const dbm = await import('../src/db.ts'); const { openDb, all, get, run } = dbm;
const { buildApp } = await import('../src/app.ts');
const { seed, DEMO_PASSWORD } = await import('../src/seed.ts');
const { resetRateLimit } = await import('../src/auth.ts');
const { totp } = await import('../src/crypto.ts');
const { verifyAuditChain } = await import('../src/audit.ts');
const { setNow, today, addDays, now } = await import('../src/clock.ts');
const { isWorkingDay, processLeavers } = await import('../src/lib.ts');
const { runRetention } = await import('../src/retention.ts');
const { ANNEX_A } = await import('../src/isms/annexA.ts');

openDb();
seed();

let server: http.Server; let base = '';
before(async () => { server = http.createServer(buildApp()); await new Promise<void>((r) => server.listen(0, r)); base = `http://127.0.0.1:${(server.address() as any).port}`; });
after(() => { server.close(); setNow(null); try { dbm.db.close(); fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp dir cleanup is best-effort on Windows */ } });

const EMAIL = (n: string) => `${n}@urbanhabitat.test`;
const HR_SECRET: Record<string, string> = { priya: 'JBSWY3DPEHPK3PXP', karthik: 'KRSXG5CTMVRXEZLU' };
const nextWork = (n: number) => { let d = addDays(today(), n); while (!isWorkingDay(d)) d = addDays(d, 1); return d; };
const id = (email: string) => get<{ id: number }>('SELECT id FROM employees WHERE email = ?', EMAIL(email))!.id;
const fmtDateRx = (d: string) => { const [y, m, dd] = d.split('-'); return `${dd} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(m) - 1]} ${y}`; }; // the on-screen date format
const actions = (a: string) => all<{ detail: string; actor_label: string }>('SELECT * FROM audit_log WHERE action = ?', a);

class Client {
  cookie = ''; csrf = '';
  async req(method: string, p: string, form?: Record<string, string | string[]>, extra: { origin?: string; multipart?: FormData; noCsrf?: boolean; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { cookie: this.cookie };
    let body: BodyInit | undefined;
    if (method === 'POST') {
      if (extra.multipart) { if (!extra.noCsrf) extra.multipart.append('_csrf', this.csrf); body = extra.multipart; }
      else { const u = new URLSearchParams(); for (const [k, v] of Object.entries(form ?? {})) for (const x of ([] as string[]).concat(v)) u.append(k, x); if (!extra.noCsrf) u.set('_csrf', this.csrf); body = u.toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
      if (extra.origin) headers.origin = extra.origin;
    }
    Object.assign(headers, extra.headers ?? {});
    const r = await fetch(base + p, { method, headers, body, redirect: 'manual' });
    const sc = r.headers.getSetCookie?.() ?? []; for (const c of sc) { const [kv] = c.split(';'); const [k] = kv.split('='); this.cookie = this.cookie.split('; ').filter((x) => x && !x.startsWith(k + '=')).concat(kv).join('; '); }
    const text = await r.text(); const m = /name="_csrf" value="([^"]+)"/.exec(text); if (m) this.csrf = m[1];
    return { status: r.status, loc: r.headers.get('location') ?? '', text, headers: r.headers };
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, f: Record<string, string | string[]> = {}) { return this.req('POST', p, f); }
  /** follow a redirect and return the final page */
  async follow(r: { loc: string }) { return this.get(r.loc); }
}
async function login(name: string, pw = DEMO_PASSWORD): Promise<Client> {
  resetRateLimit(); const c = new Client();
  let r = await c.req('POST', '/login', { email: EMAIL(name), password: pw }, { noCsrf: true });
  assert.equal(r.status, 303, `login ${name}: ${r.text.slice(0, 200)}`);
  r = await c.get('/');
  if (r.status === 303 && r.loc === '/login/mfa') { r = await c.get('/login/mfa'); const p = await c.post('/login/mfa', { code: totp(HR_SECRET[name.split('.')[0]]) }); assert.equal(p.status, 303); r = await c.get('/'); }
  assert.equal(r.status, 200, `home for ${name}: ${r.status} ${r.loc}`);
  return c;
}

describe('Authentication & session policy', () => {
  it('rejects wrong password with a generic message and logs it', async () => {
    resetRateLimit(); const c = new Client();
    const r = await c.req('POST', '/login', { email: EMAIL('rohan.mehta'), password: 'wrong-password' }, { noCsrf: true });
    assert.equal(r.status, 401); assert.match(r.text, /Invalid email or password/);
    assert.ok(actions('auth.login_failed').length >= 1);
  });
  it('does not reveal whether an account exists', async () => {
    resetRateLimit(); const c = new Client();
    const r = await c.req('POST', '/login', { email: 'nobody@urbanhabitat.test', password: 'x' }, { noCsrf: true });
    assert.equal(r.status, 401); assert.match(r.text, /Invalid email or password/);
  });
  it('locks the account after 5 failures, then HR can unlock it', async () => {
    resetRateLimit(); const c = new Client();
    for (let i = 0; i < 5; i++) await c.req('POST', '/login', { email: EMAIL('imran.sheikh'), password: 'bad' + i }, { noCsrf: true });
    const locked = await c.req('POST', '/login', { email: EMAIL('imran.sheikh'), password: DEMO_PASSWORD }, { noCsrf: true });
    assert.equal(locked.status, 401); assert.match(locked.text, /locked/);
    assert.equal(actions('auth.account_locked').length, 1);
    const hr = await login('priya.raman'); const unlock = await hr.post(`/directory/${id('imran.sheikh')}/unlock`); assert.equal(unlock.status, 303);
    const ok = await login('imran.sheikh'); assert.ok(ok);
  });
  it('requires MFA for HR; a wrong code is refused', async () => {
    resetRateLimit(); const c = new Client();
    await c.req('POST', '/login', { email: EMAIL('priya.raman'), password: DEMO_PASSWORD }, { noCsrf: true });
    const home = await c.get('/'); assert.equal(home.loc, '/login/mfa');
    await c.get('/login/mfa'); const bad = await c.post('/login/mfa', { code: '000000' }); assert.equal(bad.status, 303);
    const still = await c.get('/directory'); assert.equal(still.loc, '/login/mfa', 'must stay gated');
    const good = await c.post('/login/mfa', { code: totp(HR_SECRET.priya) }); assert.equal(good.status, 303);
    assert.equal((await c.get('/isms')).status, 200);
  });
  it('forces a password change for temporary passwords and enforces the policy and history', async () => {
    resetRateLimit(); const c = new Client();
    await c.req('POST', '/login', { email: EMAIL('aditi.sharma'), password: DEMO_PASSWORD }, { noCsrf: true });
    const gated = await c.get('/leave'); assert.equal(gated.loc, '/account/password');
    await c.get('/account/password');
    const weak = await c.post('/account/password', { current: DEMO_PASSWORD, next: 'short', confirm: 'short' });
    assert.match((await c.follow(weak)).text, /at least 12 characters/);
    const nameInPw = await c.post('/account/password', { current: DEMO_PASSWORD, next: 'Aditi#Strong2026!', confirm: 'Aditi#Strong2026!' });
    assert.match((await c.follow(nameInPw)).text, /not contain your name/);
    const reuse = await c.post('/account/password', { current: DEMO_PASSWORD, next: DEMO_PASSWORD, confirm: DEMO_PASSWORD });
    assert.match((await c.follow(reuse)).text, /cannot reuse/);
    const okp = await c.post('/account/password', { current: DEMO_PASSWORD, next: 'Brand#New-Pass-77!', confirm: 'Brand#New-Pass-77!' });
    assert.match((await c.follow(okp)).text, /Password changed/);
    assert.equal((await c.get('/leave')).status, 200);
    assert.ok(get('SELECT 1 FROM audit_log WHERE action = \'auth.password_changed\''));
  });
  it('ends sessions after the idle timeout', async () => {
    const c = await login('neha.gupta'); setNow(new Date(now().getTime() + 16 * 60e3));
    const r = await c.get('/leave'); setNow(null);
    assert.equal(r.loc, '/login');
    assert.ok(actions('auth.session_ended').some((a) => /idle/.test(a.detail)));
  });
  it('rejects state-changing requests without a CSRF token or from another origin', async () => {
    const c = await login('rohan.mehta');
    const noTok = await c.req('POST', '/attendance/check-in', {}, { noCsrf: true }); assert.equal(noTok.status, 403);
    const cross = await c.req('POST', '/attendance/check-in', {}, { origin: 'http://evil.example' }); assert.equal(cross.status, 403);
    assert.ok(actions('security.csrf_rejected').length >= 1);
    // browsers send "Origin: null" on same-origin form posts when the referrer is suppressed: allowed only with Sec-Fetch-Site: same-origin
    assert.equal((await c.req('POST', '/attendance/check-in', {}, { origin: 'null' })).status, 403);
    assert.equal((await c.req('POST', '/attendance/check-in', {}, { origin: 'null', headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    run('DELETE FROM attendance WHERE employee_id = ? AND date = ?', id('rohan.mehta'), today());
    assert.equal((await c.req('POST', '/attendance/check-in', {}, { origin: 'null', headers: { 'sec-fetch-site': 'same-origin' } })).status, 303);
  });
  it('sets hardened headers and an HttpOnly SameSite=Strict cookie', async () => {
    resetRateLimit(); const c = new Client();
    const r = await c.req('POST', '/login', { email: EMAIL('rohan.mehta'), password: DEMO_PASSWORD }, { noCsrf: true });
    const sc = r.headers.getSetCookie().join(';'); assert.match(sc, /HttpOnly/i); assert.match(sc, /SameSite=Strict/i);
    const p = await c.get('/'); assert.match(p.headers.get('content-security-policy')!, /default-src 'self'/); assert.equal(p.headers.get('x-content-type-options'), 'nosniff'); assert.equal(p.headers.get('x-frame-options'), 'DENY');
  });
});

describe('Role-based access control (least privilege)', () => {
  it('blocks employees from HR and ISMS administration, and logs the attempts', async () => {
    const c = await login('rohan.mehta');
    for (const p of ['/isms', '/isms/audit-log', '/isms/risks', '/directory/new', '/leave/admin', '/onboarding/templates', '/isms/retention', '/appraisals/cycles/1']) assert.equal((await c.get(p)).status, 403, p);
    assert.ok(actions('access.denied').length >= 8);
  });
  it('blocks employees from performing HR actions via POST', async () => {
    const c = await login('rohan.mehta'); await c.get('/');
    assert.equal((await c.post('/holidays', { date: '2031-01-01', name: 'x', kind: 'national' })).status, 403);
    assert.equal((await c.post(`/directory/${id('sneha.pillai')}/employment`, { designation: 'x', department: 'y', role: 'hr' })).status, 403);
    assert.equal(get('SELECT role FROM employees WHERE id = ?', id('sneha.pillai'))!.role, 'employee');
  });
  it('lets managers see only their own team', async () => {
    const c = await login('anand.krishnan');
    assert.equal((await c.get(`/attendance?emp=${id('rohan.mehta')}`)).status, 200);
    assert.equal((await c.get(`/attendance?emp=${id('lakshmi.venkat')}`)).status, 403);
    assert.equal((await c.get('/isms')).status, 403);
  });
  it('shows personal data only to the employee and HR, and logs HR access', async () => {
    const phone = (await import('../src/lib.ts')).personal(get('SELECT * FROM employees WHERE id = ?', id('rohan.mehta'))!).phone; assert.ok(phone);
    const emp = await login('sneha.pillai'); assert.ok(!(await emp.get(`/directory/${id('rohan.mehta')}`)).text.includes(phone), 'colleague must not see phone');
    const mgr = await login('anand.krishnan'); assert.ok(!(await mgr.get(`/directory/${id('rohan.mehta')}`)).text.includes(phone), 'manager must not see phone');
    const self = await login('rohan.mehta'); assert.ok((await self.get(`/directory/${id('rohan.mehta')}`)).text.includes(phone));
    const hr = await login('priya.raman'); const before = actions('employee.personal_viewed').length;
    assert.ok((await hr.get(`/directory/${id('rohan.mehta')}`)).text.includes(phone)); assert.equal(actions('employee.personal_viewed').length, before + 1);
  });
});

describe('Leave management', () => {
  // Past/current-year dates keep the tests independent of when they run (entitlements exist for the current year only).
  const sameYearFree = (empId: number, span: number) => {
    const yr = today().slice(0, 4); let d = addDays(today(), -14);
    for (let guard = 0; guard < 40; guard++, d = addDays(d, 1)) {
      if (d.slice(0, 4) !== yr || !isWorkingDay(d)) continue; const end = addDays(d, span - 1);
      if (end > today() || end.slice(0, 4) !== yr || !isWorkingDay(end)) continue;
      if (!get("SELECT 1 FROM leave_requests WHERE employee_id = ? AND status IN ('pending','approved') AND start_date <= ? AND end_date >= ?", empId, end, d)) return [d, end] as const;
    }
    throw new Error('no free window');
  };
  it('applies, validates, approves and updates balances', async () => {
    const L = await import('../src/routes/leave.ts'); const rohan = await login('rohan.mehta'); const rid = id('rohan.mehta');
    const cl = get<{ id: number }>("SELECT id FROM leave_types WHERE code='CL'")!.id; const [d1, d2] = sameYearFree(rid, 2); const yr = Number(d1.slice(0, 4));
    const before = L.balance(rid, cl, yr);
    assert.match((await rohan.follow(await rohan.post('/leave/apply', { leave_type_id: String(cl), start_date: d2, end_date: d1 }))).text, /End date is before/);
    let we = addDays(today(), -1); while (isWorkingDay(we)) we = addDays(we, -1);
    assert.match((await rohan.follow(await rohan.post('/leave/apply', { leave_type_id: String(cl), start_date: we, end_date: we }))).text, /no working days/);
    assert.match((await rohan.follow(await rohan.post('/leave/apply', { leave_type_id: String(cl), start_date: d1, end_date: d2, reason: 'Test leave' }))).text, /Request submitted/);
    const req = get('SELECT * FROM leave_requests WHERE employee_id = ? AND start_date = ?', rid, d1)!; assert.equal(req.status, 'pending'); assert.equal(req.days, 2);
    assert.match((await rohan.follow(await rohan.post('/leave/apply', { leave_type_id: String(cl), start_date: d1, end_date: d1 }))).text, /overlapping/);
    assert.equal(L.balance(rid, cl, yr).pending, before.pending + 2);
    assert.equal((await rohan.post(`/leave/${req.id}/decide`, { decision: 'approve' })).status, 403, 'requester cannot approve own leave');
    assert.equal((await (await login('divya.nair')).post(`/leave/${req.id}/decide`, { decision: 'approve' })).status, 403, 'non-manager cannot approve');
    const mgr = await login('anand.krishnan'); assert.match((await mgr.get('/leave')).text, /Awaiting my approval/);
    assert.match((await mgr.follow(await mgr.post(`/leave/${req.id}/decide`, { decision: 'reject' }))).text, /reason when rejecting/);
    assert.match((await mgr.follow(await mgr.post(`/leave/${req.id}/decide`, { decision: 'approve' }))).text, /Leave approved/);
    const after = L.balance(rid, cl, yr); assert.equal(after.used, before.used + 2); assert.equal(after.pending, before.pending);
    assert.ok(actions('leave.approved').length >= 1);
    // a second request can be cancelled while pending and restores the balance
    const [e1] = sameYearFree(rid, 1); await rohan.post('/leave/apply', { leave_type_id: String(cl), start_date: e1, end_date: e1 });
    const r2 = get('SELECT * FROM leave_requests WHERE employee_id = ? AND start_date = ? AND status = \'pending\'', rid, e1)!; assert.equal(L.balance(rid, cl, yr).pending, before.pending + 1);
    await rohan.post(`/leave/${r2.id}/cancel`); assert.equal(get('SELECT status FROM leave_requests WHERE id = ?', r2.id)!.status, 'cancelled'); assert.equal(L.balance(rid, cl, yr).pending, before.pending);
  });
  it('refuses requests beyond the balance', async () => {
    const c = await login('arjun.das'); const sl = get<{ id: number }>("SELECT id FROM leave_types WHERE code='SL'")!.id; const [s, e] = sameYearFree(id('arjun.das'), 1);
    let end = addDays(s, 13); if (end > today()) end = today();
    const r = await c.post('/leave/apply', { leave_type_id: String(sl), start_date: s, end_date: end }); assert.match((await c.follow(r)).text, /Insufficient|already have|span/); void e;
  });
  it('HR manages the holiday calendar; holidays are excluded from leave days', async () => {
    const hr = await login('priya.raman'); const d = `${today().slice(0, 4)}-12-30`; if (!get('SELECT 1 FROM holidays WHERE date = ?', d)) await hr.post('/holidays', { date: d, name: 'Test Holiday', kind: 'company' });
    assert.match((await hr.get('/holidays')).text, /Test Holiday|Christmas/); assert.equal(isWorkingDay(d), false);
  });
  it('HR can export leave data; employees cannot', async () => {
    assert.equal((await (await login('rohan.mehta')).get('/leave/export.csv')).status, 403);
    const r = await (await login('priya.raman')).get('/leave/export.csv'); assert.equal(r.status, 200); assert.match(r.text, /^Code,First name/);
    assert.ok(actions('report.exported').length >= 1);
  });
});

describe('Attendance', () => {
  it('check-in / check-out once a day and a monthly view', async () => {
    const c = await login('vikram.rao'); const t = today();
    run('DELETE FROM attendance WHERE employee_id = ? AND date = ?', id('vikram.rao'), t);
    assert.match((await c.follow(await c.post('/attendance/check-in'))).text, /Checked in/);
    assert.match((await c.follow(await c.post('/attendance/check-in'))).text, /already checked in/);
    await c.post('/attendance/check-out'); const rec = get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', id('vikram.rao'), t)!; assert.ok(rec.check_in && rec.check_out);
    const view = await c.get('/attendance'); assert.equal(view.status, 200); assert.match(view.text, new RegExp(rec.check_in));
  });
  it('regularisation: request → manager approves → attendance updated; others cannot approve', async () => {
    const c = await login('arjun.das'); let d = addDays(today(), -5); while (!isWorkingDay(d)) d = addDays(d, -1);
    run('DELETE FROM attendance WHERE employee_id = ? AND date = ?', id('arjun.das'), d);
    assert.match((await c.follow(await c.post('/attendance/regularise', { date: d, check_in: '09:40', check_out: '18:10', reason: 'Forgot to check in' }))).text, /Regularisation requested/);
    const g = get('SELECT * FROM regularisations WHERE employee_id = ? AND date = ?', id('arjun.das'), d)!;
    assert.equal((await (await login('divya.nair')).post(`/attendance/regularise/${g.id}/decide`, { decision: 'approve' })).status, 403);
    const m = await login('anand.krishnan'); assert.match((await m.follow(await m.post(`/attendance/regularise/${g.id}/decide`, { decision: 'approve' }))).text, /Approved/);
    const rec = get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', id('arjun.das'), d)!; assert.equal(rec.check_in, '09:40'); assert.equal(rec.source, 'regularised');
    const future = await c.post('/attendance/regularise', { date: addDays(today(), 2), check_in: '09:00', check_out: '17:00', reason: 'x' }); assert.match((await c.follow(future)).text, /not in the future|within the last/);
  });
});

describe('Directory, org chart and joiner-mover-leaver', () => {
  it('searches and filters the directory', async () => {
    const c = await login('rohan.mehta'); const r = await c.get('/directory?q=lakshmi'); assert.match(r.text, /Lakshmi Venkat/); assert.ok(!/Neha Gupta/.test(r.text));
    assert.match((await c.get('/directory?dept=Finance%20%26%20Operations')).text, /Vikram Rao/);
    assert.ok(!/Ravi Kumar/.test((await c.get('/directory')).text), 'leavers hidden from non-HR');
    const org = await c.get('/org'); assert.equal(org.status, 200); assert.match(org.text, /Revision history/);
  });
  it('rejects reporting-line loops and self role changes; raises a mover event on change', async () => {
    const hr = await login('priya.raman');
    const loop = await hr.post(`/directory/${id('anand.krishnan')}/employment`, { designation: 'Head, Advisory', department: 'Advisory', location: 'Chennai', employment_type: 'Full-time', manager_id: String(id('rohan.mehta')), role: 'manager' });
    assert.match((await hr.follow(loop)).text, /reporting loop/);
    const self = await hr.post(`/directory/${id('priya.raman')}/employment`, { designation: 'HR Manager', department: 'People & Culture', manager_id: String(id('meera.iyer')), role: 'manager' });
    assert.match((await hr.follow(self)).text, /cannot change your own role/);
    const before = get<{ n: number }>("SELECT COUNT(*) n FROM jml_events WHERE kind = 'mover'")!.n;
    await hr.post(`/directory/${id('arjun.das')}/employment`, { designation: 'Senior Analyst', department: 'Advisory', location: 'Chennai', employment_type: 'Full-time', manager_id: String(id('anand.krishnan')), role: 'employee' });
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jml_events WHERE kind = 'mover'")!.n, before + 1);
    run("UPDATE employees SET designation = 'Analyst' WHERE id = ?", id('arjun.das'));
  });
  it('joiner: HR creates an employee, onboarding tasks are assigned to the right owners, and completion closes the case', async () => {
    const hr = await login('priya.raman'); const tpl = get<{ id: number }>("SELECT id FROM checklist_templates WHERE kind='onboarding'")!.id;
    const created = await hr.post('/directory', { first_name: 'Tara', last_name: 'Menon', email: 'tara.menon@urbanhabitat.test', designation: 'Analyst', department: 'Advisory', location: 'Chennai', employment_type: 'Full-time', join_date: today(), manager_id: String(id('anand.krishnan')), role: 'employee', template_id: String(tpl), sign_in: '1' });
    assert.equal(created.status, 200); const tmpPw = /<code>([^<]+)<\/code>/.exec(created.text)![1].replace(/&amp;/g, '&'); assert.ok(tmpPw.length >= 16);
    const tid = id('tara.menon'); const kase = get('SELECT * FROM checklist_cases WHERE employee_id = ?', tid)!;
    const tasks = all('SELECT * FROM checklist_tasks WHERE case_id = ?', kase.id); assert.ok(tasks.length >= 10);
    assert.ok(tasks.filter((t) => t.owner_role === 'Employee').every((t) => t.assignee_id === tid)); assert.ok(tasks.filter((t) => t.owner_role === 'Manager').every((t) => t.assignee_id === id('anand.krishnan')));
    assert.ok(get('SELECT 1 FROM jml_events WHERE employee_id = ? AND kind = \'joiner\'', tid));
    // temporary password must be changed first
    resetRateLimit(); const c = new Client(); await c.req('POST', '/login', { email: 'tara.menon@urbanhabitat.test', password: tmpPw }, { noCsrf: true }); assert.equal((await c.get('/leave')).loc, '/account/password');
    // another employee cannot complete Tara's task, HR can complete everything
    const other = await login('rohan.mehta'); const mine = tasks.find((t) => t.owner_role === 'Employee')!; assert.equal((await other.post(`/onboarding/tasks/${mine.id}/complete`)).status, 403);
    for (const t of tasks) await hr.post(`/onboarding/tasks/${t.id}/${t.required ? 'complete' : 'skip'}`, { note: 'ok' });
    assert.equal(get('SELECT status FROM checklist_cases WHERE id = ?', kase.id)!.status, 'complete');
  });
  it('leaver: offboarding checklist, then revoking access ends sessions and blocks sign-in', async () => {
    const hr = await login('priya.raman'); const off = get<{ id: number }>("SELECT id FROM checklist_templates WHERE kind='offboarding'")!.id; const victim = await login('imran.sheikh'); assert.equal((await victim.get('/leave')).status, 200);
    const r = await hr.post(`/directory/${id('imran.sheikh')}/offboard`, { last_working_day: addDays(today(), 7), template_id: String(off) }); assert.equal(r.status, 303);
    assert.equal(get('SELECT status FROM employees WHERE id = ?', id('imran.sheikh'))!.status, 'notice');
    assert.ok(get('SELECT 1 FROM checklist_cases WHERE employee_id = ? AND kind = \'offboarding\'', id('imran.sheikh')));
    assert.match((await hr.follow(await hr.post(`/directory/${id('imran.sheikh')}/deactivate`))).text, /Access revoked/);
    assert.equal((await victim.get('/leave')).loc, '/login', 'existing session must be dead');
    resetRateLimit(); const c = new Client(); assert.equal((await c.req('POST', '/login', { email: EMAIL('imran.sheikh'), password: DEMO_PASSWORD }, { noCsrf: true })).status, 401);
    assert.ok(get('SELECT 1 FROM jml_events WHERE employee_id = ? AND kind = \'leaver\'', id('imran.sheikh')));
  });
  it('automatically deactivates leavers after their last working day', async () => {
    const pid = id('vikram.rao'); run("UPDATE employees SET status='notice', last_working_day = ? WHERE id = ?", addDays(today(), -1), pid);
    assert.ok(processLeavers() >= 1); assert.equal(get('SELECT is_active FROM employees WHERE id = ?', pid)!.is_active, 0);
  });
});

describe('Performance appraisal', () => {
  it('runs a cycle: self-review → manager review → calibration → release → acknowledgement', async () => {
    const hr = await login('priya.raman'); const hr2 = await login('karthik.subramanian');
    await hr.post('/appraisals/cycles', { name: 'Test cycle', period_start: '2026-04-01', period_end: '2026-09-30' });
    const cyc = get('SELECT * FROM appraisal_cycles WHERE name = ?', 'Test cycle')!; await hr.post(`/appraisals/cycles/${cyc.id}/advance`); // → self
    const lakshmi = await login('lakshmi.venkat'); const a = get('SELECT * FROM appraisals WHERE cycle_id = ? AND employee_id = ?', cyc.id, id('lakshmi.venkat'))!;
    assert.match((await lakshmi.follow(await lakshmi.post(`/appraisals/${a.id}/self`, { rating: '3', comments: 'Good half-year (test)' }))).text, /Self-review submitted/);
    assert.equal((await (await login('rohan.mehta')).get(`/appraisals/${a.id}`)).status, 403, 'peer cannot open');
    await hr.post(`/appraisals/cycles/${cyc.id}/advance`); // → manager
    assert.equal((await lakshmi.post(`/appraisals/${a.id}/manager`, { rating: '5', comments: 'x' })).status, 403, 'employee cannot rate self as manager');
    const mgr = await login('divya.nair'); assert.match((await mgr.follow(await mgr.post(`/appraisals/${a.id}/manager`, { rating: '2', comments: 'Solid (test)' }))).text, /Manager review submitted/);
    assert.ok(!(await lakshmi.get(`/appraisals/${a.id}`)).text.includes('Solid (test)'), 'manager comments hidden before release');
    await hr.post(`/appraisals/cycles/${cyc.id}/advance`); // → calibration
    const noNote = await hr2.post(`/appraisals/${a.id}/calibrate`, { rating: '3' }); assert.match((await hr2.follow(noNote)).text, /Explain why/);
    assert.match((await hr2.follow(await hr2.post(`/appraisals/${a.id}/calibrate`, { rating: '3', note: 'Calibrated against peers' }))).text, /Final rating saved/);
    await hr.post(`/appraisals/cycles/${cyc.id}/advance`); // → closed
    const page = await lakshmi.get(`/appraisals/${a.id}`); assert.match(page.text, /Solid \(test\)/); assert.match(page.text, /Exceeded Expectation/);
    assert.match((await lakshmi.follow(await lakshmi.post(`/appraisals/${a.id}/acknowledge`))).text, /Acknowledged/);
    assert.match((await lakshmi.get('/appraisals')).text, /Test cycle/);
  });
  it('HR cannot calibrate their own appraisal', async () => {
    const hr = await login('priya.raman'); await hr.post('/appraisals/cycles', { name: 'Cycle B', period_start: '2026-10-01', period_end: '2027-03-31' });
    const c = get('SELECT * FROM appraisal_cycles WHERE name = ?', 'Cycle B')!; for (let i = 0; i < 3; i++) await hr.post(`/appraisals/cycles/${c.id}/advance`);
    const mine = get('SELECT * FROM appraisals WHERE cycle_id = ? AND employee_id = ?', c.id, id('priya.raman'))!;
    assert.equal((await hr.post(`/appraisals/${mine.id}/calibrate`, { rating: '3', note: 'x' })).status, 403);
  });
  it('designation-based assessment format: per-parameter self and employer ratings, hidden until release', async () => {
    const hr = await login('priya.raman'); const lakshmi = await login('lakshmi.venkat'); const mgr = await login('divya.nair');
    run("UPDATE employees SET designation = 'Associate' WHERE email = ?", EMAIL('lakshmi.venkat'));
    await hr.post('/appraisals/cycles', { name: 'Format cycle', period_start: '2026-04-01', period_end: '2027-03-31' });
    const cyc = get('SELECT * FROM appraisal_cycles WHERE name = ?', 'Format cycle')!; await hr.post(`/appraisals/cycles/${cyc.id}/advance`);
    const a = get('SELECT * FROM appraisals WHERE cycle_id = ? AND employee_id = ?', cyc.id, id('lakshmi.venkat'))!;
    const rows = all('SELECT * FROM appraisal_scores WHERE appraisal_id = ? ORDER BY sort', a.id);
    assert.equal(rows.length, 8, 'Associate format has 8 parameters');
    assert.ok(/Timeliness and Quality/.test((await lakshmi.get(`/appraisals/${a.id}`)).text));
    // employee picker: HR and the reporting manager get one; the employee does not; /go redirects to the chosen appraisal
    assert.match((await hr.get(`/appraisals/${a.id}`)).text, /Open appraisal/); assert.match((await mgr.get(`/appraisals/${a.id}`)).text, /Open appraisal/);
    assert.ok(!(await lakshmi.get(`/appraisals/${a.id}`)).text.includes('Open appraisal'), 'employees get no picker');
    assert.equal((await hr.get(`/appraisals/go?id=${a.id}`)).loc, `/appraisals/${a.id}`);
    assert.match((await hr.follow(await hr.get('/appraisals/go?id='))).text, /Choose an employee first/);
    // incomplete self-review is refused
    assert.match((await lakshmi.follow(await lakshmi.post(`/appraisals/${a.id}/self`, { s_1: '2' }))).text, /rate every parameter/);
    const self: Record<string, string> = {}; for (const r of rows) { self['s_' + r.sort] = r.parameter === 'Others' ? '' : '3'; self['sc_' + r.sort] = r.sort === 1 ? 'Closed all audits on time (test)' : ''; }
    assert.match((await lakshmi.follow(await lakshmi.post(`/appraisals/${a.id}/self`, { ...self, comments: 'Overall fine (test)' }))).text, /Self-review submitted/);
    assert.equal(get('SELECT self_rating r FROM appraisals WHERE id = ?', a.id)!.r, 3, 'overall self rating is the average');
    await hr.post(`/appraisals/cycles/${cyc.id}/advance`); // → manager
    assert.match((await mgr.follow(await mgr.post(`/appraisals/${a.id}/manager`, { ...Object.fromEntries(rows.map((r) => ['m_' + r.sort, r.parameter === 'Others' ? '' : '2'])), mc_1: 'Two repeat errors (test)' }))).text, /rate every parameter and give the overall/);
    assert.match((await mgr.follow(await mgr.post(`/appraisals/${a.id}/manager`, { ...Object.fromEntries(rows.map((r) => ['m_' + r.sort, r.parameter === 'Others' ? '' : '2'])), mc_1: 'Two repeat errors (test)', rating: '2' }))).text, /Manager review submitted/);
    assert.ok(!(await lakshmi.get(`/appraisals/${a.id}`)).text.includes('Two repeat errors'), 'employer comments hidden before release');
    for (let i = 0; i < 2; i++) await hr.post(`/appraisals/cycles/${cyc.id}/advance`); // → calibration → closed
    assert.match((await lakshmi.get(`/appraisals/${a.id}`)).text, /Two repeat errors/);
    assert.equal((await lakshmi.get('/appraisals/format')).status, 403, 'format page is HR only');
    // appraisal history by employee: HR and the reporting manager may look, a peer may not, the employee sees only released results
    const hist = `/appraisals/employee?id=${id('lakshmi.venkat')}`;
    assert.match((await hr.get(hist)).text, /Format cycle/); assert.match((await mgr.get(hist)).text, /Format cycle/);
    assert.equal((await (await login('rohan.mehta')).get(hist)).status, 403, 'a peer cannot see appraisal history');
    assert.match((await lakshmi.get(hist)).text, /Format cycle/);
    assert.match((await hr.follow(await hr.get('/appraisals/employee?id='))).text, /Choose an employee first/);
    assert.match((await hr.get('/appraisals')).text, /Appraisal history by employee/);
    assert.match((await hr.get('/appraisals/format')).text, /Delivery Head/);
  });
});

describe('Checklist: date the work was actually done', () => {
  it('migration adds the column to an old database, keeps rows, writes a backup, and is idempotent', async () => {
    const { migrateChecklistDoneOn } = await import('../src/db.ts'); const { DatabaseSync } = await import('node:sqlite');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artham-mig-')); const file = path.join(dir, 'old.sqlite'); const d = new DatabaseSync(file);
    d.exec("CREATE TABLE checklist_tasks (id INTEGER PRIMARY KEY, case_id INTEGER, title TEXT NOT NULL, category TEXT NOT NULL, due_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', completed_at TEXT, note TEXT, sort INTEGER NOT NULL DEFAULT 0)");
    d.exec("INSERT INTO checklist_tasks (case_id, title, category, due_date, status, completed_at, note) VALUES (1, 'BGV report', 'Compliance', '2026-04-10', 'done', '2026-04-12T09:00:00.000Z', 'ok'), (1, 'Email access', 'Access', '2026-04-10', 'pending', NULL, NULL)");
    assert.equal(migrateChecklistDoneOn(d, file), true);
    const cols = (d.prepare('PRAGMA table_info(checklist_tasks)').all() as any[]).map((c) => c.name); assert.ok(cols.includes('done_on'));
    const rows = d.prepare('SELECT title, status, completed_at, note, done_on FROM checklist_tasks ORDER BY id').all() as any[];
    assert.equal(rows.length, 2); assert.equal(rows[0].completed_at, '2026-04-12T09:00:00.000Z'); assert.equal(rows[0].note, 'ok'); assert.equal(rows[0].done_on, null, 'old rows are "not recorded", not guessed');
    const bk = fs.readdirSync(path.join(dir, 'backups')); assert.equal(bk.length, 1); assert.match(bk[0], /^hr-before-done_on-/);
    const old = new DatabaseSync(path.join(dir, 'backups', bk[0])); assert.ok(!(old.prepare('PRAGMA table_info(checklist_tasks)').all() as any[]).some((c) => c.name === 'done_on'), 'the backup is the pre-migration data'); old.close();
    assert.equal(migrateChecklistDoneOn(d, file), false); d.close();
  });

  it('HR records and back-dates the date; bad dates are rejected; others are dated today; edits are audited with old and new', async () => {
    const hr = await login('priya.raman'); const emp = await login('neha.gupta'); const who = get('SELECT id FROM employees WHERE email = ?', EMAIL('neha.gupta'))!;
    const tpl = get("SELECT id FROM checklist_templates WHERE kind = 'onboarding' AND active = 1 ORDER BY id")!;
    await hr.post('/onboarding/cases', { employee_id: String(who.id), template_id: String(tpl.id), anchor_date: '2026-06-01' });
    const cs = get("SELECT id FROM checklist_cases WHERE employee_id = ? AND kind = 'onboarding' ORDER BY id DESC", who.id)!;
    const acc = get("SELECT id, category FROM checklist_tasks WHERE case_id = ? AND category = 'Access' ORDER BY id", cs.id)!; const comp = get("SELECT id FROM checklist_tasks WHERE case_id = ? AND category = 'Compliance' ORDER BY id", cs.id);
    const T = (id: number) => get('SELECT status, done_on, completed_at FROM checklist_tasks WHERE id = ?', id)!;
    const done = (c: any, id: number, d: string) => c.post(`/onboarding/tasks/${id}/complete`, { done_on: d, note: '' });
    // the form labels the field by category
    const page = (await hr.get(`/onboarding/cases/${cs.id}`)).text; assert.match(page, /Date access given/); assert.match(page, /Date completed \/ access given/);
    // rejected: future, before the checklist started, not a date. Task stays pending.
    for (const bad of [addDays(today(), 1), '2026-05-31', 'not-a-date']) { await done(hr, acc.id, bad); assert.equal(T(acc.id).status, 'pending', `rejected: ${bad}`); }
    // accepted: back-dated; stored apart from the click time
    await done(hr, acc.id, '2026-06-15'); const a1 = T(acc.id); assert.equal(a1.status, 'done'); assert.equal(a1.done_on, '2026-06-15'); assert.ok(a1.completed_at.slice(0, 10) === today() && a1.completed_at.slice(0, 10) !== a1.done_on);
    assert.match(String(get("SELECT detail FROM audit_log WHERE action = 'checklist.task_done' AND entity_id = ? ORDER BY seq DESC", String(acc.id))!.detail), /"done_on":"2026-06-15"/);
    assert.match((await hr.get(`/onboarding/cases/${cs.id}`)).text, /15 Jun 2026/);
    // a non-HR assignee cannot back-date: their date is today whatever they send
    const other = get("SELECT id FROM checklist_tasks WHERE case_id = ? AND status = 'pending' ORDER BY id", cs.id)!; await hr.post(`/onboarding/tasks/${other.id}/assign`, { assignee_id: String(who.id) });
    await done(emp, other.id, '2026-06-02'); assert.equal(T(other.id).status, 'done'); assert.equal(T(other.id).done_on, today());
    // editing: HR only, completed tasks only, validated, audited with old and new
    assert.equal((await emp.post(`/onboarding/tasks/${acc.id}/done-date`, { done_on: '2026-06-20' })).status, 403);
    await hr.post(`/onboarding/tasks/${acc.id}/done-date`, { done_on: addDays(today(), 3) }); assert.equal(T(acc.id).done_on, '2026-06-15', 'future edit rejected');
    await hr.post(`/onboarding/tasks/${acc.id}/done-date`, { done_on: '2026-05-01' }); assert.equal(T(acc.id).done_on, '2026-06-15', 'before-start edit rejected');
    await hr.post(`/onboarding/tasks/${acc.id}/done-date`, { done_on: '2026-06-20' }); assert.equal(T(acc.id).done_on, '2026-06-20');
    const ev = get("SELECT detail FROM audit_log WHERE action = 'checklist.task_date_changed' AND entity_id = ? ORDER BY seq DESC", String(acc.id))!; assert.match(String(ev.detail), /"old":"2026-06-15"/); assert.match(String(ev.detail), /"new":"2026-06-20"/);
    const pend = get("SELECT id FROM checklist_tasks WHERE case_id = ? AND status = 'pending' ORDER BY id", cs.id); if (pend) { await hr.post(`/onboarding/tasks/${pend.id}/done-date`, { done_on: '2026-06-20' }); assert.equal(T(pend.id).done_on, null, 'a pending task has no date to edit'); }
    // a task completed before the date existed shows "not recorded" and can be given a date; the audit records old = null
    if (comp) { run("UPDATE checklist_tasks SET status = 'done', done_on = NULL, completed_at = '2026-06-03T08:00:00.000Z' WHERE id = ?", comp.id); assert.match((await hr.get(`/onboarding/cases/${cs.id}`)).text, /not recorded/);
      await hr.post(`/onboarding/tasks/${comp.id}/done-date`, { done_on: '2026-06-03' }); assert.equal(T(comp.id).done_on, '2026-06-03'); assert.match(String(get("SELECT detail FROM audit_log WHERE action = 'checklist.task_date_changed' AND entity_id = ?", String(comp.id))!.detail), /"old":null/); }
    // the personal-data export carries the date
    const ex = JSON.parse((await hr.get(`/directory/${who.id}/export`)).text); assert.ok(ex.checklists.some((c: any) => c.tasks.some((x: any) => x.done_on === '2026-06-20')));
  });
});

describe('HR can edit every checklist task', () => {
  it('any status in any direction, note, date, assignee; validated; audited old/new; checklist reopens/completes; works on a cancelled checklist; non-HR cannot', async () => {
    const hr = await login('priya.raman'); const emp = await login('arjun.das'); const who = get('SELECT id FROM employees WHERE email = ?', EMAIL('imran.sheikh'))!; const empId = id('arjun.das');
    const tpl = get("SELECT id FROM checklist_templates WHERE kind = 'onboarding' AND active = 1 ORDER BY id")!;
    await hr.post('/onboarding/cases', { employee_id: String(who.id), template_id: String(tpl.id), anchor_date: '2026-06-01' });
    const cs = get("SELECT id FROM checklist_cases WHERE employee_id = ? AND kind = 'onboarding' ORDER BY id DESC", who.id)!;
    const ids = all<{ id: number }>('SELECT id FROM checklist_tasks WHERE case_id = ? ORDER BY id', cs.id).map((r) => r.id); const t1 = ids[0];
    const T = (i: number) => get<any>('SELECT * FROM checklist_tasks WHERE id = ?', i)!; const C = () => get<any>('SELECT status, completed_at FROM checklist_cases WHERE id = ?', cs.id)!;
    const edit = (c: any, i: number, f: Record<string, string>) => c.post(`/onboarding/tasks/${i}/edit`, { status: T(i).status, note: T(i).note ?? '', done_on: T(i).done_on ?? '', ...f });
    const evs = (i: number) => all<{ detail: string; actor_label: string }>("SELECT detail, actor_label FROM audit_log WHERE action = 'checklist.task_edited' AND entity_id = ? ORDER BY seq", String(i));
    // pending -> done (back-dated)
    await edit(hr, t1, { status: 'done', done_on: '2026-06-10', note: 'provisioned' }); assert.equal(T(t1).status, 'done'); assert.equal(T(t1).done_on, '2026-06-10'); assert.equal(T(t1).note, 'provisioned'); assert.equal(T(t1).completed_by, id('priya.raman'));
    let d = JSON.parse(evs(t1).at(-1)!.detail); assert.deepEqual(d.changes.status, { old: 'pending', new: 'done' }); assert.deepEqual(d.changes.done_on, { old: null, new: '2026-06-10' }); assert.match(evs(t1).at(-1)!.actor_label, /priya/i);
    // done -> skipped needs a reason; then the date is cleared and the old date is kept in the audit entry
    await edit(hr, t1, { status: 'skipped', note: '' }); assert.equal(T(t1).status, 'done', 'skip without a reason refused');
    await edit(hr, t1, { status: 'skipped', note: 'recruited only for Akshayam to start with' }); assert.equal(T(t1).status, 'skipped'); assert.equal(T(t1).done_on, null);
    d = JSON.parse(evs(t1).at(-1)!.detail); assert.deepEqual(d.changes.done_on, { old: '2026-06-10', new: null });
    // a skipped task is editable: the skip reason, then skipped -> done, then done -> pending (reopen clears date and who/when)
    await edit(hr, t1, { note: 'recruited for Akshayam only; access later' }); assert.equal(T(t1).note, 'recruited for Akshayam only; access later'); assert.equal(T(t1).status, 'skipped');
    await edit(hr, t1, { status: 'done', done_on: '2026-06-12' }); assert.equal(T(t1).status, 'done'); assert.equal(T(t1).done_on, '2026-06-12');
    await edit(hr, t1, { status: 'pending' }); assert.equal(T(t1).status, 'pending'); assert.equal(T(t1).done_on, null); assert.equal(T(t1).completed_by, null); assert.equal(T(t1).completed_at, null);
    assert.deepEqual(JSON.parse(evs(t1).at(-1)!.detail).changes.done_on, { old: '2026-06-12', new: null });
    // validation: future, before start, bad assignee; nothing changes and nothing is audited
    const n0 = evs(t1).length;
    await edit(hr, t1, { status: 'done', done_on: addDays(today(), 2) }); await edit(hr, t1, { status: 'done', done_on: '2026-05-01' }); await edit(hr, t1, { assignee_id: '999999' });
    assert.equal(T(t1).status, 'pending'); assert.equal(evs(t1).length, n0); await edit(hr, t1, {}); assert.equal(evs(t1).length, n0, 'no change, no audit event');
    // reassign
    await edit(hr, t1, { assignee_id: String(empId) }); assert.equal(T(t1).assignee_id, empId); assert.deepEqual(JSON.parse(evs(t1).at(-1)!.detail).changes.assignee_id.new, empId);
    // non-HR: no edit right and no Edit control, even on their own task
    assert.equal((await emp.post(`/onboarding/tasks/${t1}/edit`, { status: 'done' })).status, 403); assert.equal(T(t1).status, 'pending');
    assert.doesNotMatch((await emp.get(`/onboarding/cases/${cs.id}`)).text, /class="editbox"/); assert.match((await hr.get(`/onboarding/cases/${cs.id}`)).text, /class="editbox"/);
    // the checklist completes when the last required task is closed and reopens when one is reopened
    for (const i of ids) if (T(i).status === 'pending') await edit(hr, i, { status: 'done', done_on: '2026-06-20' });
    assert.equal(C().status, 'complete'); assert.match((await hr.get(`/onboarding/cases/${cs.id}`)).text, /Reopening a task/);
    await edit(hr, ids[1], { status: 'pending' }); assert.equal(C().status, 'open'); assert.equal(C().completed_at, null); assert.match(JSON.stringify(JSON.parse(evs(ids[1]).at(-1)!.detail).checklist_now), /"new":"open"/);
    // cancelled checklist: still editable by HR, clearly marked, stays cancelled
    await hr.post(`/onboarding/cases/${cs.id}/cancel`, { reason: 'test' }); assert.equal(C().status, 'cancelled');
    assert.match((await hr.get(`/onboarding/cases/${cs.id}`)).text, /This checklist is cancelled/);
    await edit(hr, ids[2], { status: 'pending' }); assert.equal(T(ids[2]).status, 'pending'); assert.equal(C().status, 'cancelled'); assert.equal(JSON.parse(evs(ids[2]).at(-1)!.detail).checklist_status, 'cancelled');
    assert.equal(verifyAuditChain().ok, true, 'audit chain still verifies');
  });
});

describe('Cancelling a checklist started by mistake', () => {
  it('HR cancels it with a reason; it leaves the Exits page; the employee stays active; audited', async () => {
    const hr = await login('priya.raman'); const emp = await login('lakshmi.venkat');
    const who = get('SELECT id, first_name FROM employees WHERE email = ?', EMAIL('arjun.das'))!; const tpl = get("SELECT id FROM checklist_templates WHERE kind = 'offboarding' AND active = 1")!;
    await hr.post('/onboarding/cases', { employee_id: String(who.id), template_id: String(tpl.id), anchor_date: '2026-12-10' });
    const cs = get("SELECT id FROM checklist_cases WHERE employee_id = ? AND kind = 'offboarding'", who.id)!;
    assert.match((await hr.get('/exits')).text, new RegExp(who.first_name));
    assert.equal((await emp.post(`/onboarding/cases/${cs.id}/cancel`, { reason: 'x' })).status, 403);
    await hr.post(`/onboarding/cases/${cs.id}/cancel`, { reason: '' }); assert.equal(get('SELECT status FROM checklist_cases WHERE id = ?', cs.id)!.status, 'open', 'a reason is required');
    await hr.post(`/onboarding/cases/${cs.id}/cancel`, { reason: 'Started by mistake: continuing employee' });
    assert.equal(get('SELECT status FROM checklist_cases WHERE id = ?', cs.id)!.status, 'cancelled');
    assert.equal(get("SELECT COUNT(*) n FROM checklist_tasks WHERE case_id = ? AND status = 'pending'", cs.id)!.n, 0, 'its tasks are closed, not left pending');
    assert.doesNotMatch((await hr.get('/exits')).text, new RegExp(`/directory/${who.id}\"`));
    const e = get('SELECT status, last_working_day FROM employees WHERE id = ?', who.id)!; assert.equal(e.status, 'active'); assert.equal(e.last_working_day, null);
    assert.ok(get("SELECT 1 x FROM audit_log WHERE action = 'checklist.cancelled' AND entity_id = ?", String(cs.id)), 'audit event recorded');
    await hr.post(`/onboarding/cases/${cs.id}/cancel`, { reason: 'again' }); // already cancelled: refused, no second event
    assert.equal(get("SELECT COUNT(*) n FROM audit_log WHERE action = 'checklist.cancelled' AND entity_id = ?", String(cs.id))!.n, 1);
  });
});

describe('Product name', () => {
  it('pages are titled Artham HR App; the organisation keeps its own name', async () => {
    const r = await new Client().get('/login');
    assert.match(r.text, /<title>[^<]*Artham HR App<\/title>/); assert.doesNotMatch(r.text, /Unmaze HR|Urban Habitat HR/); assert.match(r.text, /Urban Habitat Private Limited/);
    const hr = await login('priya.raman'); assert.match((await hr.get('/')).text, /<div class="brand">Artham <span>HR App<\/span><\/div>/);
  });
});

describe('Appraisal format: designation matching', () => {
  it('free-text designations from Excel find their format sheet', async () => {
    const { formatDesignation } = await import('../src/appraisal/load.ts');
    assert.equal(formatDesignation('Project lead'), 'Project Lead'); assert.equal(formatDesignation('  project  lead. '), 'Project Lead');
    assert.equal(formatDesignation('Sr Associate'), 'Sr. Associate'); assert.equal(formatDesignation('Senior Associate'), 'Sr. Associate');
    assert.equal(formatDesignation('delivery head'), 'Delivery Head'); assert.equal(formatDesignation('Associate'), 'Associate');
    assert.equal(formatDesignation('Consultant'), null); assert.equal(formatDesignation(null), null);
  });
});

describe('Directory: add employees from Excel', () => {
  const sheet = async (rows: string[][]) => { const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('New employees');
    ws.addRow(['First name', 'Last name', 'Work email', 'Designation', 'Department', 'Location', 'Employment type', 'Joining date', 'Reporting manager', 'App role']); rows.forEach((r) => ws.addRow(r)); return Buffer.from(await wb.xlsx.writeBuffer()); };
  const upload = (c: any, path: string, buf: Buffer, extra: Record<string, string> = {}) => { const fd = new FormData(); for (const [k, v] of Object.entries(extra)) fd.append(k, v); fd.append('file', new Blob([new Uint8Array(buf)]), 'new.xlsx'); return c.req('POST', path, undefined, { multipart: fd }); };
  it('template, preview (nothing created), confirm (only valid rows), and access control', async () => {
    const hr = await login('priya.raman'); const emp = await login('lakshmi.venkat');
    assert.equal((await emp.get('/directory/import-employees')).status, 403); assert.equal((await emp.get('/directory/import-employees/template.xlsx')).status, 403);
    assert.equal((await hr.get('/directory/import-employees/template.xlsx')).status, 200);
    const mgrName = get('SELECT first_name, last_name FROM employees WHERE email = ?', EMAIL('divya.nair'))!; const before = get('SELECT COUNT(*) n FROM employees')!.n;
    const buf = await sheet([
      ['Asha', 'Rao', 'asha.rao@urbanhabitat.test', 'Associate', 'Venus', '', 'Part-time', '2026-07-01', `${mgrName.first_name} ${mgrName.last_name}`, 'employee'],
      ['Bad', 'Email', EMAIL('priya.raman'), 'Associate', 'Venus', '', '', '2026-07-01', '', ''],
      ['Bad', 'Date', 'bad.date@urbanhabitat.test', 'Associate', 'Venus', '', '', 'not a date', '', ''],
      ['Too', 'Powerful', 'too.powerful@urbanhabitat.test', 'Associate', 'Venus', '', '', '2026-07-01', '', 'hr'],
      ['Lost', 'Manager', 'lost.mgr@urbanhabitat.test', 'Associate', 'Venus', '', '', '2026-07-01', 'Nobody Atall', '']]);
    const pv = await upload(hr, '/directory/import-employees/preview', buf);
    assert.match(pv.text, /<b>1<\/b> ready to create, 4 skipped/); assert.match(pv.text, /already belongs to someone/); assert.match(pv.text, /not a valid date/); assert.match(pv.text, /HR role cannot be granted/); assert.match(pv.text, /was not found among current staff/);
    assert.equal(get('SELECT COUNT(*) n FROM employees')!.n, before, 'preview creates nothing');
    const rows = /name="rows" value="([^"]+)"/.exec(pv.text)![1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    const done = await hr.post('/directory/import-employees/apply', { rows, template_id: '', sign_in: '1' }); assert.match(done.text, /<b>1<\/b> employee\(s\) created/); assert.match(done.text, /<code>[^<]{12,}<\/code>/);
    const a = get('SELECT * FROM employees WHERE email = ?', 'asha.rao@urbanhabitat.test')!;
    assert.equal(a.role, 'employee'); assert.equal(a.employment_type, 'Part-time'); assert.equal(a.must_change_pw, 1); assert.equal(a.join_date, '2026-07-01'); assert.ok(a.manager_id, 'manager matched by name');
    assert.equal(get('SELECT COUNT(*) n FROM employees')!.n, before + 1);
    assert.equal(get('SELECT COUNT(*) n FROM employees WHERE email IN (?,?,?)', 'bad.date@urbanhabitat.test', 'too.powerful@urbanhabitat.test', 'lost.mgr@urbanhabitat.test')!.n, 0);
    assert.match((await hr.post('/directory/import-employees/preview', {})).text + '', /./); // a non-multipart post must not crash the server
  });
});

describe('Directory: sign-in access is optional', () => {
  it('records can be added without a password, and access given later', async () => {
    const hr = await login('priya.raman'); const email = 'noaccess.person@urbanhabitat.test';
    const made = await hr.post('/directory', { first_name: 'Noaccess', last_name: 'Person', email, designation: 'Analyst', department: 'Test', location: 'Chennai', employment_type: 'Full-time', join_date: today(), manager_id: '', role: 'employee', template_id: '' });
    assert.equal(made.status, 200); assert.match(made.text, /No sign-in access was given/); assert.doesNotMatch(made.text, /<code>/);
    const e = get<any>('SELECT * FROM employees WHERE email = ?', email)!; assert.equal(e.pw_hash, null);
    assert.equal(get<any>('SELECT COUNT(*) n FROM password_history WHERE employee_id = ?', e.id)!.n, 0);
    resetRateLimit(); const c = new Client(); assert.equal((await c.req('POST', '/login', { email, password: 'Anything-At-All-1!' }, { noCsrf: true })).status, 401);
    assert.match((await hr.get(`/directory/${e.id}`)).text, /Give sign-in access/);
    const given = await hr.post(`/directory/${e.id}/reset-password`); const pw = /<code>([^<]+)<\/code>/.exec(given.text)![1].replace(/&amp;/g, '&');
    assert.ok(get('SELECT 1 FROM audit_log WHERE action = \'auth.sign_in_granted\''));
    resetRateLimit(); const c2 = new Client(); await c2.req('POST', '/login', { email, password: pw }, { noCsrf: true }); assert.equal((await c2.get('/leave')).loc, '/account/password');
  });
});

describe('Directory: edit name/email', () => {
  it('HR edits a name and email (unique, audited, sessions ended); employees cannot; the bulk-import page is gone', async () => {
    const hr = await login('priya.raman'); const emp = await login('lakshmi.venkat'); const target = id('rohan.mehta'); const lakshmiId = id('lakshmi.venkat');
    assert.ok(!(await emp.get(`/directory/${lakshmiId}`)).text.includes('Edit name and work email'), 'employees see no identity editor');
    assert.equal((await emp.post(`/directory/${target}/identity`, { first_name: 'X', last_name: 'Y', email: 'x@y.test' })).status, 403);
    assert.equal((await hr.get('/directory/import-emails')).status, 404, 'the bulk email import page no longer exists'); assert.equal((await hr.post('/directory/import-emails/apply', { data: 'x' })).status, 404);
    const victim = await login('rohan.mehta');
    assert.match((await hr.follow(await hr.post(`/directory/${target}/identity`, { first_name: 'Rohan', last_name: 'Mehta', email: EMAIL('lakshmi.venkat') }))).text, /already has that email/);
    assert.match((await hr.follow(await hr.post(`/directory/${target}/identity`, { first_name: 'Rohan', last_name: 'Mehta', email: 'rohan.new@urbanhabitat.test' }))).text, /signed out/);
    assert.equal(get('SELECT email FROM employees WHERE id = ?', target)!.email, 'rohan.new@urbanhabitat.test');
    assert.notEqual((await victim.get('/directory')).status, 200, 'old session ended after the email change');
    // put the demo emails back so later tests can still sign in
    run('UPDATE employees SET email = ? WHERE id = ?', EMAIL('rohan.mehta'), target);
  });
});

describe('Directory: Excel download', () => {
  const dl = async (c: any, p: string) => { const r = await fetch(base + p, { headers: { cookie: c.cookie } }); return { status: r.status, type: r.headers.get('content-type') ?? '', buf: Buffer.from(await r.arrayBuffer()) }; };
  const sheet = async (buf: Buffer) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any); return wb; };
  it('HR downloads the directory as Excel: work details only, filters respected, formulas neutralised, audited', async () => {
    const hr = await login('priya.raman'); run("UPDATE employees SET designation = '=1+1' WHERE email = ?", EMAIL('sneha.pillai'));
    const r = await dl(hr, '/directory/export.xlsx'); assert.equal(r.status, 200); assert.match(r.type, /spreadsheetml/);
    const wb = await sheet(r.buf); const ws = wb.getWorksheet('Employee directory')!; const head = (ws.getRow(1).values as any[]).slice(1);
    assert.deepEqual(head.slice(0, 4), ['Employee code', 'Name', 'Work email', 'Designation']); const rows = ws.getSheetValues().slice(2) as any[][];
    assert.ok(rows.length >= 10 && rows.some((x) => x[3] === EMAIL('sneha.pillai')) , 'one row per person');
    assert.ok(!head.some((h: string) => /phone|address|birth|emergency/i.test(h)), 'no personal data columns'); assert.ok(rows.some((x) => x[4] === "'=1+1"), 'a cell never starts a formula');
    assert.match(String(wb.getWorksheet('About')!.getCell('B2').value), /Internal/);
    const dept = get('SELECT department d FROM employees WHERE email = ?', EMAIL('rohan.mehta'))!.d as string;
    const part = await sheet((await dl(hr, '/directory/export.xlsx?dept=' + encodeURIComponent(dept))).buf); const pr = part.getWorksheet('Employee directory')!.getSheetValues().slice(2) as any[][];
    assert.ok(pr.length < rows.length && pr.every((x) => x[5] === dept), 'the same filters as the screen');
    const ev = actions('directory.exported'); assert.ok(ev.length >= 2); const last = JSON.parse(ev[ev.length - 1].detail); assert.equal(last.department, dept); assert.ok(!JSON.stringify(ev).includes('sneha'), 'no names in the audit entry');
    assert.match((await hr.get('/directory')).text, /Download Excel/);
  });
  it('a manager downloads only their own team; employees without a team cannot download', async () => {
    const mgr = await login('anand.krishnan'); const r = await dl(mgr, '/directory/export.xlsx'); assert.equal(r.status, 200);
    const mine = all<any>("SELECT email FROM employees WHERE manager_id = ? AND status != 'left'", id('anand.krishnan')).map((x) => x.email).sort(); assert.ok(mine.length >= 2);
    const wb = await sheet(r.buf); const got = (wb.getWorksheet('Employee directory')!.getSheetValues().slice(2) as any[][]).map((x) => x[3]).sort(); assert.deepEqual(got, mine, 'exactly the direct reports');
    assert.match(String(wb.getWorksheet('About')!.getCell('B1').value), /direct reports/);
    const lv = await dl(mgr, '/directory/export.xlsx?status=all'); assert.deepEqual((await sheet(lv.buf)).getWorksheet('Employee directory')!.getSheetValues().slice(2).length, mine.length, 'leavers are never added for a manager');
    const disp = (await fetch(base + '/directory/export.xlsx', { headers: { cookie: mgr.cookie } })).headers.get('content-disposition'); assert.match(String(disp), /team-directory/);
    const ev = actions('directory.exported'); assert.equal(JSON.parse(ev[ev.length - 1].detail).scope, 'team'); assert.match((await mgr.get('/directory')).text, /Download my team/);
    const own = await login('rohan.mehta'); assert.equal((await dl(own, '/directory/export.xlsx')).status, 403); assert.ok(!(await own.get('/directory')).text.includes('Download'));
    const hr = await login('priya.raman'); assert.ok(!(await hr.get('/directory')).text.includes('Download my team')); assert.match((await hr.get('/directory')).text, /Download Excel/);
  });
});

describe('Org chart version history', () => {
  it('HR publishes versions with a different approver; snapshots are kept and compared; everyone can read, only HR can publish', async () => {
    const hr = await login('priya.raman'); const emp = await login('lakshmi.venkat');
    assert.match((await emp.get('/org')).text, /Revision history/); assert.ok(!(await emp.get('/org')).text.includes('Publish a new version'), 'employees cannot publish');
    assert.equal((await emp.post('/org/versions', { effective_date: '2026-07-01', approver_id: String(id('karthik.subramanian')), change_details: 'x' })).status, 403);
    assert.match((await hr.follow(await hr.post('/org/versions', { effective_date: '2026-07-01', approver_id: String(id('priya.raman')), change_details: 'self approved' }))).text, /different person/);
    assert.match((await hr.follow(await hr.post('/org/versions', { effective_date: '2026-07-01', approver_id: String(id('karthik.subramanian')), change_details: 'First version (test)' }))).text, /V1 published/);
    run("UPDATE employees SET designation = 'Test Designation' WHERE email = ?", EMAIL('lakshmi.venkat'));
    assert.match((await hr.follow(await hr.post('/org/versions', { effective_date: '2026-08-01', approver_id: String(id('karthik.subramanian')), change_details: 'Second version (test)' }))).text, /V2 published/);
    const v2 = get('SELECT * FROM org_chart_versions WHERE version = ?', 'V2')!;
    const page = (await emp.get(`/org/versions/${v2.id}`)).text; assert.match(page, /Changes since V1/); assert.match(page, /Designation changed/); assert.match(page, /Second version \(test\)/);
    assert.match((await emp.get('/org')).text, /V1/);
  });
});

describe('Policy repository and document control', () => {
  it('versioning with separate author/approver, acknowledgement tracking, integrity-checked file download', async () => {
    const author = await login('karthik.subramanian'); const approver = await login('priya.raman');
    const fd = new FormData(); for (const [k, v] of Object.entries({ code: 'HR-POL-099', title: 'Test <script>alert(1)</script> Policy', category: 'HR policy', classification: 'Internal', version: '1.0', effective_date: today(), review_months: '12', requires_ack: '1', summary: 'first', body: 'Policy body (test).', owner_id: String(id('karthik.subramanian')) })) fd.append(k, v);
    fd.append('file', new Blob(['%PDF-1.4 test pdf bytes SECRETMARKER'], { type: 'application/pdf' }), 'policy.pdf');
    const created = await author.req('POST', '/policies', undefined, { multipart: fd }); assert.equal(created.status, 303);
    const d = get('SELECT * FROM documents WHERE code = ?', 'HR-POL-099')!; const v = get('SELECT * FROM document_versions WHERE document_id = ?', d.id)!; assert.equal(v.status, 'draft');
    assert.equal((await author.post(`/policies/versions/${v.id}/publish`)).status, 403, 'author cannot approve own version');
    assert.match((await approver.follow(await approver.post(`/policies/versions/${v.id}/publish`))).text, /published/);
    const onDisk = fs.readFileSync(path.join(tmp, 'files', v.file_path)); assert.ok(!onDisk.includes('SECRETMARKER'), 'stored file must be encrypted');
    const emp = await login('rohan.mehta'); const page = await emp.get(`/policies/${d.id}`); assert.ok(!page.text.includes('<script>alert(1)</script>'), 'title must be escaped'); assert.match(page.text, /&lt;script&gt;/);
    assert.match((await emp.follow(await emp.post(`/policies/${d.id}/acknowledge`, { version_id: String(v.id) }))).text, /acknowledgement recorded/);
    const dl = await emp.req('GET', `/policies/versions/${v.id}/file`); assert.equal(dl.status, 200); assert.match(dl.headers.get('content-disposition')!, /attachment/); assert.match(dl.text, /SECRETMARKER/);
    const tracker = await approver.get(`/policies/${d.id}`); assert.match(tracker.text, /Acknowledgement tracker/); assert.match(tracker.text, /Rohan Mehta/);
    // new version supersedes
    const v2 = new FormData(); for (const [k, val] of Object.entries({ version: '2.0', effective_date: today(), summary: 'rev', body: 'New body' })) v2.append(k, val);
    await author.req('POST', `/policies/${d.id}/versions`, undefined, { multipart: v2 }); const nv = get('SELECT * FROM document_versions WHERE document_id = ? AND version = ?', d.id, '2.0')!;
    await approver.post(`/policies/versions/${nv.id}/publish`); const after = await emp.get(`/policies/${d.id}`); assert.match(after.text, /Current version 2\.0/); assert.ok(!(await emp.get('/')).text.includes('undefined'));
    assert.match((await emp.get('/')).text, /awaiting your acknowledgement|acknowledgement\(s\) pending/);
  });
  it('rejects dangerous uploads and hides Confidential documents from non-HR', async () => {
    const hr = await login('priya.raman'); const fd = new FormData(); for (const [k, v] of Object.entries({ code: 'HR-POL-098', title: 'Bad', category: 'x', classification: 'Internal', version: '1', effective_date: today(), summary: 's' })) fd.append(k, v);
    fd.append('file', new Blob(['MZ not a pdf'], { type: 'application/pdf' }), 'evil.pdf');
    assert.match((await hr.follow(await hr.req('POST', '/policies', undefined, { multipart: fd }))).text, /does not match its extension/);
    const fd2 = new FormData(); for (const [k, v] of Object.entries({ code: 'HR-POL-097', title: 'Bad2', category: 'x', classification: 'Internal', version: '1', effective_date: today(), summary: 's' })) fd2.append(k, v); fd2.append('file', new Blob(['<?php ?>']), 'shell.php');
    assert.match((await hr.follow(await hr.req('POST', '/policies', undefined, { multipart: fd2 }))).text, /not allowed/);
    const emp = await login('rohan.mehta'); assert.ok(!(await emp.get('/policies')).text.includes('Disciplinary Procedure')); const conf = get('SELECT id FROM documents WHERE code = ?', 'HR-POL-005')!;
    assert.equal((await emp.get(`/policies/${conf.id}`)).status, 403); assert.match((await hr.get('/policies')).text, /Disciplinary Procedure/);
  });
});

describe('Training and skills', () => {
  it('records a session, attendees, completion and issues certificates with access control', async () => {
    const hr = await login('karthik.subramanian'); const r = await hr.post('/training', { title: 'Test Awareness Session', category: 'Security Awareness', session_date: today(), duration_hours: '1', trainer: 'Trainer T', trainer_type: 'Internal', mode: 'Online', mandatory: '1' });
    const t = get('SELECT * FROM trainings WHERE title = ?', 'Test Awareness Session')!; assert.equal(r.status, 303);
    await hr.post(`/training/${t.id}/attendees`, { employee_ids: [String(id('rohan.mehta')), String(id('sneha.pillai'))] }); const ta = all('SELECT * FROM training_attendees WHERE training_id = ?', t.id); assert.equal(ta.length, 2);
    const rec: Record<string, string> = {}; for (const a of ta) { rec[`attendance_${a.id}`] = 'attended'; rec[`completion_${a.id}`] = a.employee_id === id('rohan.mehta') ? 'completed' : 'pending'; rec[`score_${a.id}`] = '88'; }
    await hr.post(`/training/${t.id}/record`, rec); const done = get('SELECT * FROM training_attendees WHERE training_id = ? AND employee_id = ?', t.id, id('rohan.mehta'))!; assert.match(done.certificate_no, /^UH-CERT-/);
    const own = await login('rohan.mehta'); assert.match((await own.get(`/training/${t.id}/certificate/${id('rohan.mehta')}`)).text, /Certificate of Completion/);
    assert.equal((await (await login('arjun.das')).get(`/training/${t.id}/certificate/${id('rohan.mehta')}`)).status, 403);
    const bad = await hr.post(`/training/${t.id}/record`, { [`attendance_${ta[1].id}`]: 'absent', [`completion_${ta[1].id}`]: 'completed' }); assert.match((await hr.follow(bad)).text, /skipped/);
  });
  it('skill matrix: self-rating, manager assessment (not self), role gap analysis', async () => {
    const rohan = await login('rohan.mehta'); const sk = all('SELECT id FROM skills'); const f: Record<string, string> = {}; for (const s of sk) f[`level_${s.id}`] = '2';
    assert.match((await rohan.follow(await rohan.post('/skills/self', f))).text, /Saved/);
    assert.equal((await rohan.get(`/skills/assess/${id('rohan.mehta')}`)).status, 403, 'cannot assess self');
    const mgr = await login('anand.krishnan'); const a: Record<string, string> = {}; for (const s of sk) a[`level_${s.id}`] = '3'; assert.equal((await mgr.post(`/skills/assess/${id('rohan.mehta')}`, a)).status, 303);
    assert.equal(get('SELECT level FROM employee_skills WHERE employee_id = ? AND skill_id = ?', id('rohan.mehta'), sk[0].id)!.level, 3);
    assert.equal((await mgr.get(`/skills/assess/${id('lakshmi.venkat')}`)).status, 403, 'not their report');
    const m = await mgr.get('/skills/matrix'); assert.equal(m.status, 200); assert.match(m.text, /Rohan Mehta/); assert.ok(!/Lakshmi Venkat/.test(m.text));
    const hr = await login('priya.raman'); assert.match((await hr.get('/skills/gaps?by=role')).text, /Senior Consultant/); assert.equal((await hr.get('/skills/gaps?by=team')).status, 200); assert.equal((await rohan.get('/skills/gaps')).status, 403);
  });
});

describe('Skills: employee picker and Excel download / upload', () => {
  const dl = async (c: any, p: string) => { const r = await fetch(base + p, { headers: { cookie: c.cookie } }); return { status: r.status, type: r.headers.get('content-type') ?? '', buf: Buffer.from(await r.arrayBuffer()) }; };
  const up = (c: any, path: string, buf: Buffer) => { const fd = new FormData(); fd.append('file', new Blob([new Uint8Array(buf)]), 'skills.xlsx'); return c.req('POST', path, undefined, { multipart: fd }); };
  it('HR picks any employee; a manager only their reports; others are refused', async () => {
    const hr = await login('priya.raman'); const rohan = id('rohan.mehta');
    const p = await hr.get(`/skills?emp=${rohan}`); assert.equal(p.status, 200); assert.match(p.text, /Skills: Rohan Mehta/); assert.match(p.text, /Assess \/ edit levels/);
    assert.match((await hr.get('/skills')).text, /See a person&#39;s skill matrix/);
    const mgr = await login('anand.krishnan'); assert.equal((await mgr.get(`/skills?emp=${rohan}`)).status, 200);
    assert.equal((await mgr.get(`/skills?emp=${id('lakshmi.venkat')}`)).status, 403, 'not their report');
    const emp = await login('rohan.mehta'); assert.equal((await emp.get(`/skills?emp=${id('sneha.pillai')}`)).status, 403); assert.ok(!(await emp.get('/skills')).text.includes('See a person&#39;s skill matrix'));
  });
  it('downloads the matrix and uploads changed levels with a preview, applying only valid cells', async () => {
    const hr = await login('priya.raman'); const mgr = await login('anand.krishnan'); const emp = await login('rohan.mehta');
    assert.equal((await dl(emp, '/skills/export.xlsx')).status, 403);
    const mine = await dl(mgr, '/skills/export.xlsx'); assert.equal(mine.status, 200); assert.match(mine.type, /spreadsheetml/);
    const mw = new ExcelJS.Workbook(); await mw.xlsx.load(mine.buf as any); const mcodes = (mw.getWorksheet('Assessed levels')!.getColumn(1).values as any[]).slice(2); assert.ok(mcodes.length >= 2 && !mcodes.includes(get<any>('SELECT code FROM employees WHERE id = ?', id('lakshmi.venkat'))!.code), 'a manager gets only their reports');
    assert.equal((await mgr.get('/skills/import')).status, 403, 'only HR uploads');
    const r = await dl(hr, '/skills/export.xlsx'); assert.equal(r.status, 200);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.buf as any); const ws = wb.getWorksheet('Assessed levels')!; assert.ok(wb.getWorksheet('About') && wb.getWorksheet('Self-rated (reference)') && wb.getWorksheet('Required (reference)'));
    const skills = all<any>('SELECT name FROM skills ORDER BY category, name'); assert.equal((ws.getRow(1).getCell(4).value as string), skills[0].name);
    const rohanCode = get<any>('SELECT code FROM employees WHERE id = ?', id('rohan.mehta'))!.code; const hrCode = get<any>('SELECT code FROM employees WHERE id = ?', id('priya.raman'))!.code;
    let rr = 0, hrRow = 0; ws.eachRow((row, n) => { if (row.getCell(1).value === rohanCode) rr = n; if (row.getCell(1).value === hrCode) hrRow = n; }); assert.ok(rr > 0); assert.equal(hrRow, 0, 'HR is not in their own download');
    ws.getRow(rr).getCell(4).value = 4; ws.getRow(rr).getCell(5).value = 'banana'; ws.addRow([hrCode, 'x', 'x', 2]); ws.addRow(['NOPE-999', 'x', 'x', 1]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const sk0 = get<any>('SELECT id FROM skills ORDER BY category, name')!; const before = get<any>('SELECT level FROM employee_skills WHERE employee_id = ? AND skill_id = ?', id('rohan.mehta'), sk0.id)?.level ?? null;
    assert.equal((await up(mgr, '/skills/import/preview', buf)).status, 403);
    const pv = await up(hr, '/skills/import/preview', buf); assert.equal(pv.status, 200);
    assert.match(pv.text, /Nothing has been saved yet/); assert.match(pv.text, /not a level from 0 to 4/); assert.match(pv.text, /cannot assess your own/); assert.match(pv.text, /NOPE-999/);
    assert.equal(get<any>('SELECT level FROM employee_skills WHERE employee_id = ? AND skill_id = ?', id('rohan.mehta'), sk0.id)?.level ?? null, before, 'preview changes nothing');
    const m = /name="changes" value="([^"]*)"/.exec(pv.text); assert.ok(m, 'apply form is offered'); const changes = JSON.parse(m![1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')); assert.equal(changes.length, 1);
    const bad = JSON.stringify([...changes, [id('priya.raman'), sk0.id, 3], [id('rohan.mehta'), sk0.id, 9], [999999, sk0.id, 1]]);
    const ap = await hr.post('/skills/import/apply', { changes: bad }); assert.equal(ap.status, 303);
    assert.equal(get<any>('SELECT level FROM employee_skills WHERE employee_id = ? AND skill_id = ?', id('rohan.mehta'), sk0.id)!.level, 4);
    assert.equal(get<any>('SELECT level FROM employee_skills WHERE employee_id = ? AND skill_id = ?', id('priya.raman'), sk0.id)?.level ?? null, null, 'cannot set own level even with a forged form');
    const ev = get<any>("SELECT detail FROM audit_log WHERE action = 'skills.imported' ORDER BY seq DESC LIMIT 1")!; assert.ok(!/Rohan|banana/.test(ev.detail));
    assert.equal(get<any>("SELECT COUNT(*) c FROM audit_log WHERE action = 'skills.exported'")!.c >= 2, true);
  });
});

describe('ISMS: incidents, risks, audits, reviews, access reviews, retention', () => {
  it('any employee can report; HR triages; closing needs root cause and corrective actions are verified by someone else', async () => {
    const emp = await login('neha.gupta'); const rep = await emp.post('/isms/incidents', { kind: 'Nonconformity', title: 'Shared password observed', description: 'A team spreadsheet lists a shared login (test).', severity: 'Medium' }); assert.equal(rep.status, 303);
    const inc = get('SELECT * FROM incidents WHERE title = ?', 'Shared password observed')!; assert.match(inc.ref, /^NC-/);
    assert.equal((await (await login('rohan.mehta')).get(`/isms/incidents/${inc.id}`)).status, 403, 'other employees cannot read');
    assert.equal((await emp.get(`/isms/incidents/${inc.id}`)).status, 200); assert.equal((await emp.post(`/isms/incidents/${inc.id}`, { status: 'closed', severity: 'Low' })).status, 403);
    const hr = await login('priya.raman'); const noRoot = await hr.post(`/isms/incidents/${inc.id}`, { severity: 'Medium', status: 'closed' }); assert.match((await hr.follow(noRoot)).text, /Root cause and closure note are required/);
    const noCa = await hr.post(`/isms/incidents/${inc.id}`, { severity: 'Medium', status: 'closed', root_cause: 'Habit', closure_note: 'Fixed' }); assert.match((await hr.follow(noCa)).text, /needs at least one corrective action/);
    await hr.post('/isms/actions', { source_type: 'incident', source_id: String(inc.id), description: 'Remove shared login; enforce unique accounts', owner_id: String(id('karthik.subramanian')), due_date: addDays(today(), 7), back: `/isms/incidents/${inc.id}` });
    const ca = get('SELECT * FROM corrective_actions WHERE source_id = ? AND source_type = \'incident\'', inc.id)!;
    const stillOpen = await hr.post(`/isms/incidents/${inc.id}`, { severity: 'Medium', status: 'closed', root_cause: 'Habit', closure_note: 'Fixed' }); assert.match((await hr.follow(stillOpen)).text, /Complete or re-plan/);
    const owner = await login('karthik.subramanian'); await owner.post(`/isms/actions/${ca.id}/progress`, { status: 'done' });
    assert.equal((await owner.post(`/isms/actions/${ca.id}/verify`, { effectiveness_note: 'self-verified' })).status, 403, 'owner cannot verify own action');
    assert.match((await hr.follow(await hr.post(`/isms/actions/${ca.id}/verify`, { effectiveness_note: 'Checked: no shared logins remain' }))).text, /verified as effective/);
    assert.match((await hr.follow(await hr.post(`/isms/incidents/${inc.id}`, { severity: 'Medium', status: 'closed', root_cause: 'Habit', closure_note: 'Fixed' }))).text, /Saved/);
    assert.equal(get('SELECT status FROM incidents WHERE id = ?', inc.id)!.status, 'closed');
  });
  it('risk register scores, SoA covers all 93 Annex A controls', async () => {
    assert.equal(ANNEX_A.length, 93); assert.equal(new Set(ANNEX_A.map((c) => c.id)).size, 93);
    const hr = await login('priya.raman'); await hr.post('/isms/risks', { title: 'Test risk', asset: 'HR DB', threat: 'Theft', likelihood: '4', impact: '4', treatment: 'mitigate' });
    const r = get('SELECT * FROM risks WHERE title = ?', 'Test risk')!; assert.equal(r.score, 16); assert.match(r.ref, /^RISK-/);
    assert.match((await hr.get('/isms/risks')).text, /High \(16\)/);
    const soa = await hr.get('/isms/soa'); assert.equal(get<{ n: number }>('SELECT COUNT(*) n FROM soa_controls')!.n, 93); assert.match(soa.text, /A\.8\.15/);
  });
  it('internal audit nonconformity auto-raises a corrective action; management review snapshots KPIs and locks when final', async () => {
    const hr = await login('priya.raman'); await hr.post('/isms/audits', { title: 'Test audit', scope: 'Scope', clause_refs: '9.2', planned_date: addDays(today(), 3), auditor_id: String(id('divya.nair')) });
    const au = get('SELECT * FROM audits WHERE title = ?', 'Test audit')!; await hr.post(`/isms/audits/${au.id}/finding`, { kind: 'major_nc', clause: '9.2', description: 'Programme not defined' });
    assert.ok(get('SELECT 1 FROM corrective_actions WHERE source_type = \'audit\' AND source_id = ?', au.id));
    await hr.post('/isms/reviews', { review_date: today(), attendees: 'Meera, Priya' }); const mr = get('SELECT * FROM management_reviews ORDER BY id DESC LIMIT 1')!; assert.ok(JSON.parse(mr.kpi_snapshot).audit_chain_intact);
    const noOut = await hr.post(`/isms/reviews/${mr.id}`, { finalise: '1' }); assert.match((await hr.follow(noOut)).text, /required to finalise/);
    await hr.post(`/isms/reviews/${mr.id}`, { finalise: '1', decisions: 'Decide', outputs: 'Adequate' }); assert.equal(get('SELECT status FROM management_reviews WHERE id = ?', mr.id)!.status, 'final');
    assert.equal((await hr.post(`/isms/reviews/${mr.id}`, { decisions: 'tamper', outputs: 'x' })).status, 403, 'final review is locked');
  });
  it('access review: cannot review own account; revoke disables the account', async () => {
    const hr = await login('priya.raman'); await hr.post('/isms/access-reviews', { name: 'Test review' }); const rv = get('SELECT * FROM access_reviews WHERE name = ?', 'Test review')!;
    const own = get('SELECT * FROM access_review_items WHERE review_id = ? AND employee_id = ?', rv.id, id('priya.raman'))!;
    assert.equal((await hr.post(`/isms/access-reviews/items/${own.id}`, { decision: 'keep' })).status, 403);
    const it = get('SELECT * FROM access_review_items WHERE review_id = ? AND employee_id = ?', rv.id, id('neha.gupta'))!;
    assert.match((await hr.follow(await hr.post(`/isms/access-reviews/items/${it.id}`, { decision: 'revoke' }))).text, /Choose a decision/);
    await hr.post(`/isms/access-reviews/items/${it.id}`, { decision: 'revoke', note: 'No longer needs access' }); assert.equal(get('SELECT is_active FROM employees WHERE id = ?', id('neha.gupta'))!.is_active, 0);
    assert.match((await hr.follow(await hr.post(`/isms/access-reviews/${rv.id}/complete`))).text, /still need a decision/);
  });
  it('retention: dry-run lists, run anonymises long-gone leavers and removes old records; audit log is retained', async () => {
    const hr = await login('priya.raman'); const ravi = id('ravi.kumar'); assert.ok(get('SELECT first_name FROM employees WHERE id = ?', ravi)!.first_name === 'Ravi');
    const dry = runRetention({ id: 1, label: 't' }, true); assert.ok(dry.find((d) => d.entity === 'leaver_profiles')!.affected >= 1); assert.equal(get('SELECT first_name FROM employees WHERE id = ?', ravi)!.first_name, 'Ravi');
    const logBefore = get<{ n: number }>('SELECT COUNT(*) n FROM audit_log')!.n;
    assert.match((await hr.follow(await hr.post('/isms/retention/run'))).text, /Retention run complete/);
    const e = get('SELECT * FROM employees WHERE id = ?', ravi)!; assert.equal(e.first_name, 'Former'); assert.equal(e.anonymised, 1); assert.match(e.email, /deleted\.invalid$/);
    assert.ok(get<{ n: number }>('SELECT COUNT(*) n FROM audit_log')!.n > logBefore); assert.equal(get<{ n: number }>('SELECT COUNT(*) n FROM attendance WHERE employee_id = ?', ravi)!.n, 0);
    assert.equal((await (await login('rohan.mehta')).post('/isms/retention/run')).status, 403);
  });
});

describe('Background verification (BGV)', () => {
  // fictional values only
  const FULL = { id_type: 'Passport', id_last4: '4321', address: '12 Example Street, Sampletown', addr_proof_type: 'Utility bill', emp_employer_1: 'Example Works Ltd', emp_duration_1: '2 years', emp_designation_1: 'Analyst',
    edu_degree_1: 'B.Com', edu_institution_1: 'Sample University', edu_year_1: '2018', ref_name_1: 'Test Referee', ref_phone_1: '+91 90000 00000', consent: '1' };
  const bgv = (name: string) => get('SELECT * FROM bgv_records WHERE employee_id = ?', id(name));
  const REVIEW = { rv_identity_status: 'verified', rv_identity_via: 'Passport sighted VIAMARK', rv_identity_remarks: 'REMARKMARK', rv_address_status: 'verified', rv_emp_status_1: 'verified', rv_edu_status_1: 'verified', rv_reference_status: 'verified',
    rv_ref_feedback_1: 'FEEDBACKMARK', recommendation: 'cleared', verification_date: today() };
  const png = () => { const fd = new FormData(); fd.append('doc_type', 'Identity proof'); fd.append('file', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])]), 'proof.png'); return fd; };

  it('is open only to the employee themself and HR; a manager and colleagues are refused and it is audited', async () => {
    const own = await login('sneha.pillai'); const mgr = await login('anand.krishnan'); const peer = await login('rohan.mehta'); const hr = await login('priya.raman');
    assert.equal((await own.get(`/bgv/${id('sneha.pillai')}`)).status, 200);
    assert.equal((await own.get('/bgv')).status, 302); assert.equal((await own.get('/bgv')).loc, `/bgv/${id('sneha.pillai')}`);
    const before = actions('access.denied').length;
    assert.equal((await mgr.get(`/bgv/${id('sneha.pillai')}`)).status, 403); assert.equal((await peer.get(`/bgv/${id('sneha.pillai')}`)).status, 403);
    assert.equal((await mgr.post(`/bgv/${id('sneha.pillai')}/save`, { act: 'draft', ...FULL })).status, 403);
    assert.equal((await mgr.post(`/bgv/${id('sneha.pillai')}/files/1/delete`)).status, 403);
    assert.ok(actions('access.denied').length >= before + 3);
    assert.equal((await own.get(`/bgv/${id('rohan.mehta')}`)).status, 403);
    assert.equal((await hr.get(`/bgv/${id('sneha.pillai')}`)).status, 200); assert.equal((await hr.get('/bgv')).status, 200);
    assert.equal((await own.post(`/bgv/${id('sneha.pillai')}/review`, REVIEW)).status, 403); // only HR verifies
    assert.ok(!bgv('sneha.pillai'), 'nothing was created by those attempts');
  });

  it('a draft saves with partial data; a submission needs everything, the consent, and refuses a full ID number', async () => {
    const own = await login('sneha.pillai'); const p = `/bgv/${id('sneha.pillai')}`;
    await own.post(`${p}/save`, { act: 'draft', id_type: 'Passport', id_last4: '4321' });
    assert.equal((bgv('sneha.pillai') as any).status, 'draft');
    await own.post(`${p}/save`, { act: 'submit', id_type: 'Passport', id_last4: '4321' });
    assert.equal((bgv('sneha.pillai') as any).status, 'draft', 'incomplete: stays a draft'); assert.match((await own.get(p)).text, /cannot be submitted yet/);
    await own.post(`${p}/save`, { act: 'submit', ...FULL, consent: '' }); assert.equal((bgv('sneha.pillai') as any).status, 'draft', 'consent is required');
    await own.post(`${p}/save`, { act: 'submit', ...FULL, id_last4: '987654321012' }); assert.equal((bgv('sneha.pillai') as any).status, 'draft', 'a full number is refused');
    const raw = (bgv('sneha.pillai') as any).data_enc as string; assert.ok(!raw.includes('987654321012') && !raw.includes('Example Works') && !raw.includes('Sampletown'), 'encrypted at rest');
    await own.post(`${p}/save`, { act: 'submit', ...FULL, id_last4: '4321' });
    const r = bgv('sneha.pillai') as any; assert.equal(r.status, 'submitted'); assert.ok(r.consent_at); assert.equal(r.consent_version, 'v1');
    assert.ok(!(await own.get(p)).text.includes('Save draft'), 'locked after submission'); // employee cannot edit now
    await own.post(`${p}/save`, { act: 'draft', ...FULL, address: 'changed after submit' });
    assert.ok(!JSON.stringify(r).includes('changed') && (bgv('sneha.pillai') as any).data_enc === r.data_enc, 'a locked form cannot be changed by the employee');
  });

  it('shows only the last four characters, masked; the HR queue lists status without any identifier', async () => {
    const hr = await login('priya.raman'); const page = await hr.get(`/bgv/${id('sneha.pillai')}`); assert.match(page.text, /•••• •••• 4321|value="4321"/);
    const q = await hr.get('/bgv'); assert.match(q.text, /Submitted: awaiting HR review/); assert.ok(!q.text.includes('4321') && !q.text.includes('Example Works'));
    assert.ok(actions('bgv.viewed').length >= 1 && actions('bgv.queue_viewed').length >= 1);
  });

  it('HR verifies, cannot complete until every check is resolved, sends it back for correction, edits, and completes', async () => {
    const hr = await login('priya.raman'); const own = await login('sneha.pillai'); const p = `/bgv/${id('sneha.pillai')}`;
    await hr.post(`${p}/complete`); assert.equal((bgv('sneha.pillai') as any).status, 'submitted', 'nothing resolved yet');
    await hr.post(`${p}/review`, { ...REVIEW, rv_identity_status: 'pending' });
    await hr.post(`${p}/complete`); assert.equal((bgv('sneha.pillai') as any).status, 'submitted', 'identity still pending');
    await hr.post(`${p}/correction`, { note: '' }); assert.equal((bgv('sneha.pillai') as any).status, 'submitted', 'a correction needs a message');
    await hr.post(`${p}/correction`, { note: 'Please give the employer duration in months' });
    let r = bgv('sneha.pillai') as any; assert.equal(r.status, 'correction'); assert.equal(r.correction_count, 1);
    const ep = await own.get(p); assert.match(ep.text, /Please give the employer duration in months/); assert.ok(!ep.text.includes('VIAMARK') && !ep.text.includes('FEEDBACKMARK') && !ep.text.includes('REMARKMARK'), 'the employee never sees the HR results');
    await own.post(`${p}/save`, { act: 'submit', ...FULL, emp_duration_1: '26 months' }); r = bgv('sneha.pillai') as any; assert.equal(r.status, 'submitted'); assert.equal(r.correction_note, null);
    await hr.post(`${p}/save`, { act: 'hr', ...FULL, emp_duration_1: '27 months', consent: '1' }); assert.equal((bgv('sneha.pillai') as any).status, 'submitted', 'HR edit keeps the status');
    await hr.post(`${p}/review`, REVIEW); await hr.post(`${p}/complete`);
    r = bgv('sneha.pillai') as any; assert.equal(r.status, 'complete'); assert.ok(r.completed_at && r.verified_by === id('priya.raman')); assert.equal(r.recommendation, 'cleared');
    assert.match((await own.get(p)).text, /complete/i);
    await hr.post(`${p}/reopen`); assert.equal((bgv('sneha.pillai') as any).status, 'submitted'); await hr.post(`${p}/complete`); assert.equal((bgv('sneha.pillai') as any).status, 'complete');
    await hr.post(`${p}/review`, { ...REVIEW, verification_date: addDays(today(), 3) }); assert.notEqual((bgv('sneha.pillai') as any).verification_date, addDays(today(), 3), 'a future verification date is refused');
  });

  it('audit entries record what happened and who, but never personal values or remarks', async () => {
    for (const a of ['bgv.draft_saved', 'bgv.submitted', 'bgv.review_saved', 'bgv.correction_requested', 'bgv.completed', 'bgv.edited_by_hr', 'bgv.reopened']) assert.ok(actions(a).length >= 1, a);
    const text = JSON.stringify(all("SELECT detail, action FROM audit_log WHERE action LIKE 'bgv.%' OR action = 'access.denied'"));
    for (const secret of ['4321', 'Example Works', 'Sampletown', 'Test Referee', 'REMARKMARK', 'VIAMARK', 'FEEDBACKMARK', 'Sample University', '90000', 'duration in months']) assert.ok(!text.includes(secret), `audit log must not contain ${secret}`);
    const rv = actions('bgv.review_saved').map((a) => JSON.parse(a.detail)); assert.ok(rv.some((d) => d.changes.identity?.old === 'pending' && d.changes.identity?.new === 'verified'), 'status changes are logged old to new'); assert.ok(rv.some((d) => d.remarks_or_feedback_edited === true));
    assert.equal(verifyAuditChain().ok, true);
  });

  it('review results are encrypted at rest too', () => { const r = bgv('sneha.pillai') as any; assert.ok(r.review_enc && !r.review_enc.includes('FEEDBACKMARK') && !r.review_enc.includes('VIAMARK')); });

  it('supporting documents: type and size limits, encrypted on disk, same access rule, audited', async () => {
    const own = await login('rohan.mehta'); const mgr = await login('anand.krishnan'); const hr = await login('priya.raman'); const p = `/bgv/${id('rohan.mehta')}`;
    const bad = new FormData(); bad.append('doc_type', 'Identity proof'); bad.append('file', new Blob([new Uint8Array([0x4d, 0x5a, 0, 0])]), 'tool.exe');
    await own.req('POST', `${p}/files`, undefined, { multipart: bad }); assert.ok(!bgv('rohan.mehta'), 'a disallowed type creates nothing');
    const fake = new FormData(); fake.append('doc_type', 'Identity proof'); fake.append('file', new Blob([new Uint8Array([1, 2, 3, 4])]), 'fake.png');
    await own.req('POST', `${p}/files`, undefined, { multipart: fake }); assert.equal(all('SELECT * FROM bgv_files').filter((f: any) => f.file_name === 'fake.png').length, 0, 'content must match the extension');
    await own.req('POST', `${p}/files`, undefined, { multipart: png() });
    const f = get('SELECT * FROM bgv_files WHERE bgv_id = ?', (bgv('rohan.mehta') as any).id)!; assert.equal(f.doc_type, 'Identity proof');
    assert.ok(!fs.readFileSync(path.join(process.env.DATA_DIR!, 'files', path.basename(f.file_path))).includes(Buffer.from('PNG')), 'stored encrypted');
    assert.equal((await own.get(`${p}/files/${f.id}`)).status, 200); assert.equal((await hr.get(`${p}/files/${f.id}`)).status, 200); assert.equal((await mgr.get(`${p}/files/${f.id}`)).status, 403);
    assert.ok(actions('bgv.file_added').length >= 1 && actions('bgv.file_viewed').length >= 2); assert.ok(!JSON.stringify(all("SELECT detail FROM audit_log WHERE action LIKE 'bgv.file%'")).includes('proof.png'), 'file names are not written to the audit log');
    const big = new FormData(); big.append('doc_type', 'Identity proof'); big.append('file', new Blob([new Uint8Array(11 * 1024 * 1024)]), 'big.pdf');
    assert.equal((await own.req('POST', `${p}/files`, undefined, { multipart: big })).status, 413);
    await own.post(`${p}/files/${f.id}/delete`); assert.equal(get('SELECT COUNT(*) n FROM bgv_files WHERE id = ?', f.id)!.n, 0); assert.ok(actions('bgv.file_removed').length >= 1);
  });

  it('links to the onboarding task "BGV report"; HR is offered to mark it done with a date; nothing is marked automatically; managers do not see BGV there', async () => {
    const hr = await login('priya.raman'); const own = await login('sneha.pillai'); const mgr = await login('anand.krishnan'); const who = id('sneha.pillai');
    const tpl = get("SELECT id FROM checklist_templates WHERE kind = 'onboarding' AND active = 1 ORDER BY id")!;
    await hr.post('/onboarding/cases', { employee_id: String(who), template_id: String(tpl.id), anchor_date: addDays(today(), -3) });
    const cs = get("SELECT id FROM checklist_cases WHERE employee_id = ? AND kind = 'onboarding' ORDER BY id DESC", who)!;
    run("INSERT INTO checklist_tasks (case_id, title, category, owner_role, due_date, status, required, sort) VALUES (?, 'BGV report', 'Compliance', 'HR', ?, 'pending', 1, 99)", cs.id, addDays(today(), 5));
    const t = get("SELECT id FROM checklist_tasks WHERE case_id = ? AND title = 'BGV report'", cs.id)!;
    const hp = await hr.get(`/onboarding/cases/${cs.id}`); assert.match(hp.text, /Background verification: <b>Complete<\/b>/); assert.match(hp.text, /Mark this task done/);
    const ep = await own.get(`/onboarding/cases/${cs.id}`); assert.match(ep.text, /Open my form/); assert.ok(!ep.text.includes('Mark this task done'));
    const mp = await mgr.get(`/onboarding/cases/${cs.id}`); assert.equal(mp.status, 200); assert.ok(!mp.text.includes('Background verification:'), 'a manager sees no BGV information');
    assert.equal((get('SELECT status FROM checklist_tasks WHERE id = ?', t.id) as any).status, 'pending', 'never marked automatically');
    await own.post(`/bgv/${who}/mark-task`, { task_id: String(t.id), done_on: today() }); assert.equal((get('SELECT status FROM checklist_tasks WHERE id = ?', t.id) as any).status, 'pending', 'employee cannot mark it');
    await hr.post(`/bgv/${who}/mark-task`, { task_id: String(t.id), done_on: addDays(today(), 9) }); assert.equal((get('SELECT status FROM checklist_tasks WHERE id = ?', t.id) as any).status, 'pending', 'bad date refused');
    await hr.post(`/bgv/${who}/mark-task`, { task_id: String(t.id), done_on: addDays(today(), -1) });
    const done = get('SELECT status, done_on FROM checklist_tasks WHERE id = ?', t.id)!; assert.equal(done.status, 'done'); assert.equal(done.done_on, addDays(today(), -1));
    assert.ok(actions('checklist.task_done').some((a) => /bgv_complete/.test(a.detail)));
  });

  it('is part of the personal-data export and of retention / anonymisation', async () => {
    const hr = await login('priya.raman'); const ex = JSON.parse((await hr.get(`/directory/${id('sneha.pillai')}/export`)).text);
    assert.equal(ex.background_verification.status, 'complete'); assert.equal(ex.background_verification.entries.id_last4, '4321'); assert.ok(!JSON.stringify(ex.background_verification).includes('987654321012')); assert.ok(actions('bgv.exported').length >= 1);
    assert.ok(get("SELECT 1 FROM retention_rules WHERE entity = 'bgv_records'"), 'a retention rule exists for BGV');
    // a throwaway leaver, so the demo people used by the other tests stay intact
    const { createEmployee } = await import('../src/lib.ts'); const lv = createEmployee({ first_name: 'Temp', last_name: 'Leaver', email: 'temp.leaver@urbanhabitat.test', designation: 'Analyst', department: 'Advisory', role: 'employee', join_date: '2015-01-01', manager_id: null } as any, { id: 0, label: 'test', ip: '' } as any).id;
    await hr.post(`/bgv/${lv}/save`, { act: 'hr', ...FULL }); const rec = get('SELECT id FROM bgv_records WHERE employee_id = ?', lv)!; await hr.req('POST', `/bgv/${lv}/files`, undefined, { multipart: png() });
    const fpath = get('SELECT file_path FROM bgv_files WHERE bgv_id = ?', rec.id)!.file_path as string; assert.ok(fs.existsSync(fpath) || fs.existsSync(path.join(process.env.DATA_DIR!, 'files', path.basename(fpath))));
    run("UPDATE employees SET status = 'left', left_at = ? WHERE id = ?", addDays(today(), -3000), lv);
    const dry = runRetention({ id: 0, label: 'test', ip: '' } as any, true); assert.ok(dry.find((o: any) => o.entity === 'bgv_records')!.affected >= 1); assert.ok(get('SELECT 1 FROM bgv_records WHERE employee_id = ?', lv), 'a dry run deletes nothing');
    runRetention({ id: 0, label: 'test', ip: '' } as any, false); assert.ok(!get('SELECT 1 FROM bgv_records WHERE employee_id = ?', lv), 'purged after the retention period'); assert.equal(get('SELECT COUNT(*) n FROM bgv_files WHERE bgv_id = ?', rec.id)!.n, 0);
    assert.ok(!fs.existsSync(path.join(process.env.DATA_DIR!, 'files', path.basename(fpath))), 'the attachment is gone from disk');
  });

  it('is found under the Onboarding tab, not as a separate menu item', async () => {
    const own = await login('rohan.mehta'); const home = (await own.get('/')).text; assert.ok(!/<nav[^>]*>[\s\S]*href="\/bgv"[\s\S]*<\/nav>/.test(home), 'no separate menu entry'); assert.match((await own.get('/onboarding')).text, new RegExp(`href="/bgv/${id('rohan.mehta')}"`));
    const hr = await login('priya.raman'); const op = (await hr.get('/onboarding')).text; assert.match(op, /href="\/bgv"/); assert.match(op, /Basecamp access/);
  });
});

describe('Onboarding: joining set-up group and per-employee input sheets', () => {
  const TITLES = ['BGV report', 'Email access', 'Unmaze app access', 'Basecamp access', 'Dropbox access', 'System (company / BYOD)'];
  let caseId = 0; const tid = (t: string) => get('SELECT id FROM checklist_tasks WHERE case_id = ? AND title = ?', caseId, t)!.id as number;
  const KEYS = ['email', 'unmaze', 'basecamp', 'dropbox', 'system'];
  const sheet = (e: number, k: string) => get<any>('SELECT * FROM employee_setup WHERE employee_id = ? AND item = ?', e, k);
  const noChecklist = () => get<any>("SELECT e.* FROM employees e WHERE e.status != 'left' AND e.is_active = 1 AND e.role = 'employee' AND (e.manager_id IS NULL OR e.manager_id != ?) AND NOT EXISTS (SELECT 1 FROM checklist_cases c WHERE c.employee_id = e.id) ORDER BY e.id", id('anand.krishnan'))!;
  it('groups the six items under the onboarding checklist with a summary, and links each to its sheet', async () => {
    const hr = await login('priya.raman'); const who = id('rohan.mehta');
    const tpl = get("SELECT id FROM checklist_templates WHERE kind = 'onboarding' AND active = 1 ORDER BY id")!;
    await hr.post('/onboarding/cases', { employee_id: String(who), template_id: String(tpl.id), anchor_date: addDays(today(), -2) });
    caseId = get("SELECT id FROM checklist_cases WHERE employee_id = ? AND kind = 'onboarding' ORDER BY id DESC", who)!.id as number;
    run('DELETE FROM checklist_tasks WHERE case_id = ?', caseId);
    TITLES.forEach((t, i) => run("INSERT INTO checklist_tasks (case_id, title, category, owner_role, due_date, status, required, sort, assignee_id) VALUES (?,?,?, 'HR', ?, 'pending', 1, ?, ?)", caseId, t, i === 0 ? 'Compliance' : i === 5 ? 'Equipment' : 'Access', addDays(today(), 5), i, id('priya.raman')));
    run("INSERT INTO checklist_tasks (case_id, title, category, owner_role, due_date, status, required, sort) VALUES (?, 'Welcome induction', 'Induction', 'Manager', ?, 'pending', 1, 9)", caseId, addDays(today(), 5));
    const page = (await hr.get(`/onboarding/cases/${caseId}`)).text;
    assert.match(page, /Joining set-up \(0\/6 done\)/); assert.match(page, /Other tasks/); assert.match(page, /Not filled in yet/);
    for (const t of TITLES) assert.ok(page.includes(`/onboarding/tasks/${tid(t)}/sheet`), `link for ${t}`);
    assert.ok(!page.includes(`/onboarding/tasks/${get('SELECT id FROM checklist_tasks WHERE case_id = ? AND title = ?', caseId, 'Welcome induction')!.id}/sheet`), 'other tasks have no sheet');
  });
  it('the old task link opens the employee\'s sheet; BGV goes to the BGV form', async () => {
    const hr = await login('priya.raman'); const rid = id('rohan.mehta');
    const r = await hr.get(`/onboarding/tasks/${tid('Email access')}/sheet`); assert.equal(r.status, 302); assert.equal(r.loc, `/onboarding/sheets/email/${rid}`);
    assert.equal((await hr.get(`/onboarding/sheets/bgv/${rid}`)).loc, `/bgv/${rid}`); assert.equal((await hr.get(`/onboarding/tasks/${tid('BGV report')}/sheet`)).status, 302);
    assert.equal((await (await login('anand.krishnan')).get(`/onboarding/sheets/bgv/${rid}`)).status, 403, 'managers never reach the BGV item');
    assert.equal((await hr.get('/onboarding/sheets/email/999999')).status, 404); assert.equal((await hr.get(`/onboarding/sheets/nonsense/${rid}`)).status, 404);
  });
  it('each sheet lists everyone for HR, a manager\'s team for a manager and only themselves for an employee, checklist or not', async () => {
    const hr = await login('priya.raman'); const nc = noChecklist(); assert.ok(nc, 'there is a person without an onboarding checklist');
    const staff = all<any>("SELECT id FROM employees WHERE status != 'left' AND is_active = 1");
    for (const k of KEYS) { const t = (await hr.get(`/onboarding/sheets/${k}`)).text; for (const e of staff) assert.ok(t.includes(`/onboarding/sheets/${k}/${e.id}`), `${k}: employee ${e.id} is listed`); }
    const t = (await hr.get('/onboarding/sheets/email')).text; assert.match(t, /Joining date/); assert.match(t, /Date access given/); assert.match(t, /Recorded/); assert.match(t, /Not recorded/); assert.match(t, new RegExp(fmtDateRx(nc.join_date)), 'the join date is shown when there is no checklist');
    const mgr = await login('anand.krishnan'); const mt = (await mgr.get('/onboarding/sheets/email')).text;
    assert.ok(mt.includes(`/onboarding/sheets/email/${id('rohan.mehta')}`) && mt.includes(`/onboarding/sheets/email/${id('sneha.pillai')}`) && mt.includes(`/onboarding/sheets/email/${id('anand.krishnan')}`)); assert.ok(!mt.includes(`/onboarding/sheets/email/${nc.id}`), 'not someone outside the team');
    assert.match(mt, /View sheet/); assert.ok(!mt.includes('Open sheet'));
    const own = await login('rohan.mehta'); const ot = (await own.get('/onboarding/sheets/email')).text; assert.ok(ot.includes(`/onboarding/sheets/email/${id('rohan.mehta')}`) && !ot.includes(`/onboarding/sheets/email/${id('sneha.pillai')}`));
    assert.equal((await mgr.get('/onboarding/sheets/bgv')).loc, `/bgv/${id('anand.krishnan')}`, 'BGV never lists people for a manager');
  });
  it('HR fills in and edits a sheet for someone with no checklist, with validation and an audit trail of old and new values', async () => {
    const hr = await login('priya.raman'); const nc = noChecklist(); const url = `/onboarding/sheets/email/${nc.id}`;
    const page = await hr.get(url); assert.equal(page.status, 200); assert.match(page.text, /Never type a password/); assert.match(page.text, /has no onboarding checklist/); assert.match(page.text, /not recorded/);
    assert.match((await hr.follow(await hr.post(url, { status: 'done', done_on: addDays(today(), 1), f_address: 'x@example.invalid' }))).text, /cannot be in the future/); assert.ok(!sheet(nc.id, 'email'), 'a future date saves nothing');
    assert.match((await hr.follow(await hr.post(url, { status: 'done', done_on: addDays(nc.join_date, -1), f_address: 'x@example.invalid' }))).text, /before the employee&#39;s joining date/); assert.ok(!sheet(nc.id, 'email'));
    assert.match((await hr.follow(await hr.post(url, { status: 'done', done_on: 'not-a-date' }))).text, /valid date/);
    await hr.post(url, { status: 'done', done_on: nc.join_date, f_address: nc.email, f_mfa: 'Yes', f_remarks: 'REMARKSET' });
    let s = sheet(nc.id, 'email'); assert.equal(s.status, 'done'); assert.equal(s.done_on, nc.join_date, 'HR can back-date to the joining date'); assert.equal(JSON.parse(s.data).address, nc.email);
    const list = (await hr.get('/onboarding/sheets/email')).text; assert.ok(list.includes(nc.email));
    const before = actions('setup.sheet_saved').length; await hr.post(url, { status: 'done', done_on: nc.join_date, f_address: nc.email, f_mfa: 'Yes', f_remarks: 'REMARKSET' }); assert.equal(actions('setup.sheet_saved').length, before, 'no change, no entry');
    await hr.post(url, { status: 'pending', f_address: nc.email, f_mfa: 'Yes', f_remarks: 'REMARKSET' }); s = sheet(nc.id, 'email'); assert.equal(s.status, 'pending'); assert.equal(s.done_on, null, 'the date is cleared when it is no longer done');
    await hr.post(url, { status: 'not_applicable', f_remarks: 'REMARKSET' }); assert.equal(sheet(nc.id, 'email').status, 'not_applicable'); await hr.post(url, { status: 'bogus', f_remarks: 'REMARKSET', f_address: '' }); assert.equal(sheet(nc.id, 'email').status, 'not_applicable', 'an unknown status is ignored');
    const evs = actions('setup.sheet_saved').map((a) => JSON.parse(a.detail)); const first = evs.find((e: any) => e.status?.new === 'done'); assert.ok(first, 'status change recorded'); assert.deepEqual(first.status, { old: 'not_recorded', new: 'done' }); assert.deepEqual(first.done_on, { old: null, new: nc.join_date });
    const reopen = evs.find((e: any) => e.status?.old === 'done' && e.status?.new === 'pending'); assert.deepEqual(reopen.done_on, { old: nc.join_date, new: null });
    const log = JSON.stringify(actions('setup.sheet_saved')); assert.match(log, /fields_changed/); assert.ok(!log.includes(nc.email) && !log.includes('REMARKSET'), 'field values are not in the audit log');
    // the other four items work the same, independently
    for (const k of ['unmaze', 'basecamp', 'dropbox', 'system']) { const r = await hr.get(`/onboarding/sheets/${k}/${nc.id}`); assert.equal(r.status, 200, k); }
    await hr.post(`/onboarding/sheets/basecamp/${nc.id}`, { status: 'done', f_projects: 'Not a real client', f_account: 'a@example.invalid' }); assert.equal(JSON.parse(sheet(nc.id, 'basecamp').data).projects, undefined, 'clients are not typed on the sheet; a posted value is ignored'); assert.equal(sheet(nc.id, 'dropbox'), undefined);
  });
  it('who can see and edit: employee, manager and assignee view, only HR edits, colleagues refused', async () => {
    const own = await login('rohan.mehta'); const mgr = await login('anand.krishnan'); const peer = await login('sneha.pillai'); const rid = id('rohan.mehta'); const url = `/onboarding/sheets/dropbox/${rid}`;
    const op = await own.get(url); assert.equal(op.status, 200); assert.ok(!op.text.includes('>Save<'), 'the employee only views'); assert.match(op.text, /Only HR fills it in/);
    assert.equal((await own.post(url, { status: 'done', f_folders: 'changed' })).status, 403); assert.equal((await mgr.get(url)).status, 200); assert.equal((await mgr.post(url, { status: 'done' })).status, 403);
    assert.equal((await peer.get(url)).status, 403); assert.equal((await peer.post(url, { status: 'done' })).status, 403); assert.equal(sheet(rid, 'dropbox'), undefined, 'refused edits save nothing');
    assert.ok(!(await mgr.get(`/onboarding/cases/${caseId}`)).text.includes(`/onboarding/tasks/${tid('BGV report')}/sheet`));
    assert.equal((await own.get(`/onboarding/tasks/${tid('BGV report')}/sheet`)).loc, `/onboarding/sheets/bgv/${rid}`); assert.equal((await own.get(`/onboarding/sheets/bgv/${rid}`)).loc, `/bgv/${rid}`, 'the employee reaches their own BGV form');
    run('UPDATE checklist_tasks SET assignee_id = ? WHERE id = ?', id('lakshmi.venkat'), tid('Unmaze app access')); const asg = await login('lakshmi.venkat');
    const ap = await asg.get(`/onboarding/sheets/unmaze/${rid}`); assert.equal(ap.status, 200); assert.ok(!ap.text.includes('>Save<')); assert.equal((await asg.post(`/onboarding/sheets/unmaze/${rid}`, { status: 'done' })).status, 403);
    run('UPDATE checklist_tasks SET assignee_id = ? WHERE id = ?', id('priya.raman'), tid('Unmaze app access'));
  });
  it('the Onboarding tab lists the six sheets in order; the picker shows all six for a person with no checklist and for one with a checklist', async () => {
    const hr = await login('priya.raman'); const lp = (await hr.get('/onboarding')).text; const rid = id('rohan.mehta'); const nc = noChecklist();
    const labels = ['BGV', 'Email access', 'Unmaze app access', 'Basecamp access', 'Dropbox access', 'System access']; let pos = lp.indexOf('Joining set-up sheets'); assert.ok(pos >= 0);
    for (const [i, key] of ['bgv', 'email', 'unmaze', 'basecamp', 'dropbox', 'system'].entries()) { const href = key === 'bgv' ? 'href="/bgv"' : `href="/onboarding/sheets/${key}"`; const at = lp.indexOf(href, pos); assert.ok(at > pos, `${labels[i]} is listed in order`); assert.ok(lp.slice(at, at + 120).includes(labels[i])); pos = at; }
    assert.match(lp, /Pick an employee/); assert.ok(lp.includes(`value="${rid}"`) && lp.includes(`value="${nc.id}"`), 'HR can pick anyone');
    for (const eid of [rid, nc.id]) { const pg = (await hr.get(`/onboarding?employee=${eid}`)).text; assert.match(pg, /: joining set-up/); assert.ok(!pg.includes('has no onboarding checklist yet'), 'no dead end');
      let p = pg.indexOf('joining set-up'); for (const l of labels) { const at = pg.indexOf(`<b>${l}</b>`, p); assert.ok(at > p, `${l} listed in order for ${eid}`); p = at; }
      assert.ok(pg.includes(`/bgv/${eid}`)); for (const k of KEYS) assert.ok(pg.includes(`/onboarding/sheets/${k}/${eid}`)); }
    assert.match((await hr.get(`/onboarding?employee=${nc.id}`)).text, /Done|Pending|Not applicable|Not recorded/);
    assert.match((await hr.get('/onboarding?employee=999999')).text, /Pick an employee/);
    const mgr = await login('anand.krishnan'); const mp = (await mgr.get(`/onboarding?employee=${rid}`)).text; assert.match(mp, /joining set-up/); assert.match(mp, /not shown to managers/); assert.ok(!mp.includes(`/bgv/${rid}`), 'no BGV link for a manager');
    assert.ok(!(await mgr.get(`/onboarding?employee=${nc.id}`)).text.includes(`/onboarding/sheets/email/${nc.id}`), 'a manager cannot pick someone outside their team');
    const emp = await login('sneha.pillai'); assert.ok(!(await emp.get('/onboarding')).text.includes('Pick an employee'), 'an employee without a team has no picker');
  });
  it('the employee profile in the Directory carries all the onboarding links', async () => {
    const hr = await login('priya.raman'); const rid = id('rohan.mehta'); const pg = (await hr.get(`/directory/${rid}`)).text;
    assert.match(pg, /<h2>Onboarding<\/h2>/); for (const k of KEYS) assert.ok(pg.includes(`/onboarding/sheets/${k}/${rid}`), k); assert.ok(pg.includes(`/bgv/${rid}`) && pg.includes(`/onboarding/cases/${caseId}`));
    const mgr = await login('anand.krishnan'); const mp = (await mgr.get(`/directory/${rid}`)).text; assert.ok(mp.includes(`/onboarding/sheets/email/${rid}`)); assert.ok(!mp.includes(`/bgv/${rid}`), 'no BGV link for a manager');
    const peer = await login('sneha.pillai'); assert.ok(!(await peer.get(`/directory/${rid}`)).text.includes('<h2>Onboarding</h2>'), 'a colleague sees no onboarding card');
    const own = await login('rohan.mehta'); assert.match((await own.get(`/directory/${rid}`)).text, /View sheet/);
  });
  it('checklist task and sheet stay one set of facts: a task action updates the sheet; a sheet change is offered to HR and applied only when confirmed', async () => {
    const hr = await login('priya.raman'); const mgr = await login('anand.krishnan'); const rid = id('rohan.mehta'); const own = await login('rohan.mehta');
    // task -> sheet (automatic)
    const em = tid('Email access'); await hr.post(`/onboarding/tasks/${em}/complete`, { done_on: addDays(today(), -1), note: '' });
    assert.equal((get('SELECT status, done_on FROM checklist_tasks WHERE id = ?', em) as any).done_on, addDays(today(), -1));
    assert.deepEqual([sheet(rid, 'email').status, sheet(rid, 'email').done_on], ['done', addDays(today(), -1)], 'completing the task marks the sheet done with the same date');
    assert.match((await hr.get(`/onboarding/cases/${caseId}`)).text, /Joining set-up \(1\/6 done\)/); assert.match((await hr.get(`/onboarding/sheets/email/${rid}`)).text, new RegExp(fmtDateRx(addDays(today(), -1))));
    await hr.post(`/onboarding/tasks/${em}/done-date`, { done_on: addDays(today(), -2) }); assert.equal(sheet(rid, 'email').done_on, addDays(today(), -2), 'editing the task date moves the sheet date');
    await hr.post(`/onboarding/tasks/${em}/edit`, { status: 'pending', note: '' }); assert.deepEqual([sheet(rid, 'email').status, sheet(rid, 'email').done_on], ['pending', null], 'reopening the task reopens the sheet');
    const synced = actions('setup.status_synced').map((a) => JSON.parse(a.detail)); assert.ok(synced.length >= 3 && synced.every((e: any) => e.source === 'checklist_task' && e.item === 'email'));
    // the sheet's own details survive a task change
    // sheet -> task (offered, HR confirms)
    const url = `/onboarding/sheets/system/${rid}`; const st = tid('System (company / BYOD)');
    await hr.post(url, { status: 'done', done_on: addDays(today(), -1), f_remarks: 'Laptop X' });
    assert.equal((get('SELECT status FROM checklist_tasks WHERE id = ?', st) as any).status, 'pending', 'saving the sheet never changes the task by itself');
    const pg = await hr.get(url); assert.match(pg.text, /does not match this sheet/); assert.match(pg.text, /Make the task match this sheet/);
    assert.ok(!(await mgr.get(url)).text.includes('Make the task match'), 'a manager gets no offer'); assert.ok(!(await own.get(url)).text.includes('Make the task match'));
    assert.equal((await mgr.post(`${url}/match-task`, { done_on: addDays(today(), -1) })).status, 403);
    assert.match((await hr.follow(await hr.post(`${url}/match-task`, { done_on: addDays(today(), 1) }))).text, /future/); assert.equal((get('SELECT status FROM checklist_tasks WHERE id = ?', st) as any).status, 'pending');
    await hr.post(`${url}/match-task`, { done_on: addDays(today(), -1) }); const done = get<any>('SELECT * FROM checklist_tasks WHERE id = ?', st); assert.equal(done.status, 'done'); assert.equal(done.done_on, addDays(today(), -1)); assert.ok(!(await hr.get(url)).text.includes('Make the task match'), 'nothing left to match');
    assert.ok(actions('setup.task_matched').length >= 1);
    await hr.post(url, { status: 'pending', f_remarks: 'Laptop X' }); assert.match((await hr.get(url)).text, /does not match this sheet/); await hr.post(`${url}/match-task`, {}); assert.equal((get('SELECT status, done_on FROM checklist_tasks WHERE id = ?', st) as any).status, 'pending');
    await hr.post(url, { status: 'not_applicable', f_remarks: 'Laptop X' }); await hr.post(`${url}/match-task`, {}); assert.equal((get('SELECT status FROM checklist_tasks WHERE id = ?', st) as any).status, 'skipped');
    assert.equal(JSON.parse(sheet(rid, 'system').data).remarks, 'Laptop X', 'details are untouched by task changes');
  });
  it('moves the old per-task sheets onto the per-employee structure with a backup, without touching checklists, and is safe to repeat', async () => {
    const { migrateSetupSheets } = await import('../src/setupmigrate.ts'); const rid = id('rohan.mehta'); const bt = tid('Basecamp access'); const dt = tid('Dropbox access');
    run('DELETE FROM employee_setup WHERE employee_id = ?', rid);
    run("UPDATE checklist_tasks SET status = 'done', done_on = ? WHERE id = ?", addDays(today(), -1), dt);
    run('INSERT OR REPLACE INTO setup_sheets (task_id, data, updated_by, updated_at) VALUES (?,?,?,?)', bt, JSON.stringify({ account: 'old@example.invalid', level: 'Full access' }), id('priya.raman'), '2026-01-02T03:04:05.000Z');
    run('INSERT OR REPLACE INTO setup_sheets (task_id, data, updated_by, updated_at) VALUES (?,?,?,?)', dt, JSON.stringify({ account: 'old2@example.invalid' }), id('priya.raman'), '2026-01-03T03:04:05.000Z');
    const snap = JSON.stringify(all('SELECT * FROM checklist_tasks ORDER BY id')) + JSON.stringify(all('SELECT * FROM checklist_cases ORDER BY id'));
    const r = migrateSetupSheets(); assert.equal(r.moved, 2); assert.ok(r.backup && fs.existsSync(r.backup), 'a backup was taken first');
    assert.equal(sheet(rid, 'basecamp').status, 'pending'); assert.equal(JSON.parse(sheet(rid, 'basecamp').data).account, 'old@example.invalid'); assert.equal(sheet(rid, 'basecamp').updated_at, '2026-01-02T03:04:05.000Z');
    assert.deepEqual([sheet(rid, 'dropbox').status, sheet(rid, 'dropbox').done_on], ['done', addDays(today(), -1)], 'status and date come from the task, nothing is invented');
    assert.equal(sheet(rid, 'unmaze'), undefined, 'no sheet for an item that never had one');
    assert.equal(snap, JSON.stringify(all('SELECT * FROM checklist_tasks ORDER BY id')) + JSON.stringify(all('SELECT * FROM checklist_cases ORDER BY id')), 'checklists and tasks are unchanged');
    assert.equal(get<any>('SELECT COUNT(*) n FROM setup_sheets WHERE task_id IN (?, ?)', bt, dt).n, 2, 'the old table is kept');
    const again = migrateSetupSheets(); assert.equal(again.moved, 0); assert.equal(again.backup, null); const ev = actions('setup.migrated'); assert.equal(ev.length, 1); assert.ok(!ev[0].detail.includes('example.invalid'));
    run('DELETE FROM setup_sheets WHERE task_id IN (?, ?)', bt, dt);
  });
  it('the personal-data export includes the set-up sheets', async () => {
    const hr = await login('priya.raman'); const rid = id('rohan.mehta'); await hr.post(`/onboarding/sheets/email/${rid}`, { status: 'done', done_on: addDays(today(), -1), f_address: 'rohan.mehta@urbanhabitat.test' });
    const ex = JSON.parse((await hr.get(`/directory/${rid}/export`)).text); const em = ex.joining_setup_sheets.find((x: any) => x.item === 'email'); assert.equal(em.status, 'done'); assert.equal(em.date_access_given, addDays(today(), -1)); assert.equal(em.details.address, 'rohan.mehta@urbanhabitat.test');
  });
});

describe('Joining set-up fields and the printed BGV report', () => {
  const sheet = (e: number, k: string) => get<any>('SELECT * FROM employee_setup WHERE employee_id = ? AND item = ?', e, k);
  const person = async (email: string) => { const { createEmployee } = await import('../src/lib.ts'); const made = createEmployee({ first_name: 'Report', last_name: email.split('.')[0], email, designation: 'Consultant', department: 'Test', location: 'Chennai', employment_type: 'Full-time', join_date: addDays(today(), -30), manager_id: null, role: 'employee' } as any, { id: null, label: 'test' } as any); return get<any>('SELECT * FROM employees WHERE id = ?', made.id)!; };
  it('request date and the pre-filled work email; all client access comes from Client Operations and is not typed on the sheet', async () => {
    const hr = await login('priya.raman'); const e = await person('fields.check@urbanhabitat.test'); const url = `/onboarding/sheets/unmaze/${e.id}`;
    run("INSERT OR IGNORE INTO clients (name, status) VALUES ('Acme Sheet Client', 'Existing'), ('Beta Sheet Client', 'New'), ('Gone Sheet Client', 'Exit')");
    let pg = (await hr.get(url)).text; assert.ok(pg.includes(`value="${e.email}"`), 'the account starts as the work email'); assert.match(pg, /Email request date/); assert.match(pg, /Employee code/); assert.match(pg, /BGV status/);
    assert.match(pg, /No client access recorded in Client Operations/); assert.ok(!pg.includes('name="f_role"') && !pg.includes('name="f_scope"'), 'level and clients are not typed on the sheet');
    await hr.post(url, { status: '', f_account: e.email }); assert.equal(sheet(e.id, 'unmaze'), undefined, 'saving an untouched sheet records nothing');
    assert.match((await hr.follow(await hr.post(url, { status: 'pending', f_request_date: addDays(today(), 2) }))).text, /not in the future/); assert.equal(sheet(e.id, 'unmaze'), undefined);
    await hr.post(url, { status: 'pending', f_request_date: addDays(today(), -3), f_account: e.email });
    assert.equal(JSON.parse(sheet(e.id, 'unmaze').data).request_date, addDays(today(), -3));
    // what Client Operations records
    const give = (system: string, client: string, value: string, given: string | null) => {
      run('INSERT OR IGNORE INTO ops_access_col (system, person, employee_id, sort) VALUES (?,?,?,900)', system, 'Fields Check', e.id);
      run('INSERT OR IGNORE INTO ops_access_row (system, item, client_id, sort) VALUES (?,?,(SELECT id FROM clients WHERE name = ?),900)', system, client, client);
      run('INSERT OR REPLACE INTO ops_access_cell (row_id, col_id, value, given) VALUES ((SELECT id FROM ops_access_row WHERE system = ? AND item = ?), (SELECT id FROM ops_access_col WHERE system = ? AND employee_id = ?), ?, ?)', system, client, system, e.id, value, given);
    };
    give('unmaze', 'Acme Sheet Client', 'Level 3', addDays(today(), -2)); give('unmaze', 'Beta Sheet Client', 'Level 5', null); give('unmaze', 'Gone Sheet Client', 'Level 1', null);
    give('basecamp', 'Acme Sheet Client', 'Y', addDays(today(), -1)); give('basecamp', 'Beta Sheet Client', 'N', null); give('dropbox', 'Beta Sheet Client', 'Y', null);
    pg = (await hr.get(url)).text; for (const re of [/Acme Sheet Client<\/a>/, /Beta Sheet Client<\/a>/, /Gone Sheet Client <span class="badge bad">exited/, /Level 3/, /Level 5/]) assert.match(pg, re);
    assert.match(pg, new RegExp(`Level 5</td><td>${fmtDateRx(e.join_date)}</td>`), 'no date entered: the joining date');
    const list = (await hr.get('/onboarding/sheets/unmaze')).text; assert.match(list, /Client access/); assert.match(list, /Acme Sheet Client \(Level 3, /); assert.match(list, new RegExp(`Beta Sheet Client \\(Level 5, ${fmtDateRx(e.join_date)}\\)`));
    const bc = (await hr.get(`/onboarding/sheets/basecamp/${e.id}`)).text; assert.match(bc, /Acme Sheet Client/); assert.ok(!bc.includes('Beta Sheet Client'), 'access that was not given is not listed');
    assert.match((await hr.get('/onboarding/sheets/dropbox')).text, /<li>Beta Sheet Client \(/);
    // an untouched sheet of these three reads as done on the joining date; a pending or recorded one is left as it is
    const sys = (await hr.get(`/onboarding/sheets/basecamp/${e.id}`)).text; assert.match(sys, /<option value="done" selected>Done/); assert.match(sys, new RegExp(`name="done_on" value="${e.join_date}"`)); assert.equal(sheet(e.id, 'basecamp'), undefined, 'nothing is written by looking');
    assert.match((await hr.get(`/onboarding/sheets/system/${e.id}`)).text, /<option value="" selected>— not recorded —/, 'the other sheets have no default');
    // details typed before access moved to Client Operations are kept, not shown
    run("INSERT INTO employee_setup (employee_id, item, status, done_on, data, updated_by, updated_at) VALUES (?, 'basecamp', 'pending', NULL, ?, NULL, ?)", e.id, JSON.stringify({ projects: 'Earlier Entry' }), today());
    assert.ok(!(await hr.get(`/onboarding/sheets/basecamp/${e.id}`)).text.includes('Earlier Entry'));
    await hr.post(`/onboarding/sheets/basecamp/${e.id}`, { status: 'pending', f_account: 'work@example.invalid' }); const kept = JSON.parse(sheet(e.id, 'basecamp').data); assert.deepEqual([kept.projects, kept.account], ['Earlier Entry', 'work@example.invalid']);
    run('DELETE FROM ops_access_col WHERE employee_id = ?', e.id);
    assert.match((await hr.get(`/onboarding/sheets/system/${e.id}`)).text, /Configuration date/);
  });
  it('the report prints the template sections for HR only, without ID numbers, address or phone', async () => {
    const hr = await login('priya.raman'); const e = await person('printed.report@urbanhabitat.test'); const url = `/bgv/${e.id}/report`;
    assert.equal((await hr.get(url)).loc, `/bgv/${e.id}`, 'nothing to print before the form is filled'); assert.ok(!(await hr.get(`/bgv/${e.id}`)).text.includes(url), 'no print icon yet');
    await hr.post(`/bgv/${e.id}/save`, { act: 'hr', id_type: 'Aadhaar', id_last4: '9911', address: 'ADDRMARK Street', addr_proof_type: 'Passport', emp_employer_1: 'Prior Co', emp_duration_1: '2 years', emp_designation_1: 'Assistant', edu_degree_1: 'B.Com', edu_institution_1: 'Some University', edu_year_1: '2011', ref_name_1: 'Ref Person', ref_phone_1: '9876543210', ref_rel_1: 'Partner' });
    assert.ok((await hr.get(`/bgv/${e.id}`)).text.includes(url), 'the print icon is on the BGV sheet');
    let r = await hr.get(url); assert.equal(r.status, 200); assert.match(r.text, /Draft: verification not yet completed/);
    await hr.post(`/bgv/${e.id}/review`, { position: 'Consultant', verification_date: today(), rv_identity_status: 'verified', rv_address_status: 'not_verified', rv_emp_status_1: 'verified', rv_edu_status_1: 'verified', rv_reference_status: 'verified', rv_ref_feedback_1: 'Good to work with', recommendation: 'cleared' });
    r = await hr.get(url); for (const re of [/Background Verification Report/, /Candidate Details/, /Verification Summary/, /Employment History/, /Education Verification/, /Reference Feedback/, /Final Recommendation/, /Prior Co/, /Some University/, /Ref Person – Partner/, /Good to work with/, /☒ Verified/, /☒ Not Verified/, /☒ Cleared for Onboarding/, /☐ Not Recommended/, /Verified By:/, /Confidential \| For Internal Use Only/]) assert.match(r.text, re);
    for (const secret of ['9911', 'ADDRMARK', '9876543210']) assert.ok(!r.text.includes(secret), secret);
    assert.ok(actions('bgv.report_opened').length >= 2);
    const other = await login('anand.krishnan'); assert.equal((await other.get(url)).status, 403);
    await hr.post(`/bgv/${e.id}/complete`, {}); r = await hr.get(url); assert.ok(!r.text.includes('Draft:'), 'a completed report is not a draft'); assert.match(r.text, /Verified By:<\/b> Priya Raman/);
  });
});

describe('Joining set-up: bulk Excel download and upload', () => {
  const dl = async (c: any, p: string) => { const r = await fetch(base + p, { headers: { cookie: c.cookie } }); return { status: r.status, type: r.headers.get('content-type') ?? '', buf: Buffer.from(await r.arrayBuffer()), disp: r.headers.get('content-disposition') ?? '' }; };
  const up = (c: any, p: string, buf: Buffer, extra: Record<string, string> = {}, name = 'setup.xlsx') => { const fd = new FormData(); for (const [k, v] of Object.entries(extra)) fd.append(k, v); fd.append('file', new Blob([new Uint8Array(buf)]), name); return c.req('POST', p, undefined, { multipart: fd }); };
  const load = async (buf: Buffer) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any); return wb; };
  const colOf = (ws: any, header: string): number => { let n = 0; ws.getRow(1).eachCell((c: any, i: number) => { if (String(c.value).trim() === header) n = i; }); assert.ok(n, `column ${header}`); return n; };
  const rowOf = (ws: any, code: string): number => { let n = 0; ws.eachRow((r: any, i: number) => { if (i > 1 && r.getCell(1).value === code) n = i; }); assert.ok(n, `row ${code}`); return n; };
  const E = (email: string) => get<any>('SELECT * FROM employees WHERE id = ?', id(email))!;
  const S_ = (e: number, k: string) => get<any>('SELECT * FROM employee_setup WHERE employee_id = ? AND item = ?', e, k);
  const dmy = (d: string) => { const [y, m, dd] = d.split('-'); return `${dd}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`; };
  const fresh = async () => { const hr = await login('priya.raman'); const r = await dl(hr, '/onboarding/setup.xlsx'); const wb = await load(r.buf); return { hr, wb, ws: wb.getWorksheet('Set-up')! }; };
  const out = async (wb: any) => Buffer.from(await wb.xlsx.writeBuffer());
  const total = () => get<any>('SELECT COUNT(*) n FROM employee_setup')!.n as number;
  const preview = async (hr: any, wb: any, extra: Record<string, string> = {}) => { const r = await up(hr, '/onboarding/setup/import/preview', await out(wb), extra); assert.equal(r.status, 200); return r.text as string; };

  it('download: HR only, one row per current employee, pre-filled, with drop-downs, live-formula summary and an About sheet; no BGV content', async () => {
    const hr = await login('priya.raman'); const mgr = await login('anand.krishnan'); const emp = await login('rohan.mehta');
    for (const c of [mgr, emp]) { assert.equal((await dl(c, '/onboarding/setup.xlsx')).status, 403); assert.equal((await c.get('/onboarding/setup/import')).status, 403); }
    const target = E('lakshmi.venkat'); await hr.post(`/onboarding/sheets/email/${target.id}`, { status: 'done', done_on: target.join_date, f_address: target.email, f_mfa: 'Yes' });
    await hr.post(`/onboarding/sheets/basecamp/${target.id}`, { status: 'pending', f_account: '=cmd|"/c calc"!A1' });
    const r = await dl(hr, '/onboarding/setup.xlsx'); assert.equal(r.status, 200); assert.match(r.type, /spreadsheetml/); assert.match(r.disp, /joining-setup-all-/);
    const wb = await load(r.buf); assert.deepEqual(wb.worksheets.map((w) => w.name), ['Set-up', 'Lists', 'Summary', 'About']); const ws = wb.getWorksheet('Set-up')!;
    const heads: string[] = []; ws.getRow(1).eachCell((c: any) => heads.push(String(c.value)));
    for (const h of ['Employee code', 'Name (reference)', 'Joining date (reference)', 'BGV status (reference only)', 'Email access – Status', 'Email access – Date access given', 'Email access – Email address created', 'Email access – Two-step verification switched on', 'Unmaze app access – Email request date', 'Unmaze app access – Client access (from Client Operations, reference only)', 'Basecamp access – Client access (from Client Operations, reference only)', 'Dropbox access – Permission', 'System access – Configuration date']) assert.ok(heads.includes(h), h);
    assert.ok(!heads.some((h) => /^BGV –/.test(h)) && heads.filter((h) => /bgv/i.test(h)).length === 1, 'only a BGV status for reference');
    const staff = all<any>("SELECT code FROM employees WHERE status != 'left' AND is_active = 1"); assert.equal(ws.rowCount - 1, staff.length); for (const s of staff) rowOf(ws, s.code);
    const rr = rowOf(ws, target.code); assert.equal(ws.getCell(rr, colOf(ws, 'Email access – Status')).value, 'Done'); const dcell = ws.getCell(rr, colOf(ws, 'Email access – Date access given')); assert.ok(dcell.value instanceof Date && dcell.value.toISOString().slice(0, 10) === target.join_date); assert.match(String(dcell.numFmt), /dd-mmm-yyyy/);
    assert.equal(ws.getCell(rr, colOf(ws, 'Email access – Email address created')).value, target.email); assert.equal(ws.getCell(rr, colOf(ws, 'Email access – Two-step verification switched on')).value, 'Yes');
    assert.equal(ws.getCell(rr, colOf(ws, 'Basecamp access – Account (email) invited')).value, "'=cmd|\"/c calc\"!A1", 'a leading = is neutralised');
    assert.equal(ws.getCell(rr, colOf(ws, 'Email access – Status')).dataValidation.type, 'list'); assert.equal(ws.getCell(rr, colOf(ws, 'Dropbox access – Permission')).dataValidation.type, 'list'); assert.equal(ws.getCell(rr, colOf(ws, 'Email access – Two-step verification switched on')).dataValidation.type, 'list');
    assert.equal(ws.views[0].state, 'frozen'); assert.equal(ws.views[0].ySplit, 1);
    const sm = wb.getWorksheet('Summary')!; const f = sm.getCell(2, 2).value as any; assert.match(f.formula, /^COUNTIF\('Set-up'!/); assert.equal(typeof (sm.getCell(sm.rowCount - 2, 2).value as any).formula, 'string', 'totals are formulas'); assert.match(JSON.stringify(sm.getRow(sm.rowCount).values), /COUNTA/);
    assert.match(String(wb.getWorksheet('About')!.getCell(1, 2).value), /Confidential/);
    const one = await load((await dl(hr, '/onboarding/setup.xlsx?item=dropbox')).buf); const oh: string[] = []; one.getWorksheet('Set-up')!.getRow(1).eachCell((c: any) => oh.push(String(c.value))); assert.ok(oh.some((h) => /^Dropbox access/.test(h)) && !oh.some((h) => /^Email access/.test(h)), 'a per-item download has only that item');
    assert.ok(actions('setup.exported').length >= 2); assert.ok(!JSON.stringify(actions('setup.exported')).includes('example.invalid'));
    const lp = (await hr.get('/onboarding')).text; assert.match(lp, /Download template \/ current data \(Excel\)/); assert.match(lp, /Upload Excel/); assert.match((await hr.get('/onboarding/sheets/email')).text, /Download this sheet \(Excel\)/);
    assert.ok(!(await mgr.get('/onboarding')).text.includes('Upload Excel'), 'HR only');
  });

  it('round trip: the unchanged download re-uploads with nothing to change (including neutralised text) and nothing is saved by a preview', async () => {
    const { hr, wb } = await fresh(); const before = total(); const t = await preview(hr, wb);
    assert.match(t, /<b>0<\/b> sheet\(s\) to change/); assert.ok(!t.includes('from Client Operations'), 'the reference columns are not reported as unknown'); assert.match(t, /Nothing has been saved yet/); assert.ok(!t.includes('Save 0'), 'nothing to confirm'); assert.equal(total(), before);
    const prev = actions('setup.bulk_previewed').at(-1)!; assert.match(prev.detail, /rows_read/);
  });

  it('every validation rule is applied and every skipped row or cell is named; blank cells change nothing', async () => {
    const { hr, wb, ws } = await fresh(); const c = (e: any, h: string) => ws.getCell(rowOf(ws, e.code), colOf(ws, h));
    const A = E('rohan.mehta'), B = E('sneha.pillai'), C = E('arjun.das'), D = E('meera.iyer'), F = E('aditi.sharma'), G = E('divya.nair'), H = E('karthik.subramanian');
    c(A, 'Email access – Status').value = 'bogus';                                   // invalid status
    c(B, 'Unmaze app access – Status').value = 'Done'; c(B, 'Unmaze app access – Date access given').value = new Date(`${addDays(today(), 3)}T00:00:00Z`); // future
    c(C, 'Dropbox access – Status').value = 'Done'; c(C, 'Dropbox access – Date access given').value = dmy(addDays(C.join_date, -1));          // before joining
    c(D, 'System access – Status').value = 'Done';                                   // done without a date
    c(F, 'Email access – Remarks').value = 'x'.repeat(500);                          // over length
    c(F, 'Email access – Email address created').value = 'password: Hunter22';       // looks like a password
    c(G, 'Unmaze app access – Account / user name').value = '482913';                // looks like a one-time code
    c(H, 'Dropbox access – Permission').value = 'Superuser';                          // not an option
    c(H, 'Email access – Two-step verification switched on').value = 'Maybe';         // not yes/no
    c(H, 'Email access – Date access given').value = 'yesterday';                    // wrong format
    c(H, 'Dropbox access – Status').value = { formula: '1+1' } as any;               // formula cell
    const L = ws.addRow([]); L.getCell(1).value = A.code; L.getCell(colOf(ws, 'Email access – Status')).value = 'Pending';   // duplicate row
    ws.addRow(['ZZ-NOPE-999']);                                                      // unknown code
    const t = await preview(hr, wb);
    for (const re of [/is not a status/, /is in the future/, /is before the joining date/, /Done needs a date/, /the limit is 400/, /looks like a password or a one-time code/, /is not one of Restricted, Admin/, /is not one of Yes, No/, /is not a valid date/, /contains a formula/, /Duplicate of row \d+/, /Unknown employee code/]) assert.match(t, re);
    assert.ok(t.includes('Email access (item skipped for') && t.includes('Row'), 'skips name the row, the code and the cell'); assert.ok(!t.includes('Hunter22') && !t.includes('482913'), 'refused secrets are not echoed back');
    assert.match(t, /Done without a date: not accepted/); assert.match(t, /<b>0<\/b> sheet\(s\) to change/);
    // option: Done with no date is accepted and recorded as not recorded
    const wb2 = (await fresh()); const ws2 = wb2.ws; const c2 = (e: any, h: string) => ws2.getCell(rowOf(ws2, e.code), colOf(ws2, h)); c2(D, 'System access – Status').value = 'Done';
    const t2 = await preview(wb2.hr, wb2.wb, { blank_dates: '1' }); assert.match(t2, /Done without a date: accepted/); assert.match(t2, /<b>1<\/b> sheet\(s\) to change/); assert.match(t2, /Pending → Done|Not recorded → Done/);
    // accepted date forms: a real Excel date, dd-mmm-yyyy text, ISO text, an Excel serial number
    const w3 = await fresh(); const c3 = (e: any, h: string) => w3.ws.getCell(rowOf(w3.ws, e.code), colOf(w3.ws, h)); const ok = (e: any) => (e.join_date > addDays(today(), -5) ? e.join_date : addDays(today(), -2));
    const eA = E('rohan.mehta'), eB = E('sneha.pillai'), eC = E('arjun.das'), eD = E('meera.iyer');
    for (const [e, v] of [[eA, new Date(`${ok(eA)}T00:00:00Z`)], [eB, dmy(ok(eB))], [eC, ok(eC)], [eD, Math.round((Date.parse(`${ok(eD)}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86400000)]] as Array<[any, any]>) { c3(e, 'Basecamp access – Status').value = 'Done'; c3(e, 'Basecamp access – Date access given').value = v; }
    const t3 = await preview(w3.hr, w3.wb); assert.match(t3, /<b>4<\/b> sheet\(s\) to change/); assert.ok(!t3.includes('is not a valid date'));
    // blank cells change nothing: a row with only one cell filled leaves the person\'s other values alone
    const keep = E('lakshmi.venkat'); const w4 = await fresh(); w4.ws.getCell(rowOf(w4.ws, keep.code), colOf(w4.ws, 'Email access – Remarks')).value = 'Added remark'; const t4 = await preview(w4.hr, w4.wb); assert.match(t4, /<b>1<\/b> sheet\(s\) to change/); assert.match(t4, /Remarks: — → Added remark/); assert.ok(!t4.includes(`${keep.email} →`), 'the address is not touched');
    const w5 = await fresh(); w5.ws.getCell(rowOf(w5.ws, keep.code), colOf(w5.ws, 'Email access – Status')).value = 'Not recorded'; assert.match(await preview(w5.hr, w5.wb), /cannot be set back to Not recorded/);
  });

  it('confirm saves in one transaction after a backup, with audit entries holding counts and statuses only; a failed save changes nothing', async () => {
    const { hr, wb, ws } = await fresh(); const A = E('arjun.das'), B = E('meera.iyer'); const setC = (e: any, h: string, v: any) => { ws.getCell(rowOf(ws, e.code), colOf(ws, h)).value = v; };
    const day = (e: any) => (e.join_date > addDays(today(), -4) ? e.join_date : addDays(today(), -4));
    setC(A, 'Dropbox access – Status', 'Done'); setC(A, 'Dropbox access – Date access given', dmy(day(A))); setC(A, 'Dropbox access – Remarks', 'FOLDERMARK'); setC(A, 'Dropbox access – Permission', 'Admin');
    setC(B, 'Dropbox access – Status', 'Pending'); setC(B, 'Dropbox access – Account (email) invited', 'sn@example.invalid');
    const t = await preview(hr, wb); assert.match(t, /<b>2<\/b> sheet\(s\) to change/); const token = /name="token" value="([^"]+)"/.exec(t)![1]; assert.equal(S_(A.id, 'dropbox'), undefined, 'the preview saved nothing');
    // a failed save (a database error part-way) rolls everything back
    run("CREATE TRIGGER t_bulk_fail BEFORE INSERT ON employee_setup WHEN NEW.employee_id = " + B.id + " AND NEW.item = 'dropbox' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const fail = await hr.follow(await hr.post('/onboarding/setup/import/apply', { token })); assert.match(fail.text, /nothing was changed/); assert.equal(S_(A.id, 'dropbox'), undefined, 'the first change was rolled back'); assert.equal(S_(B.id, 'dropbox'), undefined); assert.ok(actions('setup.bulk_failed').length >= 1);
    run('DROP TRIGGER t_bulk_fail'); assert.match((await hr.follow(await hr.post('/onboarding/setup/import/apply', { token }))).text, /preview has expired/, 'a token is single-use');
    const t2 = await preview(hr, wb); const token2 = /name="token" value="([^"]+)"/.exec(t2)![1];
    const other = await login('karthik.subramanian'); assert.match((await other.follow(await other.post('/onboarding/setup/import/apply', { token: token2 }))).text, /preview has expired/, 'another user cannot use the token'); assert.equal(S_(A.id, 'dropbox'), undefined);
    const backupsBefore = fs.readdirSync(path.join(tmp, 'backups')).filter((f) => f.includes('setup-upload')).length;
    const ok = await hr.follow(await hr.post('/onboarding/setup/import/apply', { token: token2 })); assert.match(ok.text, /Saved 2 sheet\(s\) for 2 people/); assert.match(ok.text, /A backup was taken first/);
    assert.ok(fs.readdirSync(path.join(tmp, 'backups')).filter((f) => f.includes('setup-upload')).length > backupsBefore, 'a backup file exists');
    const a = S_(A.id, 'dropbox'); assert.deepEqual([a.status, a.done_on], ['done', day(A)]); assert.equal(JSON.parse(a.data).remarks, 'FOLDERMARK'); assert.equal(S_(B.id, 'dropbox').status, 'pending');
    const imp = JSON.parse(actions('setup.bulk_imported').at(-1)!.detail); assert.equal(imp.sheets_changed, 2); assert.equal(imp.people_changed, 2); assert.ok('rows_read' in imp && 'unchanged' in imp && 'backup' in imp);
    const per = actions('setup.sheet_saved').map((x) => JSON.parse(x.detail)).filter((e: any) => e.source === 'excel_upload'); assert.equal(per.length, 2); const pa = per.find((e: any) => e.status?.new === 'done'); assert.deepEqual(pa.status, { old: 'not_recorded', new: 'done' }); assert.deepEqual(pa.done_on, { old: null, new: day(A) }); assert.deepEqual(pa.fields_changed.sort(), ['account', 'permission', 'remarks'], 'the pre-filled account is saved along with the changes');
    const log = JSON.stringify(all('SELECT detail FROM audit_log WHERE action LIKE \'setup.%\'')); assert.ok(!log.includes('FOLDERMARK') && !log.includes('sn@example.invalid') && !log.includes('example.invalid'), 'no detail values in the audit log');
    assert.ok(verifyAuditChain().ok);
    // a second identical upload finds nothing to change
    const again = await fresh(); assert.match(await preview(again.hr, again.wb), /<b>0<\/b> sheet\(s\) to change/);
  });

  it('only HR may upload; a wrong file is refused; the template and a person who has left', async () => {
    const mgr = await login('anand.krishnan'); const emp = await login('rohan.mehta'); const { wb, hr } = await fresh(); const buf = await out(wb);
    for (const c of [mgr, emp]) { assert.equal((await up(c, '/onboarding/setup/import/preview', buf)).status, 403); assert.equal((await c.post('/onboarding/setup/import/apply', { token: 'x' })).status, 403); }
    assert.match((await hr.follow(await up(hr, '/onboarding/setup/import/preview', Buffer.from('not a workbook, just text')))).text, /not allowed|does not match|could not be read/);
    assert.match((await hr.follow(await up(hr, '/onboarding/setup/import/preview', buf, {}, 'setup.csv'))).text, /not allowed|Please upload an \.xlsx/);
    const bad = new ExcelJS.Workbook(); bad.addWorksheet('x').addRow(['Name', 'Value']); assert.match((await hr.follow(await up(hr, '/onboarding/setup/import/preview', Buffer.from(await bad.xlsx.writeBuffer())))).text, /Column A must be/);
    const noCols = new ExcelJS.Workbook(); noCols.addWorksheet('x').addRow(['Employee code', 'Something']); assert.match((await hr.follow(await up(hr, '/onboarding/setup/import/preview', Buffer.from(await noCols.xlsx.writeBuffer())))).text, /No set-up columns/);
    // a leaver and an inactive person are skipped
    const { createEmployee } = await import('../src/lib.ts'); const made = createEmployee({ first_name: 'Left', last_name: 'Person', email: 'left.person@urbanhabitat.test', designation: 'Analyst', department: 'Test', location: 'Chennai', employment_type: 'Full-time', join_date: addDays(today(), -400), manager_id: null, role: 'employee' } as any, { id: null, label: 'test' } as any);
    const lc = get<any>('SELECT code FROM employees WHERE id = ?', made.id)!.code; const f2 = await fresh(); const r2 = f2.ws.addRow([]); r2.getCell(1).value = lc; r2.getCell(colOf(f2.ws, 'Email access – Status')).value = 'Pending';
    run("UPDATE employees SET status = 'left', is_active = 0 WHERE id = ?", made.id); assert.match(await preview(f2.hr, f2.wb), /has left or is inactive/); assert.ok(!(await dl(f2.hr, '/onboarding/setup.xlsx')).buf.includes(Buffer.from('Left Person')), 'leavers are not in the download');
  });

  it('a change for someone with an open checklist offers to bring the task in line, and only does so when HR confirms', async () => {
    const { hr, wb, ws } = await fresh(); const A = E('rohan.mehta'); const day = A.join_date > addDays(today(), -2) ? A.join_date : addDays(today(), -1);
    const kase = get<any>("SELECT * FROM checklist_cases WHERE employee_id = ? AND kind = 'onboarding' AND status = 'open' ORDER BY id DESC", A.id)!; assert.ok(kase, 'an open checklist exists');
    const task = () => get<any>("SELECT * FROM checklist_tasks WHERE case_id = ? AND title LIKE 'Unmaze%'", kase.id)!; assert.equal(task().status, 'pending');
    ws.getCell(rowOf(ws, A.code), colOf(ws, 'Unmaze app access – Status')).value = 'Done'; ws.getCell(rowOf(ws, A.code), colOf(ws, 'Unmaze app access – Date access given')).value = dmy(day < kase.anchor_date ? kase.anchor_date : day);
    const t = await preview(hr, wb); assert.match(t, /task out of step/); assert.match(t, /Also bring the <b>1<\/b> onboarding checklist task/); const token = /name="token" value="([^"]+)"/.exec(t)![1];
    await hr.post('/onboarding/setup/import/apply', { token }); assert.equal(S_(A.id, 'unmaze').status, 'done'); assert.equal(task().status, 'pending', 'without the option the task is untouched');
    assert.match((await hr.get(`/onboarding/sheets/unmaze/${A.id}`)).text, /does not match this sheet/, 'the sheet page still offers it');
    // the same change again, now with the option ticked: build a pending -> done difference on another item
    const w2 = await fresh(); const d2 = day < kase.anchor_date ? kase.anchor_date : day; w2.ws.getCell(rowOf(w2.ws, A.code), colOf(w2.ws, 'Basecamp access – Status')).value = 'Done'; w2.ws.getCell(rowOf(w2.ws, A.code), colOf(w2.ws, 'Basecamp access – Date access given')).value = dmy(d2);
    const t2 = await preview(w2.hr, w2.wb); const tk2 = /name="token" value="([^"]+)"/.exec(t2)![1]; const bc = () => get<any>("SELECT * FROM checklist_tasks WHERE case_id = ? AND title LIKE 'Basecamp%'", kase.id)!;
    const res = await w2.hr.follow(await w2.hr.post('/onboarding/setup/import/apply', { token: tk2, match_tasks: '1' })); assert.match(res.text, /1 checklist task\(s\) brought in line/); assert.equal(bc().status, 'done'); assert.equal(bc().done_on, d2);
    assert.ok(actions('setup.task_matched').length >= 1); const imp = JSON.parse(actions('setup.bulk_imported').at(-1)!.detail); assert.equal(imp.tasks_matched, 1);
  });

  it('refuses a password or one-time code on the sheet page too', async () => {
    const hr = await login('priya.raman'); const e = E('tara.menon'); const url = `/onboarding/sheets/email/${e.id}`;
    assert.match((await hr.follow(await hr.post(url, { status: 'pending', f_remarks: 'otp: 123456' }))).text, /looks like a password or a one-time code/); assert.equal(S_(e.id, 'email'), undefined);
    assert.match((await hr.follow(await hr.post(url, { status: 'pending', f_remarks: '654321' }))).text, /looks like a password/); assert.equal(S_(e.id, 'email'), undefined);
  });
});

describe('Training: bulk Excel download and upload', () => {
  const dl = async (c: any, p: string) => { const r = await fetch(base + p, { headers: { cookie: c.cookie } }); return { status: r.status, type: r.headers.get('content-type') ?? '', buf: Buffer.from(await r.arrayBuffer()), disp: r.headers.get('content-disposition') ?? '' }; };
  const up = (c: any, p: string, buf: Buffer, name = 'training.xlsx') => { const fd = new FormData(); fd.append('file', new Blob([new Uint8Array(buf)]), name); return c.req('POST', p, undefined, { multipart: fd }); };
  const load = async (buf: Buffer) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any); return wb; };
  const out = async (wb: any) => Buffer.from(await wb.xlsx.writeBuffer());
  const E = (email: string) => get<any>('SELECT * FROM employees WHERE id = ?', id(email))!;
  const dmy = (d: string) => { const [y, m, dd] = d.split('-'); return `${dd}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`; };
  const fresh = async () => { const hr = await login('priya.raman'); const wb = await load((await dl(hr, '/training/export.xlsx')).buf); return { hr, wb, s: wb.getWorksheet('Training sessions')!, a: wb.getWorksheet('Attendance')! }; };
  const col = (ws: any, header: string): number => { let n = 0; ws.getRow(1).eachCell((c: any, i: number) => { if (String(c.value).trim() === header) n = i; }); assert.ok(n, `column ${header}`); return n; };
  const addS = (ws: any, o: Record<string, any>) => { const r = ws.addRow([]); for (const [h, v] of Object.entries(o)) r.getCell(col(ws, h)).value = v; return r.number as number; };
  const addA = addS;
  const preview = async (hr: any, wb: any) => { const r = await up(hr, '/training/import/preview', await out(wb)); assert.equal(r.status, 200); return r.text as string; };
  const token = (t: string) => /name="token" value="([^"]+)"/.exec(t)![1];
  const nT = () => get<any>('SELECT COUNT(*) n FROM trainings')!.n as number, nA = () => get<any>('SELECT COUNT(*) n FROM training_attendees')!.n as number;
  const past = () => addDays(today(), -40);
  const mk = (label: string, extra: Record<string, any> = {}) => ({ 'Training reference': label, Title: `Bulk ${label}`, Category: 'Compliance', Date: dmy(past()), Trainer: 'Asha Rao', ...extra });

  it('download: HR only; two sheets pre-filled, drop-downs, frozen header, live-formula summary, About sheet; neutralised text; unchanged file re-uploads with nothing to change', async () => {
    const hr = await login('priya.raman'); const mgr = await login('anand.krishnan'); const emp = await login('rohan.mehta');
    for (const c of [mgr, emp]) { assert.equal((await dl(c, '/training/export.xlsx')).status, 403); assert.equal((await c.get('/training/import')).status, 403); assert.equal((await up(c, '/training/import/preview', Buffer.from('x'))).status, 403); }
    await hr.post('/training', { title: '=HYPERLINK("http://x")', category: 'Compliance', session_date: past(), duration_hours: '2', trainer: '+cmd', trainer_type: 'External', mode: 'Online', description: 'Notes here' });
    const r = await dl(hr, '/training/export.xlsx'); assert.equal(r.status, 200); assert.match(r.type, /spreadsheetml/); assert.match(r.disp, /training-/);
    const wb = await load(r.buf); assert.deepEqual(wb.worksheets.map((w) => w.name), ['Training sessions', 'Attendance', 'Summary', 'About']); const s = wb.getWorksheet('Training sessions')!, a = wb.getWorksheet('Attendance')!;
    const heads = (ws: any) => { const h: string[] = []; ws.getRow(1).eachCell((c: any) => h.push(String(c.value))); return h; };
    for (const h of ['Training reference', 'Title', 'Category', 'Date', 'Duration (hours)', 'Trainer', 'Trainer type', 'Mode', 'Mandatory', 'Status', 'Description / agenda']) assert.ok(heads(s).includes(h), h);
    for (const h of ['Training reference', 'Employee code', 'Attendance', 'Completion', 'Score (0-100)', 'Completed on', 'Feedback status']) assert.ok(heads(a).includes(h), h);
    const dataRows = (ws: any) => { let n = 0; ws.eachRow((r: any, i: number) => { if (i > 1 && r.getCell(1).value) n++; }); return n; }; assert.equal(dataRows(s), nT()); const tr = get<any>("SELECT * FROM trainings WHERE trainer = '+cmd'")!;
    let rr = 0; s.eachRow((row: any, i: number) => { if (row.getCell(1).value === `TR-${tr.id}`) rr = i; }); assert.ok(rr);
    assert.equal(s.getCell(rr, col(s, 'Title')).value, "'=HYPERLINK(\"http://x\")", 'a leading = is neutralised'); assert.equal(s.getCell(rr, col(s, 'Trainer')).value, "'+cmd");
    assert.ok(s.getCell(rr, col(s, 'Date')).value instanceof Date); assert.equal(s.getCell(rr, col(s, 'Date')).numFmt, 'dd-mmm-yyyy');
    for (const h of ['Category', 'Trainer type', 'Mode', 'Mandatory', 'Status']) assert.equal(s.getCell(rr, col(s, h)).dataValidation.type, 'list', h);
    assert.equal(a.getCell(2, col(a, 'Attendance')).dataValidation.type, 'list'); assert.equal(a.getCell(2, col(a, 'Completion')).dataValidation.type, 'list'); assert.equal(a.getCell(2, col(a, 'Score (0-100)')).dataValidation.type, 'decimal');
    assert.equal(s.views[0].state, 'frozen'); assert.equal((s.views[0] as any).ySplit, 1); assert.equal((a.views[0] as any).ySplit, 1);
    assert.match(String((s.getCell(rr, col(s, 'Attendees (reference)')).value as any).formula), /^COUNTIF\(Attendance!/); const sm = wb.getWorksheet('Summary')!; assert.match(String((sm.getCell(2, 2).value as any).formula), /^COUNTA\(/); assert.match(String((sm.getCell(5, 2).value as any).formula), /^COUNTIF\(/);
    assert.match(String(wb.getWorksheet('About')!.getCell(1, 2).value), /Confidential/);
    const activeRecs = get<any>("SELECT COUNT(*) n FROM training_attendees ta JOIN employees e ON e.id = ta.employee_id WHERE e.status != 'left' AND e.is_active = 1")!.n; assert.equal(dataRows(a), activeRecs);
    assert.ok(actions('training.exported').length >= 1); assert.ok(!JSON.stringify(actions('training.exported')).includes('HYPERLINK'));
    const lp = (await hr.get('/training')).text; assert.match(lp, /Download template \/ current data \(Excel\)/); assert.match(lp, /Upload Excel/); assert.ok(!(await emp.get('/training')).text.includes('Upload Excel'), 'HR only');
    const before = [nT(), nA()]; const t = await preview(hr, wb); assert.match(t, /Nothing has been saved yet/); assert.match(t, /sessions: <b>0<\/b> to add, <b>0<\/b> to change/); assert.match(t, /attendance: <b>0<\/b> to add, <b>0<\/b> to change/); assert.match(t, /No changes found/); assert.deepEqual([nT(), nA()], before);
  });

  it('add new trainings and attendees: preview saves nothing; confirm adds them in one go after a backup; a second upload of the same file adds nothing', async () => {
    const { hr, wb, s, a } = await fresh(); const R = E('rohan.mehta'), S = E('sneha.pillai'), A = E('arjun.das'); const d = past();
    addS(s, mk('NEW-1', { Title: 'Past ISMS session', Category: 'Security Awareness', 'Duration (hours)': 2, 'Trainer type': 'External', Mode: 'Online', Mandatory: 'Yes', 'Description / agenda': 'FREETEXT-NOTE' }));
    addS(s, mk('NEW-2', { Title: 'Planned workshop', Date: dmy(addDays(today(), 20)) }));
    addA(a, { 'Training reference': 'NEW-1', 'Employee code': R.code, Attendance: 'attended', Completion: 'completed', 'Score (0-100)': 88, 'Completed on': dmy(addDays(d, 1)), 'Feedback status': 'Feedback Received' });
    addA(a, { 'Training reference': 'NEW-1', 'Employee code': S.code, Attendance: 'attended', Completion: 'completed' });
    addA(a, { 'Training reference': 'NEW-1', 'Employee code': A.code, Attendance: 'absent' });
    addA(a, { 'Training reference': 'NEW-2', 'Employee code': R.code });
    const before = [nT(), nA()]; const t = await preview(hr, wb);
    assert.match(t, /sessions: <b>2<\/b> to add, <b>0<\/b> to change/); assert.match(t, /attendance: <b>4<\/b> to add, <b>0<\/b> to change/); assert.deepEqual([nT(), nA()], before, 'the preview saved nothing');
    const backups = () => fs.readdirSync(path.join(tmp, 'backups')).filter((f) => f.includes('training-upload')).length; const b0 = backups();
    const ok = await hr.follow(await hr.post('/training/import/apply', { token: token(t) })); assert.match(ok.text, /Saved: 2 session\(s\) added, 0 changed; 4 attendance record\(s\) added, 0 changed/); assert.match(ok.text, /A backup was taken first/); assert.equal(backups(), b0 + 1);
    const t1 = get<any>("SELECT * FROM trainings WHERE title = 'Past ISMS session'")!; assert.deepEqual([t1.category, t1.duration_hours, t1.trainer_type, t1.mode, t1.mandatory, t1.status, t1.session_date, t1.description], ['Security Awareness', 2, 'External', 'Online', 1, 'completed', d, 'FREETEXT-NOTE']);
    const t2 = get<any>("SELECT * FROM trainings WHERE title = 'Planned workshop'")!; assert.deepEqual([t2.status, t2.trainer_type, t2.mode, t2.duration_hours, t2.mandatory], ['planned', 'Internal', 'In person', 1, 0], 'defaults; a future session is planned');
    const ra = get<any>('SELECT * FROM training_attendees WHERE training_id = ? AND employee_id = ?', t1.id, R.id)!; assert.deepEqual([ra.attendance, ra.completion, ra.score, ra.completed_on], ['attended', 'completed', 88, addDays(d, 1)]); assert.match(ra.certificate_no, /^UH-CERT-/);
    const sa = get<any>('SELECT * FROM training_attendees WHERE training_id = ? AND employee_id = ?', t1.id, S.id)!; assert.equal(sa.completed_on, d, 'defaults to the session date'); assert.ok(sa.certificate_no);
    const aa = get<any>('SELECT * FROM training_attendees WHERE training_id = ? AND employee_id = ?', t1.id, A.id)!; assert.deepEqual([aa.attendance, aa.completion, aa.certificate_no], ['absent', 'pending', null]);
    assert.equal(get<any>('SELECT status FROM training_feedback_status WHERE training_id = ? AND employee_id = ?', t1.id, R.id)?.status, 'Feedback Received');
    assert.match((await (await login('rohan.mehta')).get(`/training/${t1.id}/certificate/${R.id}`)).text, /Certificate of Completion/);
    // the same file again: matched by title and date, so nothing is added and no change is found
    const again = await preview(hr, wb); assert.match(again, /sessions: <b>0<\/b> to add, <b>0<\/b> to change/); assert.match(again, /attendance: <b>0<\/b> to add, <b>0<\/b> to change/);
    const dump = JSON.stringify(actions('training.created').concat(actions('training.record_updated'), actions('training.bulk_imported'))); for (const x of ['Past ISMS session', 'FREETEXT-NOTE', 'Asha Rao', 'Feedback Received']) assert.ok(!dump.includes(x), `audit holds no ${x}`); assert.ok(!/"score":/.test(dump));
    const imp = JSON.parse(actions('training.bulk_imported').at(-1)!.detail); assert.deepEqual([imp.sessions_added, imp.sessions_changed, imp.records_added, imp.records_changed], [2, 0, 4, 0]); assert.ok(imp.backup.includes('training-upload'));
    const rec = actions('training.record_updated').map((x) => JSON.parse(x.detail)).find((e: any) => e.source === 'excel_upload' && e.employee === R.id && e.training === t1.id)!; assert.deepEqual(rec.completion, { old: null, new: 'completed' }); assert.equal(rec.score_changed, true); assert.equal(rec.certificate, 'issue');
    assert.ok(get<any>("SELECT 1 x FROM audit_log WHERE action = 'training.created' AND detail LIKE '%excel_upload%'"));
  });

  it('update saved rows matched by TR-number and employee code; blank cells leave values unchanged; moving back clears the certificate', async () => {
    const hr = await login('priya.raman'); const R = E('lakshmi.venkat'); const res = await hr.post('/training', { title: 'Update me', category: 'Compliance', session_date: past(), duration_hours: '1', trainer: 'Old Trainer', trainer_type: 'Internal', mode: 'In person' });
    assert.equal(res.status, 303); const t = get<any>("SELECT * FROM trainings WHERE title = 'Update me'")!; await hr.post(`/training/${t.id}/attendees`, { employee_ids: [String(R.id)] }); const ta = get<any>('SELECT * FROM training_attendees WHERE training_id = ?', t.id)!;
    await hr.post(`/training/${t.id}/record`, { [`attendance_${ta.id}`]: 'attended', [`completion_${ta.id}`]: 'completed', [`score_${ta.id}`]: '70' }); const cert = get<any>('SELECT certificate_no FROM training_attendees WHERE id = ?', ta.id)!.certificate_no; assert.ok(cert);
    const { wb, s, a } = await fresh(); const find = (ws: any, key: string, who?: string) => { let n = 0; ws.eachRow((r: any, i: number) => { if (i > 1 && r.getCell(1).value === key && (!who || r.getCell(col(ws, 'Employee code')).value === who)) n = i; }); assert.ok(n, key); return n; };
    const sr = find(s, `TR-${t.id}`); s.getCell(sr, col(s, 'Trainer')).value = 'New Trainer'; s.getCell(sr, col(s, 'Mandatory')).value = 'Yes'; s.getCell(sr, col(s, 'Description / agenda')).value = null;
    const ar = find(a, `TR-${t.id}`, R.code); a.getCell(ar, col(a, 'Score (0-100)')).value = 91; a.getCell(ar, col(a, 'Completion')).value = null; a.getCell(ar, col(a, 'Attendance')).value = null;
    const p = await preview(hr, wb); assert.match(p, /sessions: <b>0<\/b> to add, <b>1<\/b> to change/); assert.match(p, /attendance: <b>0<\/b> to add, <b>1<\/b> to change/); assert.match(p, /Trainer: Old Trainer → New Trainer/); assert.match(p, /Mandatory: No → Yes/); assert.match(p, /Score: 70 → 91/); assert.equal(get<any>('SELECT trainer FROM trainings WHERE id = ?', t.id)!.trainer, 'Old Trainer');
    await hr.follow(await hr.post('/training/import/apply', { token: token(p) })); const t2 = get<any>('SELECT * FROM trainings WHERE id = ?', t.id)!; assert.deepEqual([t2.trainer, t2.mandatory, t2.title, t2.duration_hours], ['New Trainer', 1, 'Update me', 1], 'blank cells left the rest alone');
    const a2 = get<any>('SELECT * FROM training_attendees WHERE id = ?', ta.id)!; assert.deepEqual([a2.score, a2.attendance, a2.completion, a2.certificate_no], [91, 'attended', 'completed', cert], 'a blank leaves attendance and completion; the certificate is kept');
    const upd = actions('training.updated').map((x) => JSON.parse(x.detail)).find((e: any) => e.source === 'excel_upload' && e.fields_changed.includes('trainer'))!; assert.deepEqual(upd.mandatory, { old: 0, new: 1 }); assert.ok(!JSON.stringify(upd).includes('New Trainer'), 'no free text in the audit');
    // changing completion back to pending clears date and certificate
    const w2 = await fresh(); const r2 = find(w2.a, `TR-${t.id}`, R.code); w2.a.getCell(r2, col(w2.a, 'Completion')).value = 'pending'; w2.a.getCell(r2, col(w2.a, 'Attendance')).value = 'invited'; w2.a.getCell(r2, col(w2.a, 'Completed on')).value = null;
    const p2 = await preview(w2.hr, w2.wb); assert.match(p2, /Certificate: UH-CERT[^<]* → cleared/); await w2.hr.follow(await w2.hr.post('/training/import/apply', { token: token(p2) })); const a3 = get<any>('SELECT * FROM training_attendees WHERE id = ?', ta.id)!; assert.deepEqual([a3.completion, a3.completed_on, a3.certificate_no], ['pending', null, null]);
  });

  it('every validation rule is applied and every skipped row or cell is named; valid rows in the same file are still offered', async () => {
    const { hr, wb, s, a } = await fresh(); const R = E('rohan.mehta'), S = E('sneha.pillai'), M = E('meera.iyer'), D = E('divya.nair'); const { createEmployee } = await import('../src/lib.ts'); const made = createEmployee({ first_name: 'Train', last_name: 'Leaver', email: 'train.leaver@urbanhabitat.test', designation: 'Analyst', department: 'Test', location: 'Chennai', employment_type: 'Full-time', join_date: addDays(today(), -400), manager_id: null, role: 'employee' } as any, { id: null, label: 'test' } as any); const L = get<any>('SELECT * FROM employees WHERE id = ?', made.id)!; run("UPDATE employees SET status = 'left', is_active = 0 WHERE id = ?", made.id); const d = past(); const before = [nT(), nA()];
    addS(s, mk('OK-1', { Title: 'Valid one' }));
    addS(s, mk('V-REQ', { Trainer: null })); addS(s, mk('V-CAT', { Category: 'Nonsense' })); addS(s, mk('V-LONG', { Title: 'T'.repeat(200) })); addS(s, mk('V-DATE', { Date: 'not a date' })); addS(s, mk('V-FUT', { Title: 'Future done', Date: dmy(addDays(today(), 9)), Status: 'completed' }));
    addS(s, mk('V-SEC', { Title: 'Secret one', 'Description / agenda': 'password: Hunter22' })); addS(s, mk('V-FORM', { Title: 'Formula one', Mode: { formula: '1+1' } as any })); addS(s, mk('V-HRS', { Title: 'Hours one', 'Duration (hours)': 'abc' })); addS(s, mk('V-MODE', { Title: 'Mode one', Mode: 'Teleport' }));
    addS(s, mk('V-DUP', { Title: 'Dup one' })); addS(s, mk('v-dup', { Title: 'Dup two' })); addS(s, { 'Training reference': 'TR-99999', Title: 'Ghost' }); addS(s, { Title: 'No reference' });
    addA(a, { 'Training reference': 'OK-1', 'Employee code': R.code, Attendance: 'attended', Completion: 'completed' });
    addA(a, { 'Training reference': 'MISSING', 'Employee code': R.code }); addA(a, { 'Training reference': 'OK-1', 'Employee code': 'UH-9999' }); addA(a, { 'Training reference': 'OK-1', 'Employee code': L.code }); addA(a, { 'Training reference': 'OK-1', 'Employee code': R.code, Attendance: 'absent' });
    addA(a, { 'Training reference': 'OK-1', 'Employee code': S.code, Attendance: 'absent', Completion: 'completed' }); addA(a, { 'Training reference': 'OK-1', 'Employee code': M.code, Attendance: 'attended', Completion: 'completed', 'Completed on': dmy(addDays(today(), 3)) });
    addA(a, { 'Training reference': 'OK-1', 'Employee code': D.code, Attendance: 'attended', Completion: 'completed', 'Completed on': dmy(addDays(d, -2)) }); addA(a, { 'Training reference': 'OK-1', 'Employee code': E('arjun.das').code, Attendance: 'maybe', 'Score (0-100)': 150 });
    addA(a, { 'Training reference': 'OK-1', 'Employee code': E('aditi.sharma').code, 'Score (0-100)': 'high', 'Feedback status': 'x'.repeat(60) }); addA(a, { 'Training reference': 'OK-1', 'Employee code': E('karthik.subramanian').code, 'Feedback status': 'otp: 482913' });
    addA(a, { 'Training reference': 'OK-1', 'Employee code': E('priya.raman').code, Completion: 'pending', 'Completed on': dmy(d) }); addA(a, { 'Training reference': 'V-CAT', 'Employee code': M.code }); addA(a, { 'Training reference': 'OK-1', 'Employee code': E('anand.krishnan').code, Attendance: { formula: '1+1' } as any });
    const t = await preview(hr, wb); assert.deepEqual([nT(), nA()], before, 'nothing saved by the preview');
    for (const re of [/Trainer: required for a new training/, /Category: [^<]*Nonsense[^<]* is not one of/, /Title: 200 characters; the limit is 150/, /Date: [^<]*not a valid date/, /completed needs a session date that has passed/, /Description \/ agenda: looks like a password or a one-time code/,
      /Mode: contains a formula/, /Duration \(hours\): [^<]*abc[^<]* is not a number of hours/, /Mode: [^<]*Teleport[^<]* is not one of/, /Duplicate of row \d+ \(same Training reference\)/, /No saved training TR-99999/, /Training reference is empty/,
      /is not on the Training sessions sheet/, /Unknown employee code/, /has left or is inactive/, /Duplicate of row \d+ \(same training and employee\)/, /completed needs attendance/, /Completed on: [^<]* is in the future/, /Completed on: [^<]* is before the session date/,
      /Attendance: [^<]*maybe[^<]* is not invited/, /Score: [^<]*150[^<]* is not a number from 0 to 100/, /Score: [^<]*high[^<]* is not a number/, /Feedback status: 60 characters; the limit is 40/, /Feedback status: looks like a password/, /a date goes with completion/,
      /The training row for this reference was skipped/, /Attendance: contains a formula/]) assert.match(t, re);
    assert.match(t, /sessions: <b>2<\/b> to add/, 'the first of two duplicate references is kept'); assert.match(t, /attendance: <b>1<\/b> to add/); assert.match(t, /Save 3 change\(s\)/);
    const ok = await hr.follow(await hr.post('/training/import/apply', { token: token(t) })); assert.match(ok.text, /2 session\(s\) added/); assert.deepEqual([nT(), nA()], [before[0] + 2, before[1] + 1]); assert.ok(get<any>("SELECT 1 x FROM trainings WHERE title = 'Dup one'")); assert.ok(!get<any>("SELECT 1 x FROM trainings WHERE title = 'Dup two'")); assert.ok(get<any>("SELECT 1 x FROM trainings WHERE title = 'Valid one'")); assert.ok(!get<any>("SELECT 1 x FROM trainings WHERE title IN ('Secret one','Formula one','Ghost')"));
  });

  it('a failed save changes nothing; a preview is single-use and only for the person who made it; wrong files are refused', async () => {
    const { hr, wb, s, a } = await fresh(); const R = E('rohan.mehta'), M = E('meera.iyer'); addS(s, mk('RB-1', { Title: 'Rollback one' })); addS(s, mk('RB-2', { Title: 'Rollback two', Date: dmy(addDays(past(), -3)) })); addA(a, { 'Training reference': 'RB-1', 'Employee code': R.code }); addA(a, { 'Training reference': 'RB-2', 'Employee code': M.code });
    const before = [nT(), nA()]; const t = await preview(hr, wb); const tk = token(t);
    run("CREATE TRIGGER t_tr_fail BEFORE INSERT ON training_attendees WHEN NEW.employee_id = " + M.id + " BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const fail = await hr.follow(await hr.post('/training/import/apply', { token: tk })); run('DROP TRIGGER t_tr_fail'); assert.match(fail.text, /nothing was changed/); assert.deepEqual([nT(), nA()], before, 'the sessions added before the failure were rolled back'); assert.ok(actions('training.bulk_failed').length >= 1);
    assert.match((await hr.follow(await hr.post('/training/import/apply', { token: tk }))).text, /preview has expired/, 'single use');
    const t2 = await preview(hr, wb); const other = await login('karthik.subramanian'); assert.match((await other.follow(await other.post('/training/import/apply', { token: token(t2) }))).text, /preview has expired/); assert.deepEqual([nT(), nA()], before);
    const mgr = await login('anand.krishnan'); assert.equal((await mgr.post('/training/import/apply', { token: token(t2) })).status, 403);
    assert.match((await hr.follow(await hr.post('/training/import/apply', { token: token(t2) }))).text, /Saved: 2 session\(s\) added/);
    assert.match((await hr.follow(await up(hr, '/training/import/preview', Buffer.from('not a workbook'), 'x.xlsx'))).text, /does not match its extension/); assert.match((await hr.follow(await up(hr, '/training/import/preview', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('junk')]), 'x.xlsx'))).text, /could not be read|does not match/); assert.match((await hr.follow(await up(hr, '/training/import/preview', Buffer.from('a,b'), 'x.csv'))).text, /\.xlsx|not allowed|Please upload/);
    const odd = new ExcelJS.Workbook(); odd.addWorksheet('Other').addRow(['a']); assert.match((await hr.follow(await up(hr, '/training/import/preview', await out(odd)))).text, /needs a &quot;Training sessions&quot; sheet/);
    const noRef = new ExcelJS.Workbook(); noRef.addWorksheet('Training sessions').addRow(['Title']); assert.match((await hr.follow(await up(hr, '/training/import/preview', await out(noRef)))).text, /needs the column &quot;Training reference&quot;/);
    const empty = await fresh(); const e2 = await up(empty.hr, '/training/import/preview', await out((() => { const w = new ExcelJS.Workbook(); w.addWorksheet('Training sessions').addRow(['Training reference']); return w; })())); assert.match((await empty.hr.follow(e2)).text, /no rows to read/);
  });

  it('text that starts with a formula character is stored as typed and neutralised again on download; features that read training stay consistent', async () => {
    const { hr, wb, s, a } = await fresh(); const R = E('rohan.mehta'); addS(s, mk('INJ-1', { Title: "'=SUM(A1)", Trainer: 'Kim' })); addA(a, { 'Training reference': 'INJ-1', 'Employee code': R.code, Attendance: 'attended', Completion: 'completed' });
    const p = await preview(hr, wb); await hr.follow(await hr.post('/training/import/apply', { token: token(p) })); assert.equal(get<any>("SELECT title FROM trainings WHERE trainer = 'Kim'")?.title, '=SUM(A1)', 'the apostrophe added by the download is removed on upload');
    const wb2 = await load((await dl(hr, '/training/export.xlsx')).buf); const s2 = wb2.getWorksheet('Training sessions')!; let found = false; s2.eachRow((r: any) => { if (r.getCell(col(s2, 'Trainer')).value === 'Kim') { found = true; assert.equal(r.getCell(col(s2, 'Title')).value, "'=SUM(A1)"); } }); assert.ok(found);
    const sk = get<any>('SELECT COUNT(*) n FROM employee_skills')!.n; assert.ok(typeof sk === 'number'); const before = JSON.stringify(all('SELECT * FROM employee_skills ORDER BY rowid')); const w3 = await fresh(); addS(w3.s, mk('SK-1', { Title: 'Skills untouched', Category: 'Technical' })); addA(w3.a, { 'Training reference': 'SK-1', 'Employee code': R.code, Attendance: 'attended', Completion: 'completed', 'Score (0-100)': 99 });
    await w3.hr.follow(await w3.hr.post('/training/import/apply', { token: token(await preview(w3.hr, w3.wb)) })); assert.equal(JSON.stringify(all('SELECT * FROM employee_skills ORDER BY rowid')), before, 'skill levels are never changed by a training upload');
    const mine = (await (await login('rohan.mehta')).get('/training')).text; assert.match(mine, /Skills untouched/);
  });
});

describe('Client operations (OPS) tab', () => {
  const workbook = () => {
    const name = (email: string) => { const e = get('SELECT first_name, last_name FROM employees WHERE id = ?', id(email))!; return `${e.first_name} ${e.last_name}`; };
    const wb = new ExcelJS.Workbook();
    const add = (title: string, rows: unknown[][]) => { const ws = wb.addWorksheet(title); rows.forEach((r) => ws.addRow(r)); return ws; };
    add('Weekly meeting matrix', [['Type', 'Clients'], ['PIC', 'PIC'], ['Besic Inputs', 'Invoice shared Date'], ['Besic Inputs', 'Fee collection - Pending'], ['Compliance', 'TDS Returns'], ['Compliance', 'Q1']]);
    wb.getWorksheet('Weekly meeting matrix')!.addRow(['Support', 'Support']);
    add('Client Master', [['Sl. No.', 'Client', 'Team', 'Status', 'DOE', 'Engagement documents', ''], ['', '', '', '', '', 'Signed EL', ''],
      [1, 'Acme Test', 'Venus', 'Exisiting', '', 'Pending from Client', 'Return the laptop'], [2, 'Gone Test', 'Falcon', 'Exit', new Date('2026-06-30T00:00:00Z'), 'Available', '']]);
    add('MSME Customer Data', [['', 'Customer_Name', 'MSME (Yes / No)', 'Type of Enterprise', 'MSME Regdn Details', 'Certificate copy availability'], ['', 'Acme Test Private Limited', 'MSME', 'Micro', 'UDYAM-XX-00-0000001', 'No']]);
    add('MFA', [['', 'Multi-Factor Authorization'], ['Sl', 'Name', 'Basecamp'], [1, name('rohan.mehta'), 'Enabled'], [2, 'Nobody Known', 'Pending']]);
    add('Access level client wise- Unmaz', [['Sl no', 'Client', 'URL', 'Team', 'Roh'], [1, 'Acme Test', 'https://acme.example.test/', 'Venus', 'Level 5'], [2, 'Gone Test', 'https://acme.example.test/', 'Falcon', 'Level 4']]);
    add('Access level client wise- Basec', [['Sl no', 'Client', 'Team', 'Roh'], [1, 'Acme Test', 'Venus', 'Y'], [2, 'Internal project', 'everyone', 'N']]);
    add('Access level client wise- Dropb', [['Sl no', 'Client', 'Team', 'Roh'], [1, 'Acme Test', 'Venus', 'N']]);
    return wb;
  };
  const clientId = (n: string) => get<{ id: number }>('SELECT id FROM clients WHERE name = ?', n)!.id;
  let result: any;

  before(async () => {
    const { importOps } = await import('../src/opsimport.ts');
    result = importOps(workbook(), { people: { Roh: (() => { const e = get('SELECT first_name, last_name FROM employees WHERE id = ?', id('rohan.mehta'))!; return `${e.first_name} ${e.last_name}`; })() } });
  });

  it('loads every sheet, links people and clients, and can be run again', async () => {
    assert.deepEqual([result.weeklyMetrics, result.clients, result.msme, result.mfaPeople, result.accessRows], [6, 2, 1, 2, 5]);
    assert.deepEqual(result.unmatchedPeople, ['Nobody Known']);
    assert.deepEqual(result.unlinkedRows, ['Internal project']);
    assert.equal(result.urlsShared.length, 1);
    assert.equal(get('SELECT url FROM clients WHERE id = ?', clientId('Gone Test'))!.url, null, 'a site address already used by another client is not copied');
    assert.equal(get('SELECT status FROM clients WHERE id = ?', clientId('Gone Test'))!.status, 'Exit');
    assert.equal(get('SELECT doe FROM ops_client WHERE client_id = ?', clientId('Gone Test'))!.doe, '2026-06-30');
    assert.equal(get('SELECT access_level FROM client_staff WHERE client_id = ? AND employee_id = ?', clientId('Acme Test'), id('rohan.mehta'))!.access_level, 5);
    assert.ok(get("SELECT 1 FROM ops_fields WHERE label = 'TDS Returns: Q1'"));
    const { importOps } = await import('../src/opsimport.ts');
    const before = get('SELECT COUNT(*) n FROM ops_access_cell')!.n;
    assert.equal(importOps(workbook()).clientsAdded, 0);
    assert.equal(get('SELECT COUNT(*) n FROM ops_access_cell')!.n, before);
  });

  it('shows HR and OPS as two tabs, and keeps OPS to managers and HR', async () => {
    const emp = await login('rohan.mehta');
    assert.doesNotMatch((await emp.get('/')).text, /Client Operations \(OPS\)/);
    for (const p of ['/ops', '/ops/clients', '/ops/weekly', '/ops/msme', '/ops/access', '/ops/mfa', '/ops/onboarding', '/ops/exit']) assert.equal((await emp.get(p)).status, 403, p);
    assert.equal((await emp.post('/ops/clients', { name: 'Sneaky', status: 'New' })).status, 403);
    const hr = await login('priya.raman');
    const home = (await hr.get('/')).text;
    assert.match(home, /data-side-toggle aria-expanded="true"/);
    assert.match(home, /Human Resources \(HR\)/); assert.match(home, /href="\/ops"[^>]*>Client Operations \(OPS\)/);
    assert.doesNotMatch(home, /href="\/ops\/weekly"/);
    const ops = (await hr.get('/ops')).text;
    assert.match(ops, /href="\/ops\/weekly"/); assert.doesNotMatch(ops, /href="\/clients"/, 'staffing is no longer on the menu'); assert.doesNotMatch(ops, /href="\/leave"/);
    assert.match(ops, /Client has exited/);
    for (const [p, rx] of [['/ops/clients', /Partner in charge[\s\S]*Acme Test/], ['/ops/clients?tab=ops', /UDYAM-XX-00-0000001/], ['/ops/access', /Level 5/], ['/ops/access?system=basecamp', /Internal project/], ['/ops/mfa', /Nobody Known/], ['/ops/weekly?team=Venus', /Invoice shared Date/]] as const) {
      const r = await hr.get(p); assert.equal(r.status, 200, p); assert.match(r.text, rx, p);
    }
    assert.equal((await (await login('anand.krishnan')).get('/ops')).status, 200);
  });

  it('shows the standard weekly rows when no workbook has been imported, keyed as an import would key them', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test'); const saved = all<any>("SELECT * FROM ops_fields WHERE kind = 'weekly'");
    run("DELETE FROM ops_fields WHERE kind = 'weekly'");
    try {
      const page = (await hr.get(`/ops/weekly/${acme}`)).text;
      assert.doesNotMatch(page, /No tracker rows yet/);
      for (const t of [/<h2>Fee<\/h2>/, /<h2>Basecamp<\/h2>/, /<h2>TDS<\/h2>/, /<h2>GST<\/h2>/, /data-panel="deliverables"/, /data-panel="feedback"/]) assert.match(page, t);
      for (const s of saved) assert.ok(page.includes(`m_${s.key}"`) || /^(PIC|Support)$/.test(s.label), `same key as the imported row: ${s.label}`);
      await hr.post(`/ops/weekly/${acme}`, { week: '2030-01-07', m_compliancetdsreturns: 'Filed' });
      assert.equal(get<any>("SELECT value FROM ops_weekly WHERE client_id = ? AND week = '2030-01-07' AND metric = 'compliancetdsreturns'", acme)!.value, 'Filed');
    } finally {
      run("DELETE FROM ops_weekly WHERE week = '2030-01-07'");
      for (const s of saved) run('INSERT INTO ops_fields (kind, key, grp, label, sort) VALUES (?,?,?,?,?)', s.kind, s.key, s.grp, s.label, s.sort);
    }
  });

  it('shows the weekly meeting one client at a time, in tabs, with who looks after the client filled in from the client master', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test');
    const key = (label: string) => get<{ key: string }>("SELECT key FROM ops_fields WHERE kind = 'weekly' AND label = ?", label)!.key;
    const page = (await hr.get(`/ops/weekly/${acme}`)).text;
    for (const t of ['Basic inputs', 'Compliance', 'Deliverables', 'Others', 'Client feedback']) assert.match(page, new RegExp(t));
    assert.match(page, /<details class="clientpick" data-picker><summary>Acme Test<\/summary>[\s\S]*data-filter-list[\s\S]*aria-current="true"[^>]*><span>Acme Test<\/span>/);
    assert.doesNotMatch(page, /clientlist|<aside class="card/, 'no side list of clients');
    assert.match(page, /<h2>Fee<\/h2>/); assert.match(page, /<h2>TDS<\/h2>/);
    for (const label of ['Partner in charge', 'Team', 'Delivery head', 'Project lead', 'Project support 1', 'Project support 2']) assert.match(page, new RegExp(`<dt>${label}</dt>`));
    assert.doesNotMatch(page, /<dt>PIC<\/dt>|>PIC<\/span>|>Support<\/span>/, 'the old PIC and Support boxes are gone');
    const rohan = get<any>('SELECT first_name, last_name FROM employees WHERE email = ?', EMAIL('rohan.mehta'))!, full = `${rohan.first_name} ${rohan.last_name}`;
    const saved = await hr.follow(await hr.post(`/ops/clients/${acme}`, { project_support_1: full })); assert.match(saved.text, /Saved\./);
    assert.match((await hr.get(`/ops/weekly/${acme}`)).text, new RegExp(`<dt>Project support 1</dt><dd>${full}</dd>`), 'filled in from the client master');
    const wrong = await hr.follow(await hr.post(`/ops/clients/${acme}`, { project_support_2: 'Nobody Atall' })); assert.match(wrong.text, /choose one person from the employee directory/);
    await hr.post(`/ops/weekly/${acme}`, { week: '2031-05-05', tab: 'compliance', [`m_${key('TDS Returns')}`]: 'Filed' });
    assert.match((await hr.get(`/ops/weekly/${acme}?week=2031-05-12`)).text, /Last: Filed/);
    await hr.post(`/ops/weekly/${acme}`, { week: '2031-05-05', [`m_${key('TDS Returns: Q1')}`]: 'Done' });
    assert.equal(get('SELECT value FROM ops_weekly WHERE client_id = ? AND metric = ?', acme, key('TDS Returns'))!.value, 'Filed', 'fields not sent are left alone');
  });

  it('prints a week of the meeting for one client or all clients, with only what was entered', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test');
    const key = (label: string) => get<{ key: string }>("SELECT key FROM ops_fields WHERE kind = 'weekly' AND label = ?", label)!.key;
    await hr.post(`/ops/weekly/${acme}`, { week: '2031-06-02', [`m_${key('TDS Returns')}`]: 'Filed <early>', [`m_${key('Invoice shared Date')}`]: '2031-06-03' });
    const screen = (await hr.get(`/ops/weekly/${acme}?week=2031-06-02`)).text;
    assert.ok(screen.includes(`href="/ops/weekly/${acme}/print?week=2031-06-02"`) && screen.includes('href="/ops/weekly/print?week=2031-06-02"'), 'both print buttons');
    const one = (await hr.get(`/ops/weekly/${acme}/print?week=2031-06-04`)).text;
    for (const t of [/Week 23 · 02–08 Jun 2031/, /Date of the meeting/, /Acme Test/, /Partner in charge/, /Project support 2/, /Filed &lt;early&gt;/, /03 Jun 2031/, /Print \/ Save as PDF/]) assert.match(one, t);
    assert.doesNotMatch(one, /Audit Status|GSTR|Client feedback/, 'rows with nothing entered are left out');
    const whole = (await hr.get('/ops/weekly/print?week=2031-06-02')).text;
    assert.match(whole, /Filed &lt;early&gt;/); assert.match(whole, /No entry for this week|<article>/);
    assert.match((await hr.get('/ops/weekly/print?week=2040-01-02')).text, /Nothing was entered for any client this week/);
    const lv = await login('lakshmi.venkat'); assert.equal((await lv.get('/ops/weekly/print?week=2031-06-02')).status, 403); assert.equal((await lv.get(`/ops/weekly/${acme}/print`)).status, 403);
    assert.ok(get("SELECT 1 FROM audit_log WHERE action = 'ops.weekly_printed'"));
    run("DELETE FROM ops_weekly WHERE week = '2031-06-02'");
  });

  it('numbers the weeks from 2027 and records one meeting date per week', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test'), other = clientId('Gone Test');
    const first = (await hr.get(`/ops/weekly/${acme}?week=2027-01-06`)).text;
    assert.match(first, /<option value="2027-01-04" selected>Week 1 · 04–10 Jan 2027<\/option>/);
    assert.match(first, /<option value="2027-01-11" >Week 2 · /); assert.match(first, /<option value="2027-12-27" >Week 52 · /);
    assert.match((await hr.get(`/ops/weekly/${acme}?week=2026-12-29`)).text, /<option value="2026-12-28" selected>28 Dec 2026 – 03 Jan 2027<\/option>/, 'weeks before 2027 keep their dates');
    await hr.post(`/ops/weekly/${acme}`, { week: '2027-01-04', meeting_date: '2027-01-08', meeting_date_was: '' });
    assert.match((await hr.get(`/ops/weekly/${other}?week=2027-01-04`)).text, /name="meeting_date" value="2027-01-08"/, 'the same date on every client that week');
    await hr.post(`/ops/weekly/${other}`, { week: '2027-01-04', meeting_date: '', meeting_date_was: '' });
    assert.equal(get<any>("SELECT meeting_date FROM ops_meeting WHERE week = '2027-01-04'")!.meeting_date, '2027-01-08', 'a page opened before the date was entered does not wipe it');
    assert.match((await hr.get('/ops/weekly/print?week=2027-01-04')).text, /Week 1 · 04–10 Jan 2027[\s\S]*Date of the meeting:<\/b> 08 Jan 2027/);
    const bad = await hr.follow(await hr.post(`/ops/weekly/${acme}`, { week: '2027-01-04', meeting_date: 'soon', meeting_date_was: '2027-01-08' })); assert.match(bad.text, /choose a date/);
    await hr.post(`/ops/weekly/${acme}`, { week: '2027-01-04', meeting_date: '', meeting_date_was: '2027-01-08' });
    assert.equal(get("SELECT 1 FROM ops_meeting WHERE week = '2027-01-04'"), undefined, 'clearing it on purpose removes it');
  });

  it('keeps TEAM meeting minutes, carries open actions forward and prints the format', async () => {
    const hr = await login('priya.raman');
    const nav = (await hr.get('/ops/team-weekly?week=2027-01-04')).text;
    const menu = /<nav class="side"[\s\S]*?<\/nav>/.exec(nav)![0];
    assert.deepEqual([...menu.matchAll(/<(?:a href="[^"]*" class="[^"]*"|div class="navparent")>([^<]+)</g)].map((x) => x[1]),
      ['Overview', 'Client master', 'Employee directory', 'Client onboarding', 'Access matrix', 'MFA status', 'Weekly meeting', 'Team', 'Next Gen', 'Client offboarding']);
    const team = /<select name="team"[\s\S]*?<option value="([^"]+)" selected/.exec(nav)![1];
    for (const t of [/Minutes of the meeting/, /Date of the meeting/, /Chaired by/, /Minutes recorded by/, /<h3>Present<\/h3>/, /value="Review of earlier action items"/, /Week 1 · 04–10 Jan 2027/]) assert.match(nav, t);
    const blank = (await hr.get(`/ops/team-weekly/print?team=${team}&week=2027-01-04`)).text;
    assert.match(blank, /Minutes of the meeting/); assert.match(blank, /class="write"/); assert.match(blank, /Any other business/);
    const first = { team, week: '2027-01-04', stamp: '', rows: '2', meeting_date: '2027-01-08', start_time: '10:30', present_0: '1', id_0: '', topic_0: 'Compliance', discussion_0: 'GST is due <soon>', action_0: 'File GSTR 3B', owner_0: '', due_0: '2027-01-20', status_0: 'open', id_1: '', topic_1: '', discussion_1: '', action_1: '', owner_1: '', due_1: '', status_1: 'open' };
    assert.match((await hr.follow(await hr.post('/ops/team-weekly', first))).text, /Minutes saved/);
    assert.equal(get<any>('SELECT COUNT(*) n FROM ops_minute_items')!.n, 1, 'an empty line is not kept');
    assert.match((await hr.follow(await hr.post('/ops/team-weekly', first))).text, /saved by someone else/, 'an old page cannot overwrite');
    const next = (await hr.get(`/ops/team-weekly?team=${team}&week=2027-01-11`)).text;
    assert.match(next, /Open actions from earlier meetings/); assert.match(next, /File GSTR 3B/);
    const item = get<any>('SELECT id FROM ops_minute_items')!.id;
    await hr.post('/ops/team-weekly', { team, week: '2027-01-11', stamp: '', rows: '0', [`carry_${item}`]: 'done' });
    assert.equal(get<any>('SELECT status FROM ops_minute_items WHERE id = ?', item)!.status, 'done');
    assert.doesNotMatch((await hr.get(`/ops/team-weekly?team=${team}&week=2027-01-18`)).text, /Open actions from earlier meetings/);
    const printed = (await hr.get(`/ops/team-weekly/print?team=${team}&week=2027-01-04`)).text;
    assert.match(printed, /GST is due &lt;soon&gt;/); assert.match(printed, /08 Jan 2027/); assert.match(printed, /10:30/); assert.doesNotMatch(printed, /class="write"/);
    const secret = await hr.follow(await hr.post('/ops/team-weekly', { team, week: '2027-02-01', stamp: '', rows: '1', topic_0: 'Login', discussion_0: 'password is abc123', status_0: 'open' }));
    assert.match(secret.text, /Never record those/);
    const log = all<any>("SELECT detail FROM audit_log WHERE action = 'ops.minutes_saved'"); assert.ok(log.length >= 2); assert.doesNotMatch(JSON.stringify(log), /GSTR|GST is due/);
    const lv = await login('lakshmi.venkat'); assert.equal((await lv.get('/ops/team-weekly')).status, 403); assert.equal((await lv.get('/ops/team-weekly/print')).status, 403);
  });

  it('records access from a client drop-down, with the level and the date each access was given', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test');
    const sneha = get<any>('SELECT id FROM employees WHERE email = ?', EMAIL('sneha.pillai'))!.id;
    const cell = (system: string) => get<any>('SELECT v.value, v.given FROM ops_access_cell v JOIN ops_access_row r ON r.id = v.row_id JOIN ops_access_col k ON k.id = v.col_id WHERE r.system = ? AND r.client_id = ? AND k.employee_id = ?', system, acme, sneha);
    assert.match((await hr.get('/ops/access')).text, /Choose a client to see the people named for it/);
    const page = (await hr.get('/ops/access?client=Acme%20Test')).text;
    assert.match(page, /<h2>Record access<\/h2>[\s\S]*<select name="client"[\s\S]*>Acme Test<\/option>[\s\S]*name="employee_id_0"[\s\S]*name="unmaze_given_0"[\s\S]*name="dropbox_given_0"[\s\S]*name="basecamp_given_0"[\s\S]*name="unmaze_level_0"[\s\S]*Level 6[\s\S]*data-add-row/, 'the three dates come first, the level after them');
    const base: Record<string, string> = { client: 'Acme Test', rows: '1', employee_id_0: String(sneha) };
    const send = (extra: Record<string, string>) => hr.post('/ops/access/record', { ...base, ...extra });
    const say = async (extra: Record<string, string>) => { const r = await send(extra); return r.loc ? (await hr.follow(r)).text : r.text; };
    assert.match(await say({}), /Enter an Unmaze level/);
    assert.match(await say({ unmaze_given_0: '2027-01-04' }), /Choose the Unmaze level/);
    assert.match(await say({ unmaze_level_0: '9' }), /level is 1 to 6/);
    assert.match(await say({ client: 'Nobody Ltd', unmaze_level_0: '2' }), /Choose a client from the list/);
    const rohan = get<any>('SELECT id FROM employees WHERE email = ?', EMAIL('rohan.mehta'))!.id;
    const twice = await say({ rows: '2', unmaze_level_0: '3', employee_id_1: String(sneha), unmaze_level_1: '2' });
    assert.match(twice, /listed twice/);
    const kept = await send({ rows: '2', unmaze_level_0: '3', dropbox_given_0: '2027-01-05', employee_id_1: String(rohan) });
    assert.equal(kept.status, 422); assert.match(kept.text, /for Rohan[\s\S]*Nothing was saved|Enter an Unmaze level[\s\S]*Rohan/);
    assert.match(kept.text, /name="dropbox_given_0" type="date" value="2027-01-05"/, 'what was typed is still there'); assert.match(kept.text, /name="employee_id_1"/);
    assert.equal(cell('unmaze'), undefined, 'one bad line saves nothing');
    const two = await say({ rows: '3', unmaze_level_0: '3', unmaze_given_0: '2027-01-04', dropbox_given_0: '2027-01-05', employee_id_2: String(rohan), basecamp_given_2: '2027-01-06' });
    assert.match(two, /Access saved at Acme Test: .*\(Unmaze Level 3, Dropbox\); .*\(Basecamp\)\./);
    assert.equal(get<any>("SELECT COUNT(*) n FROM ops_access_cell v JOIN ops_access_row r ON r.id = v.row_id WHERE r.system = 'basecamp' AND r.client_id = ? AND v.given = '2027-01-06'", acme)!.n, 1);
    assert.deepEqual({ ...cell('unmaze') }, { value: 'Level 3', given: '2027-01-04' }); assert.deepEqual({ ...cell('dropbox') }, { value: 'Y', given: '2027-01-05' });
    assert.equal(get<any>('SELECT access_level FROM client_staff WHERE client_id = ? AND employee_id = ?', acme, sneha)!.access_level, 3, 'staffing kept in step');
    await say({ unmaze_level_0: '4' });
    assert.deepEqual({ ...cell('unmaze') }, { value: 'Level 4', given: '2027-01-04' }, 'a new level keeps the recorded date');
    assert.match((await hr.get('/ops/access')).text, /Level 4<\/span><small class="given">04 Jan 2027<\/small>/);
    const at = get<any>("SELECT r.id rid, k.id cid FROM ops_access_row r JOIN ops_access_cell v ON v.row_id = r.id JOIN ops_access_col k ON k.id = v.col_id WHERE r.system = 'dropbox' AND r.client_id = ? AND k.employee_id = ?", acme, sneha)!;
    assert.match((await hr.get(`/ops/access/${at.rid}`)).text, new RegExp(`name="g_${at.cid}"[^>]*value="2027-01-05"`));
    await hr.post(`/ops/access/${at.rid}`, { [`c_${at.cid}`]: 'N', [`g_${at.cid}`]: '2027-01-05' });
    assert.deepEqual({ ...cell('dropbox') }, { value: 'N', given: null }, 'removed access keeps no date');
    // the people named in the client master are listed first, with what is already recorded; short names are matched
    const before = get<any>('SELECT partner, project_lead, project_support_1, project_support_2 FROM ops_client_master WHERE client_id = ?', acme)!;
    run("UPDATE ops_client_master SET partner = 'Falcon', project_lead = 'Sneh', project_support_1 = 'Sneha Pillai', project_support_2 = NULL WHERE client_id = ?", acme);
    const listed = (await hr.get('/ops/access?client=Acme%20Test')).text;
    assert.match(listed, /<legend>Sneha Pillai <small class="muted">Project lead, Project support 1<\/small><\/legend>\s*<input type="hidden" name="employee_id_\d+"/);
    assert.match(listed, /not found in the employee directory: Falcon \(Partner in charge\)/);
    assert.match(listed, /value="2027-01-04"/); assert.match(listed, /<option value="4" selected>Level 4<\/option>/);
    assert.match(listed, /data-row-template[\s\S]*name="employee_id___"[\s\S]*data-add-row/);
    const blank = { client: 'Acme Test', rows: '1', listed_0: '1', employee_id_0: String(sneha) };
    assert.match(await say({ ...blank, employee_id_0: String(sneha), listed_0: '1' }), /Enter a level or a date for at least one person/, 'a listed person left empty is not an error of its own');
    assert.match(await say({ listed_0: '1', unmaze_level_0: '4', unmaze_given_0: '2027-01-04' }), /Nothing changed/);
    run('UPDATE ops_client_master SET partner = ?, project_lead = ?, project_support_1 = ?, project_support_2 = ? WHERE client_id = ?', before.partner, before.project_lead, before.project_support_1, before.project_support_2, acme);
    assert.equal((await (await login('rohan.mehta')).post('/ops/access/record', { ...base, unmaze_level_0: '1' })).status, 403);
  });

  it('downloads everyone\'s client access in Excel and takes it back: preview first, then save', async () => {
    const hr = await login('priya.raman'); const emp = await login('rohan.mehta');
    const E = (n: string) => get<any>('SELECT * FROM employees WHERE email = ?', EMAIL(n))!;
    const A = E('arjun.das'), M = E('meera.iyer');
    run("INSERT OR IGNORE INTO clients (name, status) VALUES ('Bulk Access Client', 'Existing'), ('Bulk Gone Client', 'Exit')");
    const lastCol = get<any>('SELECT COALESCE(MAX(id), 0) n FROM ops_access_col')!.n as number; // what this test adds is removed again at the end
    const dl = async (c: any) => { const r = await fetch(base + '/ops/access.xlsx', { headers: { cookie: c.cookie } }); return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) }; };
    const load = async () => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load((await dl(hr)).buf as any); return wb; };
    const up = async (wb: any) => { const fd = new FormData(); fd.append('file', new Blob([new Uint8Array(await wb.xlsx.writeBuffer())]), 'access.xlsx'); return hr.req('POST', '/ops/access/import/preview', undefined, { multipart: fd }); };
    const preview = async (wb: any) => { const r = await up(wb); assert.equal(r.status, 200, r.loc); return r.text; };
    const apply = async (page: string) => hr.follow(await hr.post('/ops/access/import/apply', { token: /name="token" value="([^"]+)"/.exec(page)![1] }));
    const cell = (who: number, system: string) => get<any>("SELECT v.value, v.given FROM ops_access_cell v JOIN ops_access_row r ON r.id = v.row_id JOIN ops_access_col k ON k.id = v.col_id WHERE r.system = ? AND r.item = 'Bulk Access Client' AND k.employee_id = ?", system, who);
    const cells = () => get<any>('SELECT COUNT(*) n FROM ops_access_cell')!.n as number;
    const spare = (ws: any) => { let r = 2; while (ws.getCell(r, 1).value) r++; return r; };
    const put = (ws: any, r: number, values: Record<number, unknown>) => { for (const [c, v] of Object.entries(values)) ws.getCell(r, Number(c)).value = v; };
    const find = (ws: any, code: string, client: string) => { let n = 0; ws.eachRow((row: any, i: number) => { if (row.getCell(1).value === code && row.getCell(3).value === client) n = i; }); assert.ok(n, `${code} ${client}`); return n; };
    const dmy = (d: string) => { const [y, m, dd] = d.split('-'); return `${dd}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`; };

    assert.equal((await dl(emp)).status, 403); assert.equal((await emp.get('/ops/access/import')).status, 403);
    assert.match((await hr.get('/ops/access')).text, /href="\/ops\/access\.xlsx">Download template \/ current data \(Excel\)<\/a> <a class="btn" href="\/ops\/access\/import">Upload Excel/);

    let wb = await load(); let ws = wb.getWorksheet('Access')!;
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Access', 'Summary', 'Lists', 'About']);
    assert.deepEqual([1, 3, 5, 6, 7, 9].map((c) => ws.getCell(1, c).value), ['Employee code', 'Client / project', 'Unmaze level', 'Unmaze access given on', 'Dropbox access', 'Basecamp access']);
    const codes = new Set<unknown>(); ws.eachRow((r: any, i: number) => { if (i > 1) codes.add(r.getCell(1).value); });
    for (const e of all<any>("SELECT code FROM employees WHERE status != 'left' AND is_active = 1")) assert.ok(codes.has(e.code), 'every current employee is listed');
    assert.match((ws.getCell(2, 2).value as any).formula, /VLOOKUP\(A2,Lists!/);
    const sm = wb.getWorksheet('Summary')!; assert.match((sm.getCell(2, 3).value as any).formula, /^COUNTIFS\(Access!/); assert.match((sm.getCell(sm.rowCount, 3).value as any).formula, /^SUM\(C2:C\d+\)$/);
    // the download as it is changes nothing, including dates already recorded
    let page = await preview(wb); assert.match(page, /<b>0<\/b> access change\(s\)/); assert.match(page, /<b>0<\/b> skipped/);

    const on = addDays(today(), -3); let r = spare(ws); const before = cells();
    put(ws, r++, { 1: A.code, 3: 'bulk access client', 5: 'Level 2', 6: new Date(`${on}T00:00:00Z`), 7: 'yes', 10: dmy(on) });
    put(ws, r++, { 1: A.code, 3: 'Bulk Gone Client', 7: 'Yes' });
    put(ws, r++, { 1: 'ZZ-9999', 3: 'Bulk Access Client', 7: 'Yes' });
    put(ws, r++, { 1: M.code, 3: 'No Such Client', 7: 'Yes' });
    put(ws, r++, { 1: M.code, 3: 'Bulk Access Client', 6: dmy(on), 7: 'Maybe', 10: dmy(addDays(today(), 5)) });
    put(ws, r++, { 1: M.code, 3: 'Acme Test', 5: { formula: '"Level 1"' } });
    page = await preview(wb);
    assert.match(page, /<b>3<\/b> access change\(s\) for <b>1<\/b> people/);
    for (const re of [/has exited: access can only be removed/, /Unknown employee code/, /is not in the client master or the access matrix/, /Choose the Unmaze level/, /is not Yes or No/, /is in the future/, /contains a formula/]) assert.match(page, re);
    assert.equal(cells(), before, 'the preview saves nothing');
    const done = (await apply(page)).text; assert.match(done, /Saved 3 access change\(s\) for 1 people\. A backup was taken first/);
    assert.deepEqual({ ...cell(A.id, 'unmaze') }, { value: 'Level 2', given: on }); assert.deepEqual({ ...cell(A.id, 'dropbox') }, { value: 'Y', given: null }); assert.deepEqual({ ...cell(A.id, 'basecamp') }, { value: 'Y', given: on });
    assert.equal(cell(M.id, 'dropbox'), undefined);
    assert.ok(fs.readdirSync(path.join(tmp, 'backups')).some((f) => f.includes('access-upload')), 'a backup file exists');
    assert.ok(actions('ops.access_changed').filter((a) => a.detail.includes('excel_upload')).length === 3); assert.match(actions('ops.access_bulk_imported').at(-1)!.detail, /"changes":3/); assert.ok(verifyAuditChain().ok);

    // a new download shows it; None and No remove it, a blank cell keeps it
    wb = await load(); ws = wb.getWorksheet('Access')!; r = find(ws, A.code, 'Bulk Access Client');
    assert.deepEqual([5, 7, 9].map((c) => ws.getCell(r, c).value), ['Level 2', 'Yes', 'Yes']); assert.equal((ws.getCell(r, 10).value as Date).toISOString().slice(0, 10), on);
    put(ws, r, { 5: 'None', 6: null, 7: null, 9: 'No', 10: null });
    page = await preview(wb); assert.match(page, /<b>2<\/b> access change\(s\)/); await apply(page);
    assert.deepEqual({ ...cell(A.id, 'unmaze') }, { value: '-', given: null }); assert.deepEqual({ ...cell(A.id, 'basecamp') }, { value: 'N', given: null }); assert.equal(cell(A.id, 'dropbox')!.value, 'Y');
    assert.match((await hr.follow(await hr.post('/ops/access/import/apply', { token: /name="token" value="([^"]+)"/.exec(page)![1] }))).text, /preview has expired/, 'a token is single-use');
    ws.getCell(1, 1).value = 'Code'; assert.match((await hr.follow(await up(wb))).text, /header row does not match/);
    const added = "(SELECT id FROM clients WHERE name IN ('Bulk Access Client', 'Bulk Gone Client'))";
    run("DELETE FROM ops_access_row WHERE item IN ('Bulk Access Client', 'Bulk Gone Client')"); run('DELETE FROM ops_access_col WHERE id > ?', lastCol);
    run(`DELETE FROM client_staff WHERE client_id IN ${added}`); run(`DELETE FROM ops_client_master WHERE client_id IN ${added}`); run("DELETE FROM clients WHERE name IN ('Bulk Access Client', 'Bulk Gone Client')");
  });

  it('saves edits, keeps the staffing level in step and audits without free text', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test');
    await hr.get(`/ops/weekly/${acme}`);
    const metric = get<{ key: string }>("SELECT key FROM ops_fields WHERE label = 'Fee collection - Pending'")!.key;
    const invoice = get<{ key: string }>("SELECT key FROM ops_fields WHERE label = 'Invoice shared Date'")!.key;
    await hr.post(`/ops/weekly/${acme}`, { week: '2031-03-05', [`m_${metric}`]: 'Shared on Monday <b>' });
    const entry = (await hr.get(`/ops/weekly/${acme}?week=2031-03-03`)).text;
    assert.match(entry, new RegExp(`Provide date here</small>\\s*<input type="date" name="m_${invoice}"`));
    assert.match(entry, /Fee collection - Pending amount<\/span><small class="muted">Mention the amount/);
    assert.match(entry, /Mention the number of months fee overdue<\/small>\s*<input type="number" name="m_fee_pending_since"/);
    await hr.post(`/ops/weekly/${acme}`, { week: '2031-04-07', [`m_${invoice}`]: 'last Monday', m_fee_pending_since: '2' });
    assert.equal(get('SELECT 1 FROM ops_weekly WHERE week = ?', '2031-04-07'), undefined, 'a wrong date saves nothing');
    await hr.get(`/ops/weekly/${acme}`);
    await hr.post(`/ops/weekly/${acme}`, { week: '2031-04-07', [`m_${invoice}`]: '2031-04-08', m_fee_pending_since: '2' });
    assert.match((await hr.get(`/ops/weekly/${acme}?week=2031-04-14`)).text, /Last: 08 Apr 2031/);
    assert.equal(get('SELECT value FROM ops_weekly WHERE week = ? AND metric = ?', '2031-04-07', 'fee_pending_since')!.value, '2');
    assert.equal(get('SELECT week FROM ops_weekly WHERE value = ?', 'Shared on Monday <b>')!.week, '2031-03-03', 'stored against the Monday');
    assert.match((await hr.get('/ops/weekly?week=2031-03-07&team=Venus')).text, /Shared on Monday &lt;b&gt;/);
    const row = get<{ id: number }>("SELECT id FROM ops_access_row WHERE system = 'unmaze' AND item = 'Acme Test'")!.id;
    const col = get<{ id: number }>("SELECT id FROM ops_access_col WHERE system = 'unmaze'")!.id;
    await hr.get(`/ops/access/${row}`);
    await hr.post(`/ops/access/${row}`, { [`c_${col}`]: 'Level 4' });
    assert.equal(get('SELECT access_level FROM client_staff WHERE client_id = ? AND employee_id = ?', acme, id('rohan.mehta'))!.access_level, 4);
    await hr.post(`/ops/access/${row}`, { [`c_${col}`]: 'Level 99' });
    assert.equal(get('SELECT value FROM ops_access_cell WHERE row_id = ? AND col_id = ?', row, col)!.value, 'Level 4');
    await hr.post(`/ops/clients/${acme}`, { name: 'Acme Test', url: 'javascript:alert(1)' });
    assert.notEqual(get('SELECT url FROM clients WHERE id = ?', acme)!.url, 'javascript:alert(1)');
    await hr.post(`/ops/clients/${acme}`, { name: 'Acme Test', partner: 'private partner', category: 'B', service_type: 'Only MIS', fees: '1,25,000' });
    assert.deepEqual({ ...get('SELECT partner, category, service_type, fees FROM ops_client_master WHERE client_id = ?', acme)! }, { partner: 'private partner', category: 'B', service_type: 'Only MIS', fees: 125000 });
    const person = get<{ id: number }>("SELECT id FROM ops_mfa_person WHERE person = 'Nobody Known'")!.id;
    const sys = get<{ key: string }>("SELECT key FROM ops_fields WHERE kind = 'mfa'")!.key;
    await hr.post('/ops/mfa', { [`s_${person}_${sys}`]: 'Enabled' });
    assert.equal(get('SELECT status FROM ops_mfa WHERE person_id = ?', person)!.status, 'Enabled');
    const logged = all<{ detail: string }>("SELECT detail FROM audit_log WHERE action LIKE 'ops.%'").map((a) => a.detail).join(' ');
    assert.ok(logged.includes('Level 4')); assert.doesNotMatch(logged, /Shared on Monday|private partner|125000/);
  });

  it('downloads the client master with live totals and takes it back as a bulk upload', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test');
    await hr.get('/ops/clients');
    await hr.post('/ops/clients/choices', { partner: 'Pat One\nQuinn Two', team: 'Venus - Vee Head\nFalcon - Eff Head', project_lead: 'Lee Three' });
    const shown = (await hr.get(`/ops/clients/${acme}`)).text;
    assert.match(shown, /data-head="Vee Head" selected/); assert.match(shown, /value="Vee Head" readonly/); assert.doesNotMatch(shown, /Contact person|Accounting support/);
    const file = Buffer.from(await (await fetch(base + '/ops/clients/export.xlsx', { headers: { cookie: hr.cookie } })).arrayBuffer());
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(file as any);
    const ws = wb.getWorksheet('Clients')!;
    assert.deepEqual((ws.getRow(1).values as string[]).slice(1), ['Name', 'Unmaze URL', 'Partner in charge', 'Team', 'Delivery head', 'Project lead', 'Project support 1', 'Project support 2', 'Category (A/B/C)', 'Type of services', 'Monthly fees', 'Mandate start date', 'MSME (Yes/No)', 'MSME number', 'Type of enterprise', 'MSME certificate copy (Yes/No)', 'Registered name (MSME)']);
    const names = ws.getColumn(1).values as string[];
    assert.ok(names.includes('Acme Test') && !names.includes('Gone Test'), 'exited clients are not in the download');
    const sum = wb.getWorksheet('Fees summary')!; const last = sum.getRow(sum.rowCount);
    assert.match((last.getCell(3).value as any).formula, /^SUM\(Clients!\$K\$2:/);
    const row = ws.getRow(names.indexOf('Acme Test'));
    assert.match((row.getCell(5).value as any).formula, /^IFERROR\(VLOOKUP\(D\d+,Lists!/); assert.equal((row.getCell(5).value as any).result, 'Vee Head');
    row.getCell(3).value = 'quinn two'; row.getCell(11).value = 90000;
    const free = names.filter(Boolean).length + 1; // the first empty row, which already carries the delivery head formula
    ws.getRow(free).values = ['Upload Test', 'https://upload.example.test/', 'Pat One', 'Venus - Vee Head', '', 'lee three', '', '', 'a', 'bookkeeping', 'Rs 5,000', '01 Apr 2026', 'y', 'UDYAM-XX-00-0000002'];
    ws.getRow(free + 1).values = ['Bad Test', 'ftp://x', 'Nobody', '', '', '', '', '', 'D', '', { formula: '1+1' }];
    const fd = new FormData(); fd.append('file', new Blob([new Uint8Array(await wb.xlsx.writeBuffer() as ArrayBuffer)]), 'clients.xlsx');
    await hr.get('/ops/clients/import');
    const preview = (await hr.req('POST', '/ops/clients/import/preview', undefined, { multipart: fd })).text;
    assert.match(preview, /<b>1<\/b> to add, <b>1<\/b> to change/); assert.match(preview, /use A, B or C/); assert.match(preview, /Partner in charge: use one of Pat One, Quinn Two/); assert.doesNotMatch(preview, /Columns ignored/); assert.match(preview, /holds a formula/);
    assert.equal(get('SELECT 1 FROM clients WHERE name = ?', 'Upload Test'), undefined, 'nothing is saved before confirming');
    await hr.post('/ops/clients/import/apply', { token: /name="token" value="([^"]+)"/.exec(preview)![1] });
    assert.deepEqual({ ...get('SELECT partner, fees, category FROM ops_client_master WHERE client_id = ?', acme)! }, { partner: 'Quinn Two', fees: 90000, category: 'B' });
    assert.deepEqual({ ...get('SELECT c.status, c.team, m.category, m.service_type, m.fees FROM clients c JOIN ops_client_master m ON m.client_id = c.id WHERE c.name = ?', 'Upload Test')! }, { status: 'New', team: 'Venus', category: 'A', service_type: 'Book keeping', fees: 5000 });
    assert.equal(get('SELECT 1 FROM clients WHERE name = ?', 'Bad Test'), undefined);
    assert.deepEqual({ ...get('SELECT e.msme, e.udyam_no, e.legal_name FROM clients c JOIN ops_msme e ON e.client_id = c.id WHERE c.name = ?', 'Upload Test')! }, { msme: 'MSME', udyam_no: 'UDYAM-XX-00-0000002', legal_name: 'Upload Test' });
    assert.equal(get('SELECT m.mandate_start d FROM clients c JOIN ops_client_master m ON m.client_id = c.id WHERE c.name = ?', 'Upload Test')!.d, '2026-04-01');
    assert.equal((await (await login('rohan.mehta')).get('/ops/clients/export.xlsx')).status, 403);
    await hr.get(`/ops/clients/${acme}`);
    await hr.post(`/ops/clients/${acme}/status`, { to: 'Exit' });
    assert.equal(get('SELECT status FROM clients WHERE id = ?', acme)!.status, 'Exit');
    await hr.post(`/ops/clients/${acme}/status`, { to: 'Existing' });
  });

  it('keeps MSME details and the mandate start date in the client master, including several entities for one group', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test'), url = `/ops/clients/${acme}`;
    const entry = () => get('SELECT * FROM ops_msme WHERE client_id = ?', acme)!;
    assert.equal(entry().legal_name, 'Acme Test Private Limited', 'the register entry is linked to its client by name');
    const page = (await hr.get(url)).text; assert.match(page, /value="Acme Test Private Limited"/); assert.match(page, /name="mandate_start" type="date"/); assert.match(page, /Certificate copy available/);
    await hr.post(url, { name: 'Acme Test', mandate_start: '2026-05-04', msme: 'Yes', msme_type: 'Small', msme_cert: 'Yes' });
    assert.deepEqual([entry().msme, entry().enterprise_type, entry().cert_copy, entry().udyam_no], ['MSME', 'Small', 'Yes', 'UDYAM-XX-00-0000001']);
    assert.match((await hr.get('/ops/clients')).text, /04 May 2026/);
    await hr.post(`${url}/entity`, { legal_name: 'Acme Second School', msme: 'No', msme_type: 'NA', msme_number: 'NA', msme_cert: 'NA' });
    assert.equal(all('SELECT 1 FROM ops_msme WHERE client_id = ?', acme).length, 2);
    assert.match((await hr.get(url)).text, /2 registered entities[\s\S]*Acme Second School/);
    assert.match((await hr.follow(await hr.post(url, { name: 'Acme Test', msme: 'No' }))).text, /several registered entities/);
    // an entry that matches nothing is offered for matching
    const { id: loose } = run("INSERT INTO ops_msme (legal_name, msme) VALUES ('Unrelated Holdings LLP', 'No')");
    assert.match((await hr.get('/ops/clients')).text, /not yet matched[\s\S]*Unrelated Holdings LLP/);
    await hr.post('/ops/clients/msme-links', { [`link_${loose}`]: String(clientId('Gone Test')) });
    assert.equal(get('SELECT client_id c FROM ops_msme WHERE id = ?', loose)!.c, clientId('Gone Test'));
  });

  it('moves an older database register into the client master once, matching only what is certain', async () => {
    const { DatabaseSync } = await import('node:sqlite'); const { migrateMsmeIntoClientMaster } = await import('../src/db.ts');
    const d = new DatabaseSync(':memory:');
    d.exec(`CREATE TABLE clients (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE ops_msme (id INTEGER PRIMARY KEY, legal_name TEXT UNIQUE, msme TEXT, enterprise_type TEXT, udyam_no TEXT, cert_copy TEXT);
      CREATE TABLE ops_client_master (client_id INTEGER PRIMARY KEY, msme TEXT, msme_number TEXT);
      INSERT INTO clients VALUES (1, 'Northwind'), (2, 'Lumen'), (3, 'AB'), (4, 'Typed Only');
      INSERT INTO ops_msme (legal_name, msme) VALUES ('NORTHWIND TRADERS PRIVATE LIMITED', 'MSME'), ('Green Lumen Schools', 'No'), ('AB Services', 'No');
      INSERT INTO ops_client_master VALUES (4, 'Yes', 'UDYAM-XX-00-0000009');`);
    assert.equal(migrateMsmeIntoClientMaster(d, ':memory:'), true); assert.equal(migrateMsmeIntoClientMaster(d, ':memory:'), false);
    assert.deepEqual(d.prepare('SELECT legal_name, client_id FROM ops_msme ORDER BY id').all().map((r: any) => [r.legal_name, r.client_id]),
      [['NORTHWIND TRADERS PRIVATE LIMITED', 1], ['Green Lumen Schools', null], ['AB Services', null], ['Typed Only', 4]]);
    d.close();
  });

  it('shows the directory and the client master in both tabs, and staffs a client from the directory', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test'), sneha = id('sneha.pillai');
    const ops = (await hr.get('/ops')).text;
    assert.match(ops, /href="\/directory\?tab=ops"/); assert.match(ops, /href="\/ops\/onboarding"/); assert.doesNotMatch(ops, /href="\/ops\/msme"/);
    const inOps = (await hr.get('/directory?tab=ops')).text; assert.match(inOps, /href="\/ops\/weekly"/); assert.match((await hr.get(`/directory/${sneha}`)).text, /href="\/ops\/weekly"/, 'stays in the tab it was opened from');
    const home = (await hr.get('/')).text; assert.match(home, /href="\/ops\/clients\?tab=hr"/);
    const master = (await hr.get('/ops/clients?tab=hr')).text; assert.match(master, /href="\/leave"/); assert.doesNotMatch(master, /href="\/ops\/weekly"/);
    assert.match((await hr.get('/clients')).text, /name="employee_id"[\s\S]*Sneha Pillai/);
    await hr.post('/clients/staff', { client_id: String(acme), employee_id: String(sneha), level: '3', assigned: 'yes' });
    assert.deepEqual({ ...get('SELECT assigned, access_level, access_granted FROM client_staff WHERE client_id = ? AND employee_id = ?', acme, sneha)! }, { assigned: 1, access_level: 3, access_granted: 1 });
    assert.equal(get("SELECT v.value FROM ops_access_cell v JOIN ops_access_col k ON k.id = v.col_id JOIN ops_access_row r ON r.id = v.row_id WHERE r.system = 'unmaze' AND r.client_id = ? AND k.employee_id = ?", acme, sneha)!.value, 'Level 3');
    assert.equal((await (await login('rohan.mehta')).post('/clients/staff', { client_id: String(acme), employee_id: String(sneha), level: '6' })).status, 403);
  });

  it('keeps a client onboarding checklist, signs it off only when complete and prints it', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test'), url = `/ops/onboarding/${acme}`, by = String(id('priya.raman'));
    const signed = () => get("SELECT signed_on s FROM ops_signoff WHERE client_id = ? AND kind = 'onboarding'", acme)?.s ?? null;
    const page = (await hr.get(url)).text; for (const t of ['Engagement letter sharing with client', 'Obtaining signed engagement letter', 'Scope of Work', 'NDA clause']) assert.ok(page.includes(t), t);
    await hr.post(`${url}/signoff`, { signed_by: by, signed_on: today() }); assert.equal(signed(), null, 'not while items are pending');
    await hr.post(url, { status_el_shared: 'done', status_el_signed: 'done', status_el_scope: 'done', status_el_fee: 'done', status_el_nda: 'na', comment_el_fee: 'PRIVATECOMMENT', new_label_0: 'KYC documents', new_status_0: 'done' });
    await hr.post(`${url}/signoff`, { signed_by: by, signed_on: today() }); assert.equal(signed(), today());
    const print = (await hr.get(`${url}/print`)).text; assert.match(print, /Client onboarding checklist[\s\S]*KYC documents[\s\S]*Sign Off/); assert.match(print, /PRIVATECOMMENT/); assert.doesNotMatch(print, /Draft/);
    await hr.post(url, { comment_el_scope: 'changed' }); assert.equal(signed(), null, 'a change removes the sign-off');
    await hr.post(url, { comment_el_scope: 'password: hunter2' }); assert.equal(get("SELECT comment c FROM ops_check WHERE client_id = ? AND item = 'el_scope'", acme)!.c, 'changed');
    assert.ok(!JSON.stringify(all("SELECT detail FROM audit_log WHERE action LIKE 'ops.checklist%'")).includes('PRIVATECOMMENT'));
  });

  it('lists every access on the exit form and signs off only when all of it is removed', async () => {
    const hr = await login('priya.raman'); const acme = clientId('Acme Test'), url = `/ops/exit/${acme}`, sneha = id('sneha.pillai'), rohan = id('rohan.mehta'), by = String(id('priya.raman'));
    run("INSERT INTO employee_setup (employee_id, item, status, data, updated_by, updated_at) VALUES (?, 'dropbox', 'done', ?, ?, ?) ON CONFLICT(employee_id, item) DO UPDATE SET data = excluded.data", sneha, JSON.stringify({ folders: 'Acme Test; Other Folder' }), id('priya.raman'), today());
    const page = (await hr.get(url)).text;
    for (const v of [`unmaze|${rohan}`, `basecamp|${rohan}`, `unmaze|${sneha}`, `staffing|${sneha}`, `dropbox|${sneha}`]) assert.ok(page.includes(`value="${v}"`), v);
    await hr.post(url, { exit_date: today(), status_unmaze: 'done', status_basecamp: 'done', status_dropbox: 'done' });
    await hr.post(`${url}/signoff`, { signed_by: by, signed_on: today() });
    assert.equal(get('SELECT status FROM clients WHERE id = ?', acme)!.status, 'Existing', 'not while access remains');
    const keys = [...(await hr.get(url)).text.matchAll(/name="rm" value="([^"]+)"/g)].map((m) => m[1]);
    await hr.post(`${url}/remove`, { rm: keys });
    assert.doesNotMatch((await hr.get(url)).text, /name="rm"/);
    assert.equal(get('SELECT 1 FROM client_staff WHERE client_id = ? AND (assigned = 1 OR access_level IS NOT NULL OR access_granted = 1)', acme), undefined);
    assert.equal(get("SELECT 1 FROM ops_access_cell v JOIN ops_access_row r ON r.id = v.row_id WHERE r.client_id = ? AND (v.value = 'Y' OR v.value LIKE 'Level%')", acme), undefined);
    assert.equal(JSON.parse(get("SELECT data FROM employee_setup WHERE employee_id = ? AND item = 'dropbox'", sneha)!.data).folders, 'Other Folder');
    await hr.post(`${url}/signoff`, { signed_by: by, signed_on: today() });
    assert.equal(get('SELECT status FROM clients WHERE id = ?', acme)!.status, 'Exit');
    assert.match((await hr.get(`${url}/print`)).text, /Client exit form[\s\S]*Employee access removed[\s\S]*Sneha Pillai/);
    assert.equal((await (await login('rohan.mehta')).post(`${url}/remove`, { rm: keys })).status, 403);
  });
});

describe('Audit log, encryption and secure coding', () => {
  it('personal data is encrypted at rest and never written to the audit log', async () => {
    const c = await login('rohan.mehta'); const marker = '+91 55555 12345-UNIQUE';
    await c.post(`/directory/${id('rohan.mehta')}/personal`, { phone: marker, address: 'Secret Lane 9', dob: '1990-05-05', emergency: 'Em Contact' });
    const raw = get('SELECT * FROM employees WHERE id = ?', id('rohan.mehta'))!; assert.ok(!raw.phone_enc.includes('55555') && raw.phone_enc.startsWith('v1:'));
    const dump = JSON.stringify(all('SELECT actor_label, action, entity, entity_id, detail FROM audit_log')); // not the hash columns: random hex could contain any digits assert.ok(!dump.includes('55555') && !dump.includes('Secret Lane'));
    assert.ok(actions('employee.personal_updated').length >= 1); assert.match(actions('employee.personal_updated').at(-1)!.detail, /changed \(value not logged\)/);
    assert.ok((await c.get(`/directory/${id('rohan.mehta')}`)).text.includes(marker));
  });
  it('the audit log is chained, viewable only by HR, exportable, and append-only', async () => {
    assert.ok(verifyAuditChain().ok);
    assert.equal((await (await login('anand.krishnan')).get('/isms/audit-log')).status, 403);
    const hr = await login('priya.raman'); const page = await hr.get('/isms/audit-log?action=auth.login'); assert.equal(page.status, 200); assert.match(page.text, /Chain verification/); assert.match(page.text, /intact/);
    assert.match((await hr.get('/isms/audit-log/export.csv')).text, /^seq,ts,actor/);
    assert.throws(() => run("UPDATE audit_log SET action = 'x' WHERE seq = 1"), /append-only/); assert.throws(() => run('DELETE FROM audit_log WHERE seq = 1'), /append-only/);
  });
  it('escapes user-supplied text everywhere it is rendered (XSS)', async () => {
    const c = await login('sneha.pillai'); await c.post('/isms/incidents', { kind: 'Near miss', title: '<img src=x onerror=alert(1)>', description: '"><script>alert(2)</script>' });
    const hr = await login('karthik.subramanian'); const inc = get('SELECT id FROM incidents ORDER BY id DESC LIMIT 1')!; const page = await hr.get(`/isms/incidents/${inc.id}`);
    assert.ok(!page.text.includes('<img src=x') && !page.text.includes('<script>alert(2)')); assert.match(page.text, /&lt;img src=x/);
    const list = await hr.get('/isms/incidents'); assert.ok(!list.text.includes('<img src=x'));
  });
  it('SQL-injection style input is treated as data', async () => {
    const c = await login('rohan.mehta'); const r = await c.get(`/directory?q=${encodeURIComponent("' OR 1=1; DROP TABLE employees;--")}`); assert.equal(r.status, 200); assert.ok(get<{ n: number }>('SELECT COUNT(*) n FROM employees')!.n > 10);
  });
  it('detects tampering even if the triggers are bypassed', async () => {
    dbm.db.exec('DROP TRIGGER audit_log_no_update'); dbm.db.exec('DROP TRIGGER audit_log_no_delete');
    const row = get('SELECT * FROM audit_log WHERE seq = 5')!; dbm.db.exec(`UPDATE audit_log SET actor_label = 'someone else' WHERE seq = 5`);
    let v = verifyAuditChain(); assert.equal(v.ok, false); assert.equal(v.brokenAt, 5); dbm.db.exec(`UPDATE audit_log SET actor_label = '${String(row.actor_label).replace(/'/g, "''")}' WHERE seq = 5`); assert.ok(verifyAuditChain().ok);
    dbm.db.exec('DELETE FROM audit_log WHERE seq = 7'); v = verifyAuditChain(); assert.equal(v.ok, false); assert.match(v.reason!, /removed|reordered|modified/);
  });
});

describe('Client access that goes with a role in the client master', () => {
  it('gives partner and delivery head level 6, project lead 5, support 4, with Basecamp and Dropbox from the joining date, once', async () => {
    const { fillFromClientMasterOnce } = await import('../src/routes/ops.ts');
    const E = (n: string) => get<any>('SELECT * FROM employees WHERE email = ?', EMAIL(n))!;
    const sneha = E('sneha.pillai'), rohan = E('rohan.mehta'), arjun = E('arjun.das'), meera = E('meera.iyer');
    const full = (e: any) => `${e.first_name} ${e.last_name}`;
    run("INSERT INTO clients (name, team, status) VALUES ('Fill Client', 'Fill Team', 'Existing')");
    const c = get<any>("SELECT id FROM clients WHERE name = 'Fill Client'")!.id;
    run("INSERT INTO ops_choices (kind, value, head, sort) VALUES ('team', 'Fill Team', ?, 90)", full(meera));
    run('INSERT INTO ops_client_master (client_id, partner, project_lead, project_support_1, project_support_2) VALUES (?,?,?,?,?)', c, full(sneha), full(rohan), full(arjun), 'Nobody Person');
    const cell = (e: any, system: string) => get<any>('SELECT v.value, v.given FROM ops_access_cell v JOIN ops_access_row r ON r.id = v.row_id JOIN ops_access_col k ON k.id = v.col_id WHERE r.system = ? AND r.client_id = ? AND k.employee_id = ?', system, c, e.id);
    // the record form proposes the same before anything is filled
    const hr = await login('priya.raman');
    const form = (await hr.get('/ops/access?client=Fill%20Client')).text;
    assert.match(form, /<option value="6" selected>Level 6<\/option>/); assert.match(form, new RegExp(`name="dropbox_given_0" type="date" value="${sneha.join_date}"`)); assert.equal(cell(sneha, 'unmaze'), undefined);
    // a removal and a date already recorded are respected
    await hr.post('/ops/access/record', { client: 'Fill Client', rows: '2', employee_id_0: String(arjun.id), dropbox_given_0: today(), employee_id_1: String(rohan.id), unmaze_level_1: '2', unmaze_given_1: today() });
    run("UPDATE ops_access_cell SET value = 'N', given = NULL WHERE row_id = (SELECT id FROM ops_access_row WHERE system = 'dropbox' AND client_id = ?) AND col_id = (SELECT id FROM ops_access_col WHERE system = 'dropbox' AND employee_id = ?)", c, arjun.id);

    const done = fillFromClientMasterOnce()!; assert.ok(done && done.changes >= 11 && done.unmatched >= 1);
    for (const [e, level] of [[sneha, 6], [meera, 6], [rohan, 5], [arjun, 4]] as Array<[any, number]>) assert.equal(cell(e, 'unmaze')!.value, `Level ${level}`, full(e));
    assert.equal(cell(rohan, 'unmaze')!.given, today(), 'a date already entered stays');
    assert.deepEqual({ ...cell(sneha, 'basecamp') }, { value: 'Y', given: sneha.join_date }); assert.deepEqual({ ...cell(meera, 'dropbox') }, { value: 'Y', given: meera.join_date });
    assert.equal(cell(arjun, 'dropbox')!.value, 'N', 'removed access stays removed');
    assert.equal(get<any>('SELECT access_level FROM client_staff WHERE client_id = ? AND employee_id = ?', c, sneha.id)!.access_level, 6);
    assert.ok(fs.readdirSync(path.join(tmp, 'backups')).some((f) => f.includes('access-fill')), 'a backup file exists');
    assert.equal(actions('ops.access_filled_from_master').length, 1);
    assert.equal(fillFromClientMasterOnce(), null, 'it runs one time only');
  });
});
