/* Org chart version history (mirrors the "Revision History" slide of the company's Org Chart deck:
   Version | Date | Author | Approved By | Change details). Each published version keeps a snapshot of the
   reporting structure so any earlier chart can be viewed and compared. No FK to employees on purpose:
   history must survive people leaving or the directory being reloaded. */
import { Router } from 'express';
import { all, get, run } from '../db.ts';
import { audit } from '../audit.ts';
import { isHR } from '../rbac.ts';
import { needPerm, render, back, notFound, S, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, fmtDate, nl2br } from '../views.ts';
import { fullName } from '../lib.ts';
import { readFile, sha256 } from '../crypto.ts';
import { safeName } from '../uploads.ts';
import { today, isDate, iso } from '../clock.ts';

export const orgVersionsRouter = Router();

type Snap = { id: number; name: string; designation: string | null; department: string | null; role: string; manager_id: number | null; manager: string | null };

export function snapshotNow(): Snap[] {
  const rows = all<any>("SELECT id, first_name, last_name, designation, department, role, manager_id FROM employees WHERE status != 'left' ORDER BY first_name, last_name");
  const names = new Map(rows.map((r) => [r.id, fullName(r)]));
  return rows.map((r) => ({ id: r.id, name: fullName(r), designation: r.designation, department: r.department, role: r.role, manager_id: r.manager_id, manager: r.manager_id ? names.get(r.manager_id) ?? null : null }));
}
const vnum = (v: string) => Number(/\d+/.exec(v)?.[0] ?? 0);
const nextVersion = () => {
  const max = all<{ version: string }>('SELECT version FROM org_chart_versions').reduce((m, r) => Math.max(m, Number(/\d+/.exec(r.version)?.[0] ?? 0)), 0);
  return `V${max + 1}`;
};

/** The chart of the latest issued version, shown at the top of the Org chart page. */
export function orgLatest() {
  const v = all<any>('SELECT * FROM org_chart_versions').sort((a, b) => vnum(b.version) - vnum(a.version))[0];
  if (!v) return html`<div class="card"><p class="muted">No version of the org chart has been issued yet.</p></div>`;
  const img = get<any>("SELECT 1 FROM org_chart_files WHERE version_id = ? AND kind = 'image'", v.id);
  return html`<div class="card"><h2>Current org chart · ${v.version} <span class="muted small">(${fmtDate(v.effective_date)})</span></h2>
    ${img ? html`<p><img src="/org/versions/${v.id}/image" alt="Org chart ${v.version}" class="orgimg"></p>` : html`<p class="muted">No chart picture is stored for this version.</p>`}
    <p class="small"><a href="/org/versions/${v.id}">Details of ${v.version}</a></p></div>`;
}

/** Revision-history card shown under the org chart. */
export function orgHistory(req: any) {
  const rows = all<any>('SELECT * FROM org_chart_versions').sort((a, b) => vnum(b.version) - vnum(a.version));
  const latest = rows[0]?.id;
  const approvers = all<any>("SELECT id, first_name, last_name, designation FROM employees WHERE status = 'active' AND role IN ('hr','manager') AND id != ? ORDER BY first_name", req.user!.id);
  return html`<div class="card"><h2>Revision history</h2>
  ${table(['Version', 'Date', 'Author', 'Approved by', 'Change details', ''], rows.map((r) => [html`<b>${r.version}</b>`, fmtDate(r.effective_date), r.author_name, r.approver_name, nl2br(r.change_details), html`<a href="/org/versions/${r.id}">${r.id === latest ? 'View chart' : 'Details'}</a>`]),
    { empty: 'No version has been recorded yet.' })}
  ${isHR(req.user) ? html`<h3>Publish a new version (${nextVersion()})</h3>
  <p class="muted small">Saves a snapshot of the chart as it is now (${all<any>("SELECT 1 FROM employees WHERE status != 'left'").length} people). The approver must be a different person from you.</p>
  ${form(req.sess!.csrf, '/org/versions', html`<div class="grid2">${input('effective_date', 'Date', today(), { type: 'date', required: true })}${select('approver_id', 'Approved by', approvers.map((a) => [a.id, `${fullName(a)} · ${a.designation ?? ''}`] as [number, string]), '', { required: true, blank: '— choose approver —' })}</div>
  ${textarea('change_details', 'Change details', '', { required: true, rows: 3 })}${button('Publish version', 'primary')}`, { confirm: 'Publish a new version of the org chart? It cannot be edited afterwards.' })}` : ''}</div>`;
}

