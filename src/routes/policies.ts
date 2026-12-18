import { Router, type Request, type Response } from 'express';
import path from 'node:path';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { can, canReadClass, isHR } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, B, oneOf, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, statusBadge, classBadge, checkbox, fmtDate, fmtTs, nl2br, opts, CLASSIFICATIONS, raw } from '../views.ts';
import { fullName, empOptions, activeEmployees, hrUsers } from '../lib.ts';
import { today, isDate, addMonths, iso } from '../clock.ts';
import { storeFile, readFile, sha256, secureDeleteFile } from '../crypto.ts';
import { validateUpload, safeName, allowedExtensions } from '../uploads.ts';

export const policiesRouter = Router();

const CURRENT = `(SELECT id FROM document_versions WHERE document_id = d.id AND status = 'published' AND effective_date <= ? ORDER BY effective_date DESC, id DESC LIMIT 1)`;
export const currentVersion = (docId: number) => get(`SELECT * FROM document_versions WHERE document_id = ? AND status = 'published' AND effective_date <= ? ORDER BY effective_date DESC, id DESC LIMIT 1`, docId, today());
/** Mandatory documents whose current version this employee has not acknowledged. */
export function pendingAcks(empId: number, kind?: string) {
  return all(`SELECT d.*, v.id vid, v.version, v.effective_date FROM documents d JOIN document_versions v ON v.id = ${CURRENT}
    WHERE d.requires_ack = 1 AND d.status = 'active' ${kind ? 'AND d.kind = ?' : ''} AND NOT EXISTS (SELECT 1 FROM acknowledgements a WHERE a.version_id = v.id AND a.employee_id = ?) ORDER BY d.code`, today(), ...(kind ? [kind] : []), empId);
}
export function ackStats(versionId: number) {
  const total = get<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE status != 'left' AND is_active = 1")!.n;
  const done = get<{ n: number }>("SELECT COUNT(*) n FROM acknowledgements a JOIN employees e ON e.id = a.employee_id WHERE a.version_id = ? AND e.status != 'left' AND e.is_active = 1", versionId)!.n;
  return { total, done, pct: total ? Math.round((done / total) * 100) : 0 };
}
const MIME: Record<string, string> = { '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.txt': 'text/plain', '.md': 'text/markdown' };

