import type { Request, Response, NextFunction } from 'express';
import { html, raw, esc, Raw, classBadge } from './views.ts';
import { can } from './rbac.ts';
import { audit } from './audit.ts';
import { run, get } from './db.ts';
import { config, secureCookies } from './config.ts';

/* ---------- input helpers (server-side validation, A.8.28) ---------- */
export const S = (v: unknown, max = 500): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
export const I = (v: unknown): number | null => { if (typeof v !== 'string' && typeof v !== 'number') return null; const n = Number(v); return v !== '' && Number.isInteger(n) ? n : null; };
export const N = (v: unknown): number | null => { if (typeof v !== 'string' && typeof v !== 'number') return null; const n = Number(v); return v !== '' && Number.isFinite(n) ? n : null; };
export const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | null => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : null);
export const B = (v: unknown) => v === '1' || v === 'on' || v === 'true';
export const idParam = (req: Request, name = 'id'): number => { const n = Number(req.params[name]); return Number.isInteger(n) && n > 0 ? n : -1; };
export const body = (req: Request): Record<string, unknown> => (req.body ?? {}) as Record<string, unknown>;

/* ---------- flash + redirects ---------- */
export function flash(req: Request, msg: string, kind: 'ok' | 'err' = 'ok') {
  if (req.sess) run('UPDATE sessions SET flash = ? WHERE id_hash = ?', JSON.stringify({ msg, kind }), req.sess.id_hash);
}
export function back(req: Request, res: Response, to: string, msg?: string, kind: 'ok' | 'err' = 'ok') {
  if (msg) flash(req, msg, kind);
  res.redirect(303, to);
}

/* ---------- permission middleware ---------- */
export const needPerm = (perm: string) => (req: Request, res: Response, next: NextFunction) => {
  if (can(req.user, perm)) return next();
  return forbidden(req, res, `missing permission ${perm}`);
};
export function forbidden(req: Request, res: Response, why = '') {
  audit(req, 'access.denied', 'route', req.method + ' ' + req.path, why);
  res.status(403).send(render(req, 'Access denied', html`<div class="card"><h2>Access denied</h2><p>Your role does not allow this action. If you believe this is wrong, contact HR. The attempt has been logged.</p></div>`));
}
export function notFound(req: Request, res: Response) {
  res.status(404).send(render(req, 'Not found', html`<div class="card"><h2>Not found</h2><p>That record does not exist or is not visible to you.</p></div>`));
}