orgVersionsRouter.post('/org/versions', needPerm('hrops.manage'), (req, res) => {
  const b = body(req), u = req.user!;
  const date = S(b.effective_date, 10), details = S(b.change_details, 1000), approver = get<any>("SELECT * FROM employees WHERE id = ? AND status = 'active' AND role IN ('hr','manager')", Number(S(b.approver_id, 10)));
  if (!isDate(date) || !details || !approver) return back(req, res, '/org', 'Date, change details and an approver are required.', 'err');
  if (approver.id === u.id) return back(req, res, '/org', 'The approver must be a different person from the author (segregation of duties).', 'err');
  const snap = snapshotNow(); const version = nextVersion();
  const r = run('INSERT INTO org_chart_versions (version, effective_date, author_id, author_name, approver_id, approver_name, change_details, snapshot, headcount, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    version, date, u.id, fullName(u), approver.id, fullName(approver), details, JSON.stringify(snap), snap.length, iso());
  audit(req, 'org.version_published', 'org_chart_version', r.id, { version, approver: approver.id, headcount: snap.length });
  back(req, res, `/org/versions/${r.id}`, `Org chart ${version} published.`);
});

orgVersionsRouter.get('/org/versions/:id', needPerm('org.view'), (req, res) => {
  const v = get<any>('SELECT * FROM org_chart_versions WHERE id = ?', idParam(req)); if (!v) return notFound(req, res);
  const snap: Snap[] | null = v.snapshot ? JSON.parse(v.snapshot) : null;
  const prev = all<any>('SELECT * FROM org_chart_versions WHERE snapshot IS NOT NULL').filter((p) => vnum(p.version) < vnum(v.version)).sort((a, b) => vnum(b.version) - vnum(a.version))[0];
  const files = all<any>('SELECT kind, file_name FROM org_chart_files WHERE version_id = ?', v.id); const hasImg = files.some((x) => x.kind === 'image'); const ppt = files.find((x) => x.kind === 'pptx');
  const old: Snap[] | null = prev ? JSON.parse(prev.snapshot) : null;
  let changes: unknown[][] = [];
  if (snap && old) {
    const o = new Map(old.map((p) => [p.id, p])), n = new Map(snap.map((p) => [p.id, p]));
    for (const p of snap) { const q = o.get(p.id); if (!q) changes.push([p.name, 'Joined', `${p.designation ?? ''}${p.manager ? ` · reports to ${p.manager}` : ''}`]);
      else { if (q.manager !== p.manager) changes.push([p.name, 'Reporting line changed', `${q.manager ?? '—'} → ${p.manager ?? '—'}`]); if (q.designation !== p.designation) changes.push([p.name, 'Designation changed', `${q.designation ?? '—'} → ${p.designation ?? '—'}`]); if (q.department !== p.department) changes.push([p.name, 'Team changed', `${q.department ?? '—'} → ${p.department ?? '—'}`]); } }
    for (const q of old) if (!n.has(q.id)) changes.push([q.name, 'Left the chart', q.designation ?? '']);
  }
  // indented tree of the snapshot
  const kids = new Map<number | null, Snap[]>(); const ids = new Set((snap ?? []).map((p) => p.id));
  for (const p of snap ?? []) { const k = p.manager_id && ids.has(p.manager_id) ? p.manager_id : null; (kids.get(k) ?? kids.set(k, []).get(k)!).push(p); }
  const seen = new Set<number>();
  const node = (p: Snap): any => { if (seen.has(p.id)) return ''; seen.add(p.id); const ks = kids.get(p.id) ?? [];
    return html`<li><span class="node role-${p.role}"><b>${p.name}</b><small>${p.designation}</small><small>${p.department}</small></span>${ks.length ? html`<ul>${ks.map(node)}</ul>` : ''}</li>`; };
  res.send(render(req, `Org chart ${v.version}`, html`
  <div class="card"><table><tbody><tr><th>Version</th><td>${v.version}</td></tr><tr><th>Date</th><td>${fmtDate(v.effective_date)}</td></tr><tr><th>Author</th><td>${v.author_name}</td></tr><tr><th>Approved by</th><td>${v.approver_name}</td></tr>
  <tr><th>Change details</th><td>${nl2br(v.change_details)}</td></tr>${snap ? html`<tr><th>People on the chart</th><td>${snap.length}</td></tr>` : ''}</tbody></table></div>
  ${hasImg || ppt ? html`<div class="card"><h2>Chart as issued with ${v.version}</h2>${hasImg ? html`<p><img src="/org/versions/${v.id}/image" alt="Org chart ${v.version}" class="orgimg"></p>` : ''}${ppt ? html`<p><a class="btn" href="/org/versions/${v.id}/file">Download the PowerPoint (${ppt.file_name})</a></p>` : ''}</div>` : ''}
  ${snap ? html`${old ? html`<div class="card"><h2>Changes since ${prev.version}</h2>${table(['Person', 'Change', 'Detail'], changes, { empty: 'No difference in people or reporting lines.' })}</div>` : ''}
  <div class="card"><h2>Chart as at ${v.version}</h2><div class="orgwrap"><ul class="tree">${(kids.get(null) ?? []).map(node)}</ul></div></div>`
    : hasImg || ppt ? '' : html`<div class="card"><p class="muted">No chart was stored for this version.</p></div>`}
  <p><a href="/org">← Back to the org chart</a></p>`, { wide: true }));
});

/* The uploaded PowerPoint (download) and its chart picture (shown on the details page). Integrity-checked; every download is logged. */
for (const [kind, route] of [['pptx', 'file'], ['image', 'image']] as const) {
  orgVersionsRouter.get(`/org/versions/:id/${route}`, needPerm('org.view'), (req, res) => {
    const x = get<any>('SELECT f.*, v.version FROM org_chart_files f JOIN org_chart_versions v ON v.id = f.version_id WHERE f.version_id = ? AND f.kind = ?', idParam(req), kind);
    if (!x) return notFound(req, res);
    const buf = readFile(x.file_path);
    if (sha256(buf) !== x.file_sha256) { audit(req, 'org.file_integrity_failure', 'org_chart_version', x.version_id); return res.status(500).send('Integrity check failed for this file. It has been logged.'); }
    if (kind === 'pptx') audit(req, 'org.file_downloaded', 'org_chart_version', x.version_id, { version: x.version });
    res.set({ 'Content-Type': x.file_mime, 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': kind === 'pptx' ? `attachment; filename="${safeName(x.file_name)}"` : 'inline' }).send(buf);
  });
}