function mount(base: string, kind: 'HR_POLICY' | 'ISMS', title: string, viewPerm: string, managePerm: string) {
  const loadDoc = (req: Request, res: Response) => {
    const d = get('SELECT * FROM documents WHERE id = ? AND kind = ?', idParam(req), kind);
    if (!d) { notFound(req, res); return null; }
    if (!canReadClass(req.user!, d.classification)) { forbidden(req, res, `document classified ${d.classification}`); return null; }
    return d;
  };

  policiesRouter.get(base, needPerm(viewPerm), (req, res) => {
    const u = req.user!; const hr = can(u, managePerm);
    const docs = all(`SELECT d.*, v.id vid, v.version, v.effective_date, o.first_name of, o.last_name ol FROM documents d LEFT JOIN document_versions v ON v.id = ${CURRENT} LEFT JOIN employees o ON o.id = d.owner_id WHERE d.kind = ? AND d.status = 'active' ORDER BY d.code`, today(), kind)
      .filter((d) => canReadClass(u, d.classification));
    const acked = new Set(all('SELECT version_id FROM acknowledgements WHERE employee_id = ?', u.id).map((r) => r.version_id));
    res.send(render(req, title, html`
    ${pendingAcks(u.id, kind).length ? html`<div class="flash err">You have ${pendingAcks(u.id, kind).length} document(s) awaiting your acknowledgement.</div>` : ''}
    ${table(['Code', 'Title', 'Category', 'Class.', 'Version', 'Effective', 'Next review', ...(hr ? ['Acknowledged'] : ['My acknowledgement'])], docs.map((d) => {
      const nr = d.effective_date ? addMonths(d.effective_date, d.review_months) : null; const st = d.vid ? ackStats(d.vid) : null;
      return [d.code, html`<a href="${base}/${d.id}">${d.title}</a>`, d.category, classBadge(d.classification), d.version ?? html`<span class="muted">none published</span>`, fmtDate(d.effective_date),
        nr ? html`<span class="${nr < today() ? 'overdue' : ''}">${fmtDate(nr)}${nr < today() ? ' · overdue' : ''}</span>` : '—',
        hr ? (d.requires_ack && st ? `${st.done}/${st.total} (${st.pct}%)` : 'n/a') : (!d.requires_ack ? 'not required' : !d.vid ? '—' : acked.has(d.vid) ? statusBadge('completed') : statusBadge('pending'))];
    }), { empty: 'No documents published yet.' })}
    ${hr ? html`<div class="card"><h2>New ${kind === 'ISMS' ? 'ISMS document' : 'policy'}</h2>${form(req.sess!.csrf, base, html`<div class="grid2">
      ${input('code', 'Document code', '', { required: true, attrs: 'maxlength="20" placeholder="e.g. HR-POL-010"' })}${input('title', 'Title', '', { required: true })}
      ${input('category', 'Category', kind === 'ISMS' ? 'Policy' : 'HR policy', { required: true })}${select('classification', 'Classification', opts(CLASSIFICATIONS), 'Internal')}
      ${select('owner_id', 'Document owner', empOptions(hrUsers()), u.id)}${input('review_months', 'Review every (months)', '12', { type: 'number', attrs: 'min="1" max="60"' })}
      ${input('version', 'Version', '1.0', { required: true, attrs: 'maxlength="12"' })}${input('effective_date', 'Effective date', today(), { type: 'date', required: true })}</div>
      ${textarea('summary', 'Summary / change note', '', { rows: 2 })}${textarea('body', 'Policy text (or upload a file below)', '', { rows: 6 })}
      <label class="f"><span>Upload file (${allowedExtensions})</span><input type="file" name="file"></label>${checkbox('requires_ack', 'Employees must acknowledge', kind === 'ISMS')}
      ${button('Create as draft', 'primary')}`, { multipart: true })}<p class="muted small">New versions are drafts until a <b>different</b> HR user publishes them (document-control approval).</p></div>` : ''}`));
  });

  policiesRouter.post(base, needPerm(managePerm), (req, res) => {
    const b = body(req); const u = req.user!;
    const code = S(b.code, 20).toUpperCase(), titleT = S(b.title, 150), version = S(b.version, 12), eff = S(b.effective_date, 10);
    const cls = oneOf(b.classification, CLASSIFICATIONS), months = I(b.review_months) ?? 12; const txt = S(b.body, 50000);
    const err = (m: string) => back(req, res, base, m, 'err');
    if (!/^[A-Z0-9][A-Z0-9.\-]{1,19}$/.test(code) || !titleT || !version || !isDate(eff) || !cls) return err('Code, title, version, effective date and classification are required (code: letters, digits, - and .).');
    if (get('SELECT 1 FROM documents WHERE code = ?', code)) return err('That document code already exists.');
    const f = (req as any).file as Express.Multer.File | undefined; const bad = validateUpload(f); if (bad) return err(bad);
    if (!txt && !f) return err('Provide policy text or upload a file.');
    const owner = I(b.owner_id) ?? u.id;
    tx(() => {
      const d = run('INSERT INTO documents (kind, code, title, category, classification, owner_id, requires_ack, review_months, created_at) VALUES (?,?,?,?,?,?,?,?,?)', kind, code, titleT, S(b.category, 60) || 'General', cls, owner, B(b.requires_ack), Math.min(Math.max(months, 1), 60), iso());
      const sf = f ? storeFile(f.buffer) : null;
      run('INSERT INTO document_versions (document_id, version, effective_date, summary, body, file_name, file_mime, file_path, file_sha256, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        d.id, version, eff, S(b.summary, 500), txt || null, f ? safeName(f.originalname) : null, f ? MIME[path.extname(f.originalname).toLowerCase()] : null, sf?.path, sf?.sha256, 'draft', u.id, iso());
      audit(req, 'document.created', 'document', d.id, { code, kind, classification: cls });
      (res.locals as any).newId = d.id;
    });
    back(req, res, `${base}/${(res.locals as any).newId}`, 'Created as draft. A different HR user must publish it.');
  });

  policiesRouter.get(`${base}/:id`, needPerm(viewPerm), (req, res) => {
    const u = req.user!; const d = loadDoc(req, res); if (!d) return;
    const hr = can(u, managePerm); const cur = currentVersion(d.id);
    const versions = all('SELECT v.*, c.first_name cf, c.last_name cl, a.first_name af, a.last_name al FROM document_versions v LEFT JOIN employees c ON c.id = v.created_by LEFT JOIN employees a ON a.id = v.approved_by WHERE v.document_id = ? ORDER BY v.effective_date DESC, v.id DESC', d.id)
      .filter((v) => hr || v.status === 'published' && v.effective_date <= today());
    const mine = cur ? get('SELECT * FROM acknowledgements WHERE version_id = ? AND employee_id = ?', cur.id, u.id) : null;
    audit(req, 'document.viewed', 'document', d.id);
    const tracker = hr && cur && d.requires_ack ? (() => {
      const rows = all(`SELECT e.first_name, e.last_name, e.department, a.acked_at FROM employees e LEFT JOIN acknowledgements a ON a.employee_id = e.id AND a.version_id = ? WHERE e.status != 'left' AND e.is_active = 1 ORDER BY (a.acked_at IS NULL) DESC, e.first_name`, cur.id);
      const st = ackStats(cur.id);
      return html`<div class="card"><h2>Acknowledgement tracker · v${cur.version}</h2><p><progress max="100" value="${st.pct}"></progress> ${st.done} of ${st.total} (${st.pct}%)</p>${table(['Employee', 'Department', 'Acknowledged'], rows.map((r) => [fullName(r), r.department, r.acked_at ? fmtTs(r.acked_at) : html`<span class="overdue">pending</span>`]))}</div>`;
    })() : '';
    res.send(render(req, `${d.code} · ${d.title}`, html`
    <p><a href="${base}">← ${title}</a></p>
    <div class="card"><dl class="kv"><dt>Category</dt><dd>${d.category}</dd><dt>Classification</dt><dd>${classBadge(d.classification)}</dd><dt>Owner</dt><dd>${fullName(get('SELECT * FROM employees WHERE id = ?', d.owner_id) as any)}</dd>
    <dt>Review cycle</dt><dd>every ${d.review_months} months</dd><dt>Acknowledgement</dt><dd>${d.requires_ack ? 'Required from all employees' : 'Not required'}</dd><dt>Status</dt><dd>${statusBadge(d.status)}</dd></dl></div>
    ${cur ? html`<div class="card"><h2>Current version ${cur.version} <small class="muted">effective ${fmtDate(cur.effective_date)}</small></h2>${cur.summary ? html`<p class="muted">${cur.summary}</p>` : ''}
      ${cur.body ? html`<div class="doc">${nl2br(cur.body)}</div>` : ''}${cur.file_name ? html`<p>📎 <a href="${base}/versions/${cur.id}/file">${cur.file_name}</a></p>` : ''}
      ${d.requires_ack ? (mine ? html`<p class="flash ok">You acknowledged this version on ${fmtTs(mine.acked_at)}.</p>` : form(req.sess!.csrf, `${base}/${d.id}/acknowledge`, html`<input type="hidden" name="version_id" value="${cur.id}">${button('I have read and understood this document', 'primary')}`)) : ''}</div>` : html`<div class="card"><p class="muted">No version is in force yet.</p></div>`}
    ${tracker}
    <div class="card"><h2>Version history</h2>${table(['Version', 'Effective', 'Status', 'Author', 'Approved by', 'Change note', 'SHA-256', ''], versions.map((v) => [v.version, fmtDate(v.effective_date), statusBadge(v.status), v.cf ? `${v.cf} ${v.cl}` : '—', v.af ? `${v.af} ${v.al}` : '—', v.summary ?? '', v.file_sha256 ? html`<code>${v.file_sha256.slice(0, 10)}…</code>` : '',
      hr && v.status === 'draft' ? (v.created_by === u.id ? html`<span class="muted small">needs another approver</span>` : form(req.sess!.csrf, `${base}/versions/${v.id}/publish`, button('Approve & publish', 'ok'), { cls: 'inline' })) : (v.file_name ? html`<a href="${base}/versions/${v.id}/file">file</a>` : '')]))}</div>
    ${hr ? html`<div class="card"><h2>Add new version</h2>${form(req.sess!.csrf, `${base}/${d.id}/versions`, html`<div class="grid2">${input('version', 'Version', '', { required: true, attrs: 'maxlength="12"' })}${input('effective_date', 'Effective date', today(), { type: 'date', required: true })}</div>
      ${textarea('summary', 'What changed', '', { required: true, rows: 2 })}${textarea('body', 'Full text (or upload file)', cur?.body ?? '', { rows: 8 })}<label class="f"><span>Upload file</span><input type="file" name="file"></label>${button('Save as draft', 'primary')}`, { multipart: true })}
      ${d.status === 'active' ? form(req.sess!.csrf, `${base}/${d.id}/retire`, button('Retire document', 'danger'), { confirm: 'Retire this document? It will no longer appear in the active list.' }) : ''}</div>` : ''}`, { classification: d.classification }));
  });

  policiesRouter.post(`${base}/:id/versions`, needPerm(managePerm), (req, res) => {
    const d = loadDoc(req, res); if (!d) return; const b = body(req), u = req.user!;
    const version = S(b.version, 12), eff = S(b.effective_date, 10), txt = S(b.body, 50000), sum = S(b.summary, 500);
    const f = (req as any).file as Express.Multer.File | undefined; const bad = validateUpload(f);
    const err = (m: string) => back(req, res, `${base}/${d.id}`, m, 'err');
    if (bad) return err(bad);
    if (!version || !isDate(eff) || !sum || (!txt && !f)) return err('Version, effective date, change note and content are required.');
    if (get('SELECT 1 FROM document_versions WHERE document_id = ? AND version = ?', d.id, version)) return err('That version number already exists.');
    const sf = f ? storeFile(f.buffer) : null;
    const r = run('INSERT INTO document_versions (document_id, version, effective_date, summary, body, file_name, file_mime, file_path, file_sha256, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      d.id, version, eff, sum, txt || null, f ? safeName(f.originalname) : null, f ? MIME[path.extname(f.originalname).toLowerCase()] : null, sf?.path, sf?.sha256, 'draft', u.id, iso());
    audit(req, 'document.version_drafted', 'document_version', r.id, { document: d.code, version }); back(req, res, `${base}/${d.id}`, 'Draft saved. Another HR user must approve it.');
  });
  policiesRouter.post(`${base}/versions/:id/publish`, needPerm(managePerm), (req, res) => {
    const v = get('SELECT v.*, d.kind, d.code FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.id = ?', idParam(req));
    if (!v || v.kind !== kind) return notFound(req, res);
    if (v.status !== 'draft') return back(req, res, `${base}/${v.document_id}`, 'Already published.', 'err');
    if (v.created_by === req.user!.id) return forbidden(req, res, 'author cannot approve own document version');
    run("UPDATE document_versions SET status = 'published', approved_by = ?, approved_at = ? WHERE id = ?", req.user!.id, iso(), v.id);
    audit(req, 'document.published', 'document_version', v.id, { document: v.code, version: v.version, effective: v.effective_date });
    back(req, res, `${base}/${v.document_id}`, `Version ${v.version} published (effective ${fmtDate(v.effective_date)}). Employees must now acknowledge it if required.`);
  });
  policiesRouter.post(`${base}/:id/acknowledge`, needPerm(viewPerm), (req, res) => {
    const d = loadDoc(req, res); if (!d) return; const cur = currentVersion(d.id);
    if (!d.requires_ack || !cur || I(body(req).version_id) !== cur.id) return back(req, res, `${base}/${d.id}`, 'That version is not the current version; reload and try again.', 'err');
    run('INSERT OR IGNORE INTO acknowledgements (version_id, employee_id, acked_at) VALUES (?,?,?)', cur.id, req.user!.id, iso());
    audit(req, 'document.acknowledged', 'document_version', cur.id, { document: d.code, version: cur.version }); back(req, res, `${base}/${d.id}`, 'Thank you — acknowledgement recorded.');
  });
  policiesRouter.post(`${base}/:id/retire`, needPerm(managePerm), (req, res) => {
    const d = loadDoc(req, res); if (!d) return; run("UPDATE documents SET status = 'retired' WHERE id = ?", d.id); audit(req, 'document.retired', 'document', d.id, { code: d.code }); back(req, res, base, 'Document retired.');
  });
  policiesRouter.get(`${base}/versions/:id/file`, needPerm(viewPerm), (req, res) => {
    const v = get('SELECT v.*, d.kind, d.classification, d.code FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.id = ?', idParam(req));
    if (!v || v.kind !== kind || !v.file_path) return notFound(req, res);
    if (!canReadClass(req.user!, v.classification)) return forbidden(req, res, 'classification');
    if (v.status !== 'published' && !can(req.user, managePerm)) return notFound(req, res);
    const buf = readFile(v.file_path);
    if (sha256(buf) !== v.file_sha256) { audit(req, 'document.integrity_failure', 'document_version', v.id); return res.status(500).send('Integrity check failed for this file. It has been logged.'); }
    audit(req, 'document.downloaded', 'document_version', v.id, { document: v.code });
    res.set({ 'Content-Type': v.file_mime ?? 'application/octet-stream', 'Content-Disposition': `attachment; filename="${safeName(v.file_name)}"`, 'X-Content-Type-Options': 'nosniff' }).send(buf);
  });
}
mount('/policies', 'HR_POLICY', 'HR policy repository', 'policy.view', 'policy.manage');
mount('/isms/documents', 'ISMS', 'ISMS controlled documents', 'isms.docs.view', 'isms.manage');
void secureDeleteFile; void activeEmployees; void isHR; void raw;