/* ---------- layout ---------- */
interface NavItem { href: string; label: string; perm?: string; group?: string; sub?: string; ops?: boolean }
const NAV: NavItem[] = [
  // Client operations (OPS) tab
  { href: '/ops', label: 'Overview', perm: 'ops.view', ops: true },
  { href: '/ops/clients', label: 'Client master', perm: 'ops.view', ops: true },
  { href: '/directory?tab=ops', label: 'Employee directory', perm: 'dir.view', ops: true },
  { href: '/ops/onboarding', label: 'Client onboarding', perm: 'ops.view', ops: true },
  { href: '/ops/access', label: 'Access matrix', perm: 'ops.view', ops: true },
  { href: '/ops/mfa', label: 'MFA status', perm: 'ops.view', ops: true },
  { href: '/ops/team-weekly', label: 'Team', perm: 'ops.view', sub: 'Weekly meeting', ops: true },
  { href: '/ops/weekly', label: 'Next Gen', perm: 'ops.view', sub: 'Weekly meeting', ops: true },
  { href: '/ops/exit', label: 'Client offboarding', perm: 'ops.view', ops: true },
  // Human resources (HR) tab
  { href: '/', label: 'Dashboard' },
  { href: '/directory', label: 'Directory', perm: 'dir.view' },
  { href: '/ops/clients?tab=hr', label: 'Client master', perm: 'ops.view' },
  { href: '/org', label: 'Org chart', perm: 'org.view' },
  { href: '/leave', label: 'Leave', perm: 'leave.apply' },
  { href: '/holidays', label: 'Holidays', perm: 'holiday.view' },
  { href: '/attendance', label: 'Attendance', perm: 'attendance.self' },
  { href: '/onboarding', label: 'Onboarding & tasks', perm: 'tasks.own' },
  { href: '/appraisals', label: 'Appraisals', perm: 'appraisal.self' },
  { href: '/policies', label: 'HR policies', perm: 'policy.view' },
  { href: '/training', label: 'Training', perm: 'training.self' },
  { href: '/skills', label: 'Skills', perm: 'skills.self' },
  { href: '/training/feedback', label: 'Training feedback', perm: 'training.manage' },
  { href: '/compliance', label: 'Employee file compliance', perm: 'hrops.manage', group: 'HR records' },
  { href: '/hr-records', label: 'HR record checklist', perm: 'hrops.manage', group: 'HR records' },
  { href: '/exits', label: 'Exits', perm: 'hrops.manage', group: 'HR records' },
  { href: '/conduct', label: 'Conduct records', perm: 'hrops.manage', group: 'HR records' },
  { href: '/job-descriptions', label: 'Job descriptions', perm: 'hrops.manage', group: 'HR records' },
  { href: '/isms/documents', label: 'ISMS documents', perm: 'isms.docs.view', group: 'Information security' },
  { href: '/isms/incidents', label: 'Report / incidents', perm: 'incident.report', group: 'Information security' },
  { href: '/isms/escalation', label: 'IT escalation matrix', perm: 'isms.docs.view', group: 'Information security' },
  { href: '/isms', label: 'ISMS dashboard', perm: 'isms.manage', group: 'Information security' },
  { href: '/isms/context', label: 'Context & objectives', perm: 'isms.manage', group: 'Information security' },
  { href: '/isms/risks', label: 'Risk register', perm: 'isms.manage', group: 'Information security' },
  { href: '/isms/soa', label: 'Statement of Applicability', perm: 'isms.manage', group: 'Information security' },
  { href: '/isms/actions', label: 'Corrective actions', perm: 'isms.manage', group: 'Information security' },
  { href: '/isms/audits', label: 'Internal audits', perm: 'isms.manage', group: 'Information security' },
  { href: '/isms/reviews', label: 'Management review', perm: 'isms.manage', group: 'Information security' },
  { href: '/isms/access-reviews', label: 'Access reviews', perm: 'access.review', group: 'Information security' },
  { href: '/isms/jml', label: 'Joiner-mover-leaver', perm: 'jml.manage', group: 'Information security' },
  { href: '/isms/retention', label: 'Retention & deletion', perm: 'retention.manage', group: 'Information security' },
  { href: '/isms/audit-log', label: 'Audit log', perm: 'audit.view', group: 'Information security' },
];

/** Which of the two entry tabs a page belongs to. The employee directory and the client master are in both: they stay in the tab they were opened from. */
function inOpsTab(req: Request): boolean {
  const under = (p: string) => req.path === p || req.path.startsWith(p + '/');
  const shared = under('/directory') || under('/ops/clients');
  let ops = under('/ops') || req.path === '/clients';
  if (shared) {
    const asked = oneOf(req.query.tab, ['ops', 'hr'] as const) ?? /(?:^|;\s*)tab=(ops|hr)\b/.exec(req.headers.cookie ?? '')?.[1];
    if (asked) ops = asked === 'ops';
  }
  req.res?.cookie('tab', ops ? 'ops' : 'hr', { httpOnly: true, sameSite: 'lax', secure: secureCookies, path: '/' });
  return ops;
}

