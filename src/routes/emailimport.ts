/* HR tool for identity data: edit a person's name / work email (the bulk-paste import page was removed; the command-line import
   in scripts/import-emails.ts still uses the matching helpers below). The work email is the sign-in name, so every change is
   audited and the person's sessions are ended. */
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { dataDir } from '../config.ts';
import { revokeSessions } from '../auth.ts';
import { needPerm, render, back, notFound, S, body, idParam } from '../http.ts';
import { html, table, form, input, textarea, button, esc } from '../views.ts';
import { fullName } from '../lib.ts';

export const emailImportRouter = Router();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const isPlaceholderEmail = (e: string) => /@pending\.invalid$/i.test(e);

export type ImportRow = { line: number; name: string; email: string; status: 'ok' | 'unchanged' | 'error'; reason?: string; emp?: any };

/** "Name<TAB or , or ;>email" lines. A header line (contains the word "email" and no @) is skipped. */
export function parseList(text: string): Array<{ line: number; name: string; email: string }> {
  const out: Array<{ line: number; name: string; email: string }> = [];
  text.replace(/\r/g, '').split('\n').forEach((raw, i) => {
    const l = raw.trim(); if (!l) return;
    const cells = l.split(/\t|;|,/).map((c) => c.trim().replace(/^"|"$/g, '')).filter(Boolean);
    if (out.length === 0 && !cells.some((c) => c.includes('@')) && /e-?mail/i.test(l)) return; // header line (first line only)
    const email = cells.find((c) => c.includes('@')) ?? (cells.length > 1 ? cells[cells.length - 1] : ''); const name = cells.filter((c) => c !== email).join(' ').trim();
    out.push({ line: i + 1, name, email: email.toLowerCase() });
  });
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[.\-_]/g, ' ').replace(/\s+/g, ' ').trim();
/** Optional per-installation nicknames (data/import-config.json "aliases": { "short name": "Full name" }); never part of the source code. */
function aliases(): Record<string, string> {
  try { const c = JSON.parse(fs.readFileSync(path.join(dataDir, 'import-config.json'), 'utf8')); return Object.fromEntries(Object.entries(c.aliases ?? {}).map(([k, v]) => [norm(k), norm(String(v))])); } catch { return {}; }
}

export function matchList(rows: Array<{ line: number; name: string; email: string }>): ImportRow[] {
  const emps = all<any>('SELECT * FROM employees'); const al = aliases();
  const find = (name: string): { emp?: any; reason?: string } => {
    let n = norm(name); n = al[n] ?? n; if (!n) return { reason: 'No name on this line' };
    const full = emps.filter((e) => norm(fullName(e)) === n); if (full.length === 1) return { emp: full[0] }; if (full.length > 1) return { reason: 'Several employees have this name' };
    const first = emps.filter((e) => norm(e.first_name) === n); if (first.length === 1) return { emp: first[0] };
    const act = first.filter((e) => e.status !== 'left'); if (act.length === 1) return { emp: act[0] };
    if (first.length > 1) return { reason: 'More than one employee has this first name; use the full name' };
    const pre = emps.filter((e) => norm(fullName(e)).startsWith(n + ' ') || n.startsWith(norm(e.first_name) + ' ') && norm(e.last_name).startsWith(n.slice(norm(e.first_name).length + 1)));
    if (pre.length === 1) return { emp: pre[0] }; if (pre.length > 1) return { reason: 'Matches more than one employee' };
    return { reason: 'No employee with this name' };
  };
  const out: ImportRow[] = rows.map((r) => {
    if (!EMAIL.test(r.email)) return { ...r, status: 'error', reason: r.email ? 'Not a valid email address' : 'No email address on this line' };
    const m = find(r.name); if (!m.emp) return { ...r, status: 'error', reason: m.reason };
    if (m.emp.email.toLowerCase() === r.email) return { ...r, emp: m.emp, status: 'unchanged', reason: 'Already has this email' };
    const owner = emps.find((e) => e.email.toLowerCase() === r.email && e.id !== m.emp.id);
    if (owner) return { ...r, emp: m.emp, status: 'error', reason: `This email already belongs to ${fullName(owner)}` };
    return { ...r, emp: m.emp, status: 'ok' };
  });
  // the same email or the same person twice in one list
  const byEmail = new Map<string, number>(), byEmp = new Map<number, number>();
  for (const r of out) { if (r.status !== 'ok') continue; byEmail.set(r.email, (byEmail.get(r.email) ?? 0) + 1); byEmp.set(r.emp.id, (byEmp.get(r.emp.id) ?? 0) + 1); }
  for (const r of out) if (r.status === 'ok' && (byEmail.get(r.email)! > 1 || byEmp.get(r.emp.id)! > 1)) { r.status = 'error'; r.reason = 'Appears more than once in the list'; }
  return out;
}

/** Name / email editor shown on a person's page (HR only). */
export function identityCard(req: any, e: any) {
  return html`<div class="card"><h2>Edit name and work email (HR)</h2>${form(req.sess!.csrf, `/directory/${e.id}/identity`, html`<div class="grid2">
    ${input('first_name', 'First name', e.first_name, { required: true })}${input('last_name', 'Last name', e.last_name, { required: true })}${input('email', 'Work email (sign-in name)', e.email, { type: 'email', required: true })}</div>${button('Save', 'primary')}`)}
  <p class="muted small">Changing the email changes the sign-in name and signs this person out. ${isPlaceholderEmail(e.email) ? 'This is a placeholder email.' : ''}</p></div>`;
}

emailImportRouter.post('/directory/:id/identity', needPerm('employee.manage'), (req, res) => {
  const id = idParam(req), b = body(req), e = get<any>('SELECT * FROM employees WHERE id = ?', id); if (!e) return notFound(req, res);
  const n = { first_name: S(b.first_name, 60), last_name: S(b.last_name, 60), email: S(b.email, 120).toLowerCase() };
  if (!n.first_name || !n.last_name || !EMAIL.test(n.email)) return back(req, res, `/directory/${id}`, 'First name, last name and a valid email are required.', 'err');
  if (get('SELECT 1 FROM employees WHERE email = ? AND id != ?', n.email, id)) return back(req, res, `/directory/${id}`, 'Another employee already has that email.', 'err');
  const diff: Record<string, unknown> = {}; for (const k of ['first_name', 'last_name', 'email'] as const) if (String(e[k]) !== n[k] && !(k === 'email' && e.email.toLowerCase() === n.email)) diff[k] = [e[k], n[k]];
  if (!Object.keys(diff).length) return back(req, res, `/directory/${id}`, 'No changes.');
  tx(() => { run('UPDATE employees SET first_name = ?, last_name = ?, email = ? WHERE id = ?', n.first_name, n.last_name, n.email, id); if (diff.email && id !== req.user!.id) revokeSessions(id); });
  audit(req, 'employee.identity_changed', 'employee', id, diff);
  back(req, res, `/directory/${id}`, diff.email && id !== req.user!.id ? 'Saved. They have been signed out and will use the new email to sign in.' : 'Saved.');
});
void esc;