export function render(req: Request, title: string, content: unknown, o: { classification?: string; wide?: boolean } = {}): string {
  // Until MFA is satisfied the user sees a bare page (no navigation, no identity details)
  const u = req.user && req.sess?.mfa_ok ? req.user : undefined;
  let flashHtml: Raw | string = '';
  if (req.user && req.sess) {
    const row = get<{ flash: string | null }>('SELECT flash FROM sessions WHERE id_hash = ?', req.sess.id_hash);
    if (row?.flash) {
      try { const f = JSON.parse(row.flash); flashHtml = html`<div class="flash ${f.kind}" role="status">${f.msg}</div>`; } catch { /* ignore */ }
      run('UPDATE sessions SET flash = NULL WHERE id_hash = ?', req.sess.id_hash);
    }
  }
  // two entry tabs: Human resources and Client operations, each with its own side menu
  const inOps = !!u && inOpsTab(req);
  const items = u ? NAV.filter((n) => !!n.ops === inOps && (!n.perm || can(u, n.perm))) : [];
  const tab = (href: string, label: string, on: boolean) => html`<a href="${href}" class="${on ? 'active' : ''}" ${on ? raw('aria-current="page"') : ''}>${label}</a>`;
  let lastGroup: string | undefined = undefined, lastSub: string | undefined = undefined;
  const nav = items.map((n) => {
    const head = n.group && n.group !== lastGroup ? html`<div class="navgroup">${n.group}</div>` : '';
    const parent = n.sub && n.sub !== lastSub ? html`<div class="navparent">${n.sub}</div>` : ''; // a menu entry that only holds the ones under it
    lastGroup = n.group; lastSub = n.sub;
    const at = n.href.split('?')[0];
    const active = at === '/' || at === '/ops' ? req.path === at : req.path === at || (at !== '/isms' && req.path.startsWith(at + '/'));
    return html`${head}${parent}<a href="${n.href}" class="${n.sub ? 'navchild ' : ''}${active ? 'active' : ''}">${n.label}</a>`;
  });
  const cls = o.classification ?? 'Internal';
  return '<!DOCTYPE html>' + html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Artham HR App</title><link rel="stylesheet" href="/static/app.css"><script src="/static/app.js" defer></script></head>
<body>${u ? html`<header class="top"><div class="brand">Artham <span>HR App</span></div>
<nav class="modtabs" aria-label="Sections">${tab('/', 'Human Resources (HR)', !inOps)}${can(u, 'ops.view') ? tab('/ops', 'Client Operations (OPS)', inOps) : ''}</nav>
<div class="who">${classBadge(cls)} <a href="/account">${u.first_name} ${u.last_name}</a> <span class="badge role-${u.role}">${u.role === 'hr' ? 'HR' : u.role}</span>
<form method="post" action="/logout" class="inline"><input type="hidden" name="_csrf" value="${req.sess?.csrf ?? ''}"><button class="linkbtn" type="submit">Sign out</button></form></div></header>
<div class="shell"><nav class="side" aria-label="Main"><button type="button" class="sidetoggle" data-side-toggle aria-expanded="true">« Hide menu</button>${nav}</nav><main class="${o.wide ? 'wide' : ''}">${flashHtml}<h1>${title}</h1>${content}</main></div>`
    : html`<main class="solo">${flashHtml}<h1>${title}</h1>${content}${req.user ? html`<form method="post" action="/logout"><input type="hidden" name="_csrf" value="${req.sess?.csrf ?? ''}"><button class="btn" type="submit">Cancel and sign out</button></form>` : ''}</main>`}
<footer>Classification: ${cls} · Handle personal data per the Information Security Policy · Test data only in this demo</footer></body></html>`.s;
}

/** Wrap a handler so thrown errors become a generic 500 and a system.error audit event (no stack to the user). */
export function fail(req: Request, res: Response, e: unknown) {
  const ref = Math.random().toString(36).slice(2, 8).toUpperCase();
  console.error(`[${ref}]`, e);
  try { audit(req, 'system.error', 'route', req.method + ' ' + req.path, `ref ${ref}: ${(e as Error)?.message?.slice(0, 120)}`); } catch { /* ignore */ }
  if (!res.headersSent) res.status(500).send(render(req, 'Something went wrong', html`<div class="card"><p>An unexpected error occurred (reference <b>${ref}</b>). Please tell HR / the ISMS owner quoting this reference.</p></div>`));
}
export { esc, raw };
