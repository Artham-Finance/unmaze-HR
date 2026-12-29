/* Background verification (BGV). Structure follows the company's "Background Verification Report": candidate details, verification summary
   (identity, address, employment, education, reference check), detailed results per check, reference feedback, final recommendation, verified by.
   The EMPLOYEE enters what is to be verified (self-service: draft, then submit with a consent/declaration); HR verifies each item, can send it back
   for correction, completes it, and can always edit. Classified Confidential: the employee themself and HR only (managers see nothing).
   Personal values are encrypted at rest (AES-256-GCM, bound to the employee id); ID numbers are NEVER stored, only their last four characters;
   attachments use the existing encrypted file store. The audit log records WHAT changed (field names, statuses, old to new), never personal values. */
import { Router } from 'express';
import path from 'node:path';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { encrypt, decrypt, storeFile, readFile, secureDeleteFile } from '../crypto.ts';
import { isHR } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, oneOf, body, idParam } from '../http.ts';
import { html, raw, table, form, textarea, button, badge, fmtDate, fmtTs, nl2br } from '../views.ts';
import { fullName, doneDateError, maybeCompleteCase } from '../lib.ts';
import { safeName, validateUpload } from '../uploads.ts';
import { today, iso, isDate } from '../clock.ts';
import type { Raw } from '../views.ts';
import { bgvReportPage } from '../bgvreport.ts';

export const bgvRouter = Router();
const CLS = 'Confidential';
export const CONSENT_VERSION = 'v1';
export const CONSENT_TEXT = 'I consent to Urban Habitat Private Limited verifying the information I have provided here (identity, address, education, previous employment and references) with the issuing institutions, previous employers and the referees I have named, and I understand the outcome is used to decide on my onboarding. I declare that the information is true, complete and correct to the best of my knowledge and that I will tell HR if anything changes. I understand that false information may lead to action under company policy. I understand that this form is classified Confidential, is visible only to me and HR, and is kept only as long as the retention policy allows.';
const ID_TYPES = ['Aadhaar', 'PAN', 'Passport', 'Driving licence', 'Voter ID', 'Other'] as const;
const ADDRESS_PROOFS = ['Aadhaar', 'Passport', 'Driving licence', 'Voter ID', 'Utility bill', 'Rental agreement', 'Other'] as const;
const DOC_TYPES = ['Identity proof', 'Address proof', 'Employment proof (experience / relieving letter)', 'Education certificate', 'Reference letter', 'Other'] as const;
const STATUSES = ['pending', 'verified', 'not_verified'] as const; type St = (typeof STATUSES)[number];
const ST_LABEL: Record<string, string> = { pending: 'Pending', verified: 'Verified', not_verified: 'Not verified', na: 'Not applicable' };
const REC = ['cleared', 'not_recommended', 'pending'] as const;
const REC_LABEL: Record<string, string> = { cleared: 'Cleared for Onboarding', not_recommended: 'Not Recommended', pending: 'Pending / Conditional Approval' };
const STATUS_LABEL: Record<string, string> = { none: 'Not started', draft: 'Draft (employee)', submitted: 'Submitted: awaiting HR review', correction: 'Correction requested', complete: 'Complete' };
const N_EMP = 5, N_EDU = 5, N_REF = 2, MAX_FILES = 10;
const MIME: Record<string, string> = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.txt': 'text/plain', '.md': 'text/plain' };

export interface BgvData {
  id_type: string; id_last4: string; address: string; addr_proof_type: string; addr_proof_last4: string; fresher: boolean;
  employment: Array<{ employer: string; duration: string; designation: string }>; education: Array<{ degree: string; institution: string; year: string }>;
  references: Array<{ name: string; phone: string; relationship: string }>;
}
interface Item { status: St; remarks: string }
export interface BgvReview {
  identity: { via: string; status: St; remarks: string }; address: { via: string; status: St; remarks: string };
  employment: { remarks: string; items: Item[] }; education: { remarks: string; items: Item[] }; reference: { status: St; remarks: string; items: Array<{ feedback: string }> };
}
const emptyData = (): BgvData => ({ id_type: '', id_last4: '', address: '', addr_proof_type: '', addr_proof_last4: '', fresher: false, employment: [], education: [], references: [] });
const blankItems = (n: number): Item[] => Array.from({ length: n }, () => ({ status: 'pending' as St, remarks: '' }));
const emptyReview = (): BgvReview => ({ identity: { via: '', status: 'pending', remarks: '' }, address: { via: '', status: 'pending', remarks: '' }, employment: { remarks: '', items: blankItems(N_EMP) },
  education: { remarks: '', items: blankItems(N_EDU) }, reference: { status: 'pending', remarks: '', items: Array.from({ length: N_REF }, () => ({ feedback: '' })) } });

/* ---------- storage (encrypted) ---------- */
const aad = (empId: number, part: string) => `bgv:${empId}:${part}`;
const readData = (r: any): BgvData => { try { return { ...emptyData(), ...JSON.parse(decrypt(r.data_enc, aad(r.employee_id, 'data')) || '{}') }; } catch { return emptyData(); } };
const readReview = (r: any): BgvReview => { try { const d = JSON.parse(decrypt(r.review_enc, aad(r.employee_id, 'review')) || '{}'); const e = emptyReview(); return { identity: { ...e.identity, ...d.identity }, address: { ...e.address, ...d.address },
  employment: { remarks: d.employment?.remarks ?? '', items: padItems(d.employment?.items, N_EMP) }, education: { remarks: d.education?.remarks ?? '', items: padItems(d.education?.items, N_EDU) },
  reference: { status: d.reference?.status ?? 'pending', remarks: d.reference?.remarks ?? '', items: Array.from({ length: N_REF }, (_, i) => ({ feedback: d.reference?.items?.[i]?.feedback ?? '' })) } }; } catch { return emptyReview(); } };
const padItems = (xs: any, n: number): Item[] => Array.from({ length: n }, (_, i) => ({ status: (STATUSES as readonly string[]).includes(xs?.[i]?.status) ? xs[i].status : 'pending', remarks: String(xs?.[i]?.remarks ?? '') }));
const maskId = (last4: string) => (last4 ? `•••• •••• ${last4}` : '—');

/* ---------- derived check statuses (stored in plain for the HR queue; they carry no personal values) ---------- */
const agg = (present: boolean[], items: Item[]): string => { const s = items.filter((_, i) => present[i]).map((x) => x.status); if (!s.length) return 'na'; return s.includes('not_verified') ? 'not_verified' : s.every((x) => x === 'verified') ? 'verified' : 'pending'; };
export function checksOf(d: BgvData, rv: BgvReview) {
  return { identity: d.id_type ? rv.identity.status : 'pending', address: d.address ? rv.address.status : 'pending',
    employment: d.fresher ? 'na' : agg(d.employment.map((e) => !!(e.employer || e.duration || e.designation)), rv.employment.items),
    education: agg(d.education.map((e) => !!(e.degree || e.institution || e.year)), rv.education.items), reference: rv.reference.status };
}
const freeText = (v: BgvReview) => JSON.stringify([v.identity.via, v.identity.remarks, v.address.via, v.address.remarks, v.employment.remarks, v.employment.items.map((x) => x.remarks), v.education.remarks, v.education.items.map((x) => x.remarks), v.reference.remarks, v.reference.items.map((x) => x.feedback)]);
const CHECK_NAMES = ['identity', 'address', 'employment', 'education', 'reference'] as const;

/* ---------- parsing + validation ---------- */
const digitsOk = (s: string) => /^[A-Za-z0-9]{4}$/.test(s);
function parseData(b: any): { d: BgvData; errors: string[] } {
  const errors: string[] = [];
  const last4 = (v: unknown, label: string) => { const s = S(v, 40).replace(/[\s-]/g, ''); if (s && !digitsOk(s)) { errors.push(`${label}: enter only the last 4 characters. The full number is never stored.`); return s.slice(-4); } return s; };
  const d: BgvData = { id_type: oneOf(S(b.id_type, 30), ID_TYPES) ?? '', id_last4: last4(b.id_last4, 'ID number'), address: S(b.address, 400), addr_proof_type: oneOf(S(b.addr_proof_type, 30), ADDRESS_PROOFS) ?? '',
    addr_proof_last4: last4(b.addr_proof_last4, 'Address proof number'), fresher: b.fresher === '1', employment: [], education: [], references: [] };
  for (let i = 1; i <= N_EMP; i++) d.employment.push({ employer: S(b[`emp_employer_${i}`], 120), duration: S(b[`emp_duration_${i}`], 60), designation: S(b[`emp_designation_${i}`], 100) });
  for (let i = 1; i <= N_EDU; i++) d.education.push({ degree: S(b[`edu_degree_${i}`], 120), institution: S(b[`edu_institution_${i}`], 200), year: S(b[`edu_year_${i}`], 4) });
  for (let i = 1; i <= N_REF; i++) d.references.push({ name: S(b[`ref_name_${i}`], 100), phone: S(b[`ref_phone_${i}`], 30), relationship: S(b[`ref_rel_${i}`], 80) });
  return { d, errors };
}
/** What is missing for a submission. A row that is started must be complete. */
export function submitErrors(d: BgvData, consent: boolean): string[] {
  const e: string[] = [];
  if (!d.id_type) e.push('choose the identity document'); if (!digitsOk(d.id_last4)) e.push('enter the last 4 characters of the identity document number');
  if (!d.address) e.push('enter your address'); if (!d.addr_proof_type) e.push('choose the address proof document');
  if (d.addr_proof_last4 && !digitsOk(d.addr_proof_last4)) e.push('address proof number: last 4 characters only');
  d.employment.forEach((x, i) => { const n = [x.employer, x.duration, x.designation].filter(Boolean).length; if (n && n < 3) e.push(`employment ${i + 1}: employer, duration and designation are all needed`); });
  if (!d.fresher && !d.employment.some((x) => x.employer)) e.push('add your employment history, or tick "No previous employment"');
  d.education.forEach((x, i) => { const n = [x.degree, x.institution, x.year].filter(Boolean).length; if (n && n < 3) e.push(`education ${i + 1}: degree, institution and year are all needed`); if (x.year && !/^(19|20)\d{2}$/.test(x.year)) e.push(`education ${i + 1}: year must be four digits`); });
  if (!d.education.some((x) => x.degree)) e.push('add at least one education entry');
  d.references.forEach((x, i) => { const n = [x.name, x.phone].filter(Boolean).length; if (n === 1) e.push(`reference ${i + 1}: name and phone are both needed`); if (x.phone && !/^[0-9+()\-\s]{7,20}$/.test(x.phone)) e.push(`reference ${i + 1}: phone number looks wrong`); });
  if (!d.references.some((x) => x.name && x.phone)) e.push('add at least one reference');
  if (!consent) e.push('tick the consent and declaration');
  return e;
}
const changedFields = (a: BgvData, b: BgvData) => (Object.keys(b) as Array<keyof BgvData>).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => String(k));

/* ---------- access ---------- */
/** The employee themself or HR; a manager (or anyone else) is refused and the attempt is audited. */
function access(req: any, res: any): { emp: any; hr: boolean; own: boolean } | null {
  const empId = idParam(req); const emp = get<any>('SELECT id, first_name, last_name, designation, department, status FROM employees WHERE id = ?', empId); if (!emp) { notFound(req, res); return null; }
  const hr = isHR(req.user), own = emp.id === req.user.id; if (!hr && !own) { forbidden(req, res, 'background verification of another employee'); return null; }
  return { emp, hr, own };
}
const recordOf = (empId: number) => get<any>('SELECT * FROM bgv_records WHERE employee_id = ?', empId);
const editableByEmployee = (r: any) => !r || r.status === 'draft' || r.status === 'correction';
export function bgvStatusOf(empId: number): { status: string; label: string } { const r = get<any>('SELECT status FROM bgv_records WHERE employee_id = ?', empId); const s = r?.status ?? 'none'; return { status: s, label: STATUS_LABEL[s] }; }
/** The short reference status shown on the joining set-up sheets: from the BGV record, else from the onboarding checklist's BGV task. */
export function bgvRef(empId: number): 'Done' | 'Pending' | 'Not applicable' | 'Not recorded' {
  const s = bgvStatusOf(empId).status; if (s === 'complete') return 'Done'; if (s !== 'none') return 'Pending';
  const t = get<any>("SELECT t.status FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id WHERE c.employee_id = ? AND c.kind = 'onboarding' AND c.status != 'cancelled' AND lower(t.title) LIKE 'bgv%' ORDER BY c.id DESC, t.id LIMIT 1", empId);
  return t ? (t.status === 'done' ? 'Done' : t.status === 'skipped' ? 'Not applicable' : 'Pending') : 'Not recorded';
}
const stBadge = (s: string) => badge(STATUS_LABEL[s] ?? s, s === 'complete' ? 'ok' : s === 'correction' ? 'bad' : s === 'submitted' ? 'warn' : 'muted');
const chkBadge = (s: string) => badge(ST_LABEL[s] ?? s, s === 'verified' ? 'ok' : s === 'not_verified' ? 'bad' : s === 'na' ? 'muted' : 'warn');

/* ---------- small form helpers ---------- */
const dis = (on: boolean) => (on ? raw('disabled') : '');
const fld = (name: string, label: string, v: unknown, o: { off?: boolean; type?: string; attrs?: string; req?: boolean; hint?: string } = {}) =>
  html`<label class="f"><span>${label}${o.req ? raw(' <b class="req">*</b>') : ''}</span><input name="${name}" type="${o.type ?? 'text'}" value="${v ?? ''}" ${o.attrs ? raw(o.attrs) : ''} ${dis(!!o.off)}>${o.hint ? html`<small class="muted">${o.hint}</small>` : ''}</label>`;
const sel = (name: string, label: string, options: ReadonlyArray<readonly [string, string]>, v: string, off = false, blank?: string, req = false) =>
  html`<label class="f"><span>${label}${req ? raw(' <b class="req">*</b>') : ''}</span><select name="${name}" ${dis(off)}>${blank !== undefined ? html`<option value="">${blank}</option>` : ''}${options.map(([k, t]) => html`<option value="${k}" ${k === v ? raw('selected') : ''}>${t}</option>`)}</select></label>`;
const same = (xs: readonly string[]) => xs.map((x) => [x, x] as const);

/* ---------- the employee's form ---------- */
function entriesForm(d: BgvData, off: boolean): Raw {
  const emp = Array.from({ length: N_EMP }, (_, i) => d.employment[i] ?? { employer: '', duration: '', designation: '' });
  const edu = Array.from({ length: N_EDU }, (_, i) => d.education[i] ?? { degree: '', institution: '', year: '' });
  const ref = Array.from({ length: N_REF }, (_, i) => d.references[i] ?? { name: '', phone: '', relationship: '' });
  return html`
  <h3>1. Identity</h3><div class="grid2">${sel('id_type', 'Identity document', same(ID_TYPES), d.id_type, off, '— select —', true)}${fld('id_last4', 'Last 4 characters of its number', d.id_last4, { off, req: true, attrs: 'maxlength="9" autocomplete="off"', hint: 'Only the last 4 are stored. Never type the full number.' })}</div>
  <h3>2. Address</h3>${(() => html`<label class="f"><span>Address <b class="req">*</b></span><textarea name="address" rows="3" maxlength="400" ${dis(off)}>${d.address}</textarea></label>`)()}
  <div class="grid2">${sel('addr_proof_type', 'Address proof document', same(ADDRESS_PROOFS), d.addr_proof_type, off, '— select —', true)}${fld('addr_proof_last4', 'Last 4 characters of its number (if any)', d.addr_proof_last4, { off, attrs: 'maxlength="9" autocomplete="off"' })}</div>
  <h3>3. Employment history</h3><label class="chk"><input type="checkbox" name="fresher" value="1" ${d.fresher ? raw('checked') : ''} ${dis(off)}> No previous employment</label>
  ${emp.map((x, i) => html`<div class="grid3">${fld(`emp_employer_${i + 1}`, `Employer ${i + 1}`, x.employer, { off })}${fld(`emp_duration_${i + 1}`, 'Duration', x.duration, { off, attrs: 'placeholder="e.g. 3 years 2 months"' })}${fld(`emp_designation_${i + 1}`, 'Designation', x.designation, { off })}</div>`)}
  <h3>4. Education</h3>${edu.map((x, i) => html`<div class="grid3">${fld(`edu_degree_${i + 1}`, `Degree ${i + 1}`, x.degree, { off })}${fld(`edu_institution_${i + 1}`, 'Institution / university', x.institution, { off })}${fld(`edu_year_${i + 1}`, 'Year', x.year, { off, attrs: 'maxlength="4" inputmode="numeric"' })}</div>`)}
  <h3>5. References</h3><p class="muted small">Two people who can speak to your work, such as a previous manager. At least one is needed.</p>
  ${ref.map((x, i) => html`<div class="grid3">${fld(`ref_name_${i + 1}`, `Reference ${i + 1}: name`, x.name, { off })}${fld(`ref_phone_${i + 1}`, 'Phone', x.phone, { off, type: 'tel' })}${fld(`ref_rel_${i + 1}`, 'Relationship (optional)', x.relationship, { off })}</div>`)}`;
}

/* ---------- HR's verification card ---------- */
const stSel = (name: string, v: string) => sel(name, 'Status', STATUSES.map((s) => [s, ST_LABEL[s]] as const), v);
function reviewCard(req: any, r: any, d: BgvData, rv: BgvReview, tasks: any[]): Raw {
  const emp = d.employment.map((x, i) => ({ x, i })).filter(({ x }) => x.employer || x.duration || x.designation);
  const edu = d.education.map((x, i) => ({ x, i })).filter(({ x }) => x.degree || x.institution || x.year);
  const refs = d.references.map((x, i) => ({ x, i })).filter(({ x }) => x.name || x.phone);
  const ck = checksOf(d, rv);
  return html`<div class="card"><h2>HR verification</h2>
  <p class="muted small">Only HR sees this section. The employee sees the status of the form, and any correction you ask for, but not these results.</p>
  ${table(['Check', 'Status'], CHECK_NAMES.map((n) => [n[0].toUpperCase() + n.slice(1) + (n === 'reference' ? ' check' : ' verification'), chkBadge((ck as any)[n])]))}
  ${form(req.sess!.csrf, `/bgv/${r.employee_id}/review`, html`
    <div class="grid2">${fld('position', 'Position applied for', r.position ?? '')}${fld('verification_date', 'Date of verification', r.verification_date ?? '', { type: 'date', attrs: `max="${today()}"` })}</div>
    <h3>Identity verification</h3><p class="small">${d.id_type || '—'} · ${maskId(d.id_last4)}</p>
    <div class="grid3">${fld('rv_identity_via', 'Verified using', rv.identity.via)}${stSel('rv_identity_status', rv.identity.status)}${fld('rv_identity_remarks', 'Remarks', rv.identity.remarks)}</div>
    <h3>Address verification</h3><p class="small">${nl2br(d.address || '—')}<br>${d.addr_proof_type || '—'} · ${maskId(d.addr_proof_last4)}</p>
    <div class="grid3">${fld('rv_address_via', 'Verified via', rv.address.via)}${stSel('rv_address_status', rv.address.status)}${fld('rv_address_remarks', 'Remarks', rv.address.remarks)}</div>
    <h3>Employment history</h3>${d.fresher ? html`<p class="muted">No previous employment declared.</p>` : ''}${emp.map(({ x, i }) => html`<p class="small"><b>${x.employer}</b> · ${x.duration} · ${x.designation}</p><div class="grid2">${stSel(`rv_emp_status_${i + 1}`, rv.employment.items[i].status)}${fld(`rv_emp_remarks_${i + 1}`, 'Remarks', rv.employment.items[i].remarks)}</div>`)}
    ${fld('rv_employment_remarks', 'Employment: summary remarks', rv.employment.remarks)}
    <h3>Education verification</h3>${edu.map(({ x, i }) => html`<p class="small"><b>${x.degree}</b> · ${x.institution} · ${x.year}</p><div class="grid2">${stSel(`rv_edu_status_${i + 1}`, rv.education.items[i].status)}${fld(`rv_edu_remarks_${i + 1}`, 'Remarks', rv.education.items[i].remarks)}</div>`)}
    ${fld('rv_education_remarks', 'Education: summary remarks', rv.education.remarks)}
    <h3>Reference feedback</h3>${refs.map(({ x, i }) => html`<p class="small"><b>${x.name}</b> · ${x.phone}${x.relationship ? html` · ${x.relationship}` : ''}</p>${textarea(`rv_ref_feedback_${i + 1}`, 'Feedback summary', rv.reference.items[i].feedback, { rows: 2 })}`)}
    <div class="grid2">${stSel('rv_reference_status', rv.reference.status)}${fld('rv_reference_remarks', 'Reference check: remarks', rv.reference.remarks)}</div>
    <h3>Final recommendation</h3>${sel('recommendation', 'Recommendation', REC.map((k) => [k, REC_LABEL[k]] as const), r.recommendation ?? '', false, '— not decided —')}
    ${button('Save verification', 'primary')}`)}
  <p class="muted small">Verified by: ${r.verified_by ? fullName(get<any>('SELECT first_name, last_name FROM employees WHERE id = ?', r.verified_by) ?? {}) : '—'} ${r.completed_at ? `· completed ${fmtTs(r.completed_at)}` : ''}</p></div>
  <div class="card"><h2>Decisions</h2>
  ${form(req.sess!.csrf, `/bgv/${r.employee_id}/correction`, html`${textarea('note', 'Ask the employee to correct (they will see this message)', '', { rows: 2, required: true })}${button('Request correction')}`, { confirm: 'Send this back to the employee for correction?' })}
  ${r.status === 'complete' ? form(req.sess!.csrf, `/bgv/${r.employee_id}/reopen`, button('Reopen for review'), { confirm: 'Reopen this completed BGV for review?' }) : form(req.sess!.csrf, `/bgv/${r.employee_id}/complete`, button('Complete BGV', 'ok'), { confirm: 'Complete this background verification? Every check must be resolved and a recommendation chosen.' })}
  ${r.status === 'complete' && tasks.length ? html`<h3>Checklist</h3>${tasks.map((t) => taskOffer(req, r, t))}` : ''}</div>`;
}
function taskOffer(req: any, r: any, t: any): Raw {
  const dflt = r.verification_date && r.verification_date <= today() ? r.verification_date : today();
  return html`${form(req.sess!.csrf, `/bgv/${r.employee_id}/mark-task`, html`<input type="hidden" name="task_id" value="${t.id}"><p>The onboarding task <b>${t.title}</b> is still pending. The BGV is complete, so you can mark it done.</p><label class="inl"><span>Date compliance done</span><input type="date" name="done_on" value="${dflt}" max="${today()}" required></label>${button('Mark the task done', 'ok')}`, { confirm: 'Mark the "BGV report" checklist task as done with this date?' })}`;
}
/** Pending "BGV report" compliance tasks on open checklists of this employee. */
const bgvTasks = (empId: number) => all<any>("SELECT t.id, t.title, c.id case_id FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id WHERE c.employee_id = ? AND c.status = 'open' AND t.status = 'pending' AND t.category = 'Compliance' AND lower(t.title) LIKE 'bgv%' ORDER BY t.id", empId);

/* ---------- the printed report ---------- */
/** The report can be printed once the form is filled: submitted, being corrected or complete, or (HR-entered) identity and address are in. */
const filled = (r: any): boolean => { if (!r) return false; if (r.status !== 'draft') return true; const d = readData(r); return !!(d.id_type && d.address); };
const PRINTER = raw('<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 9V3h10v6M7 18H4v-7a2 2 0 012-2h12a2 2 0 012 2v7h-3M7 14h10v7H7z"/></svg>');
const printLink = (empId: number, text: string): Raw => html`<a class="btn" href="/bgv/${empId}/report" title="Print the BGV report" aria-label="Print the BGV report">${PRINTER}${text}</a>`;
bgvRouter.get('/bgv/:id/report', needPerm('profile.self'), (req, res) => {
  const h = hrOnly(req, res); if (!h) return; const { emp, r } = h; const page = `/bgv/${emp.id}`;
  if (!filled(r)) return back(req, res, page, 'The report can be printed once the BGV form is filled in.', 'err');
  const d = readData(r), rv = readReview(r); const by = r.verified_by && r.status === 'complete' ? get<any>('SELECT first_name, last_name FROM employees WHERE id = ?', r.verified_by) : null;
  audit(req, 'bgv.report_opened', 'bgv', r.id, { employee: emp.id, status: r.status });
  res.send(bgvReportPage({ name: fullName(emp), position: r.position ?? '', verificationDate: r.verification_date, data: d, review: rv, checks: checksOf(d, rv), recommendation: r.recommendation, verifiedBy: by ? fullName(by) : '', complete: r.status === 'complete', back: page }));
});

/* ---------- pages ---------- */
bgvRouter.get('/bgv', needPerm('profile.self'), (req, res) => {
  const u = req.user!; if (!isHR(u)) return res.redirect(`/bgv/${u.id}`);
  const rows = all<any>("SELECT e.id, e.first_name, e.last_name, e.designation, b.status, b.checks, b.recommendation, b.submitted_at, b.completed_at FROM employees e LEFT JOIN bgv_records b ON b.employee_id = e.id WHERE e.status != 'left' ORDER BY e.first_name, e.last_name");
  const count = (s: string) => rows.filter((r) => (r.status ?? 'none') === s).length;
  audit(req, 'bgv.queue_viewed', 'bgv', null, { rows: rows.length });
  res.send(render(req, 'Background verification', html`<div class="card"><p>${(['none', 'draft', 'submitted', 'correction', 'complete'] as const).map((s) => html`<span class="badge muted">${STATUS_LABEL[s]}: ${count(s)}</span> `)}</p>
  ${table(['Employee', 'Designation', 'Status', 'Checks', 'Recommendation', 'Submitted', 'Completed', ''], rows.map((r) => { const c = r.checks ? JSON.parse(r.checks) : null; const n = (k: string) => (c ? CHECK_NAMES.filter((x) => c[x] === k).length : 0);
    return [fullName(r), r.designation ?? '—', stBadge(r.status ?? 'none'), c ? `${n('verified')} verified · ${n('pending')} pending · ${n('not_verified')} not verified` : '—', r.recommendation ? REC_LABEL[r.recommendation] : '—', r.submitted_at ? fmtDate(r.submitted_at.slice(0, 10)) : '—', r.completed_at ? fmtDate(r.completed_at.slice(0, 10)) : '—', html`<a href="/bgv/${r.id}">Open</a>${r.status && r.status !== 'draft' ? html` ${printLink(r.id, '')}` : ''}`]; }))}
  <p class="muted small">Identity numbers are never stored in full, and none are shown in this list. Opening a record is recorded in the audit log.</p></div>`, { classification: CLS }));
});

bgvRouter.get('/bgv/:id', needPerm('profile.self'), (req, res) => {
  const a = access(req, res); if (!a) return; const u = req.user!; const r = recordOf(a.emp.id);
  const d = r ? readData(r) : emptyData(); const rv = r ? readReview(r) : emptyReview(); const files = r ? all<any>('SELECT * FROM bgv_files WHERE bgv_id = ? ORDER BY id', r.id) : [];
  const canEmp = a.own && editableByEmployee(r); const off = !(canEmp || a.hr);
  if (a.hr && r && !a.own) audit(req, 'bgv.viewed', 'bgv', r.id, { employee: a.emp.id });
  const status = r?.status ?? 'none'; const tasks = a.hr ? bgvTasks(a.emp.id) : [];
  const upload = (canEmp || a.hr) ? form(req.sess!.csrf, `/bgv/${a.emp.id}/files`, html`<div class="grid3"><label class="f"><span>Document type</span><select name="doc_type">${DOC_TYPES.map((t) => html`<option>${t}</option>`)}</select></label>${fld('description', 'Description (optional)', '', { attrs: 'maxlength="120"' })}<label class="f"><span>File (pdf, png, jpg; max 10 MB)</span><input type="file" name="file" accept=".pdf,.png,.jpg,.jpeg" required></label></div>${button('Attach')}`, { multipart: true }) : '';
  res.send(render(req, `Background verification: ${fullName(a.emp)}`, html`
  <div class="card">${a.hr && filled(r) ? html`<div class="printbar">${printLink(a.emp.id, ' Print report')}</div>` : ''}<p>${stBadge(status)} ${r?.consent_at ? html`<span class="muted small">Consent and declaration (${r.consent_version}) given ${fmtTs(r.consent_at)}</span>` : ''}</p>
  ${status === 'correction' && r.correction_note ? html`<div class="flash err"><b>HR asked for a correction:</b> ${r.correction_note}</div>` : ''}
  ${a.own && !a.hr && status === 'complete' ? html`<p>Your background verification is complete. Thank you.</p>` : ''}
  ${a.own && status === 'submitted' && !a.hr ? html`<p>Your form is with HR for verification. You can no longer edit it; HR will contact you if anything needs correcting.</p>` : ''}
  <p class="muted small">Classified <b>Confidential</b>: visible only to ${a.own ? 'you and HR' : `${a.emp.first_name} and HR`}. Identity numbers are never stored in full, only the last four characters. Every HR view and change is recorded.</p></div>
  <div class="card"><h2>${a.own ? 'Your details' : `Details entered for ${a.emp.first_name}`}</h2>
  ${form(req.sess!.csrf, `/bgv/${a.emp.id}/save`, html`${entriesForm(d, off)}
    ${canEmp ? html`<h3>6. Consent and declaration</h3><p class="small">${CONSENT_TEXT}</p><label class="chk"><input type="checkbox" name="consent" value="1" ${r?.consent_at ? raw('checked') : ''}> I have read and agree to the above <b class="req">*</b></label>
      <p><button type="submit" name="act" value="draft" class="btn">Save draft</button> <button type="submit" name="act" value="submit" class="btn primary">Submit for verification</button></p>` : ''}
    ${a.hr ? html`<p><button type="submit" name="act" value="hr" class="btn ${canEmp ? '' : 'primary'}">Save changes (HR)</button> <span class="muted small">HR can edit the employee's entries at any stage; the status does not change.</span></p>` : ''}`)}</div>
  <div class="card"><h2>Supporting documents</h2>${table(['Type', 'Description', 'File', 'Added', ''], files.map((f) => [f.doc_type, f.description ?? '', html`<a href="/bgv/${a.emp.id}/files/${f.id}">${f.file_name}</a>`, fmtDate(f.uploaded_at.slice(0, 10)),
    (canEmp || a.hr) ? form(req.sess!.csrf, `/bgv/${a.emp.id}/files/${f.id}/delete`, button('Remove'), { cls: 'inline', confirm: 'Remove this document?' }) : '']), { empty: 'No documents attached. Attaching copies of your proofs can speed up verification (optional).' })}${upload}</div>
  ${a.hr && r ? reviewCard(req, r, d, rv, tasks) : a.hr ? html`<div class="card"><p class="muted">No BGV record yet. Saving the entries above (HR edit) creates one.</p></div>` : ''}`, { classification: CLS, wide: true }));
});

/* ---------- employee / HR saves the entries ---------- */
bgvRouter.post('/bgv/:id/save', needPerm('profile.self'), (req, res) => {
  const a = access(req, res); if (!a) return; const u = req.user!; const b = body(req); const page = `/bgv/${a.emp.id}`; const r = recordOf(a.emp.id);
  const act = oneOf(b.act, ['draft', 'submit', 'hr'] as const); if (!act) return back(req, res, page, 'Unknown action.', 'err');
  if (act === 'hr' && !a.hr) return forbidden(req, res, 'bgv hr edit');
  if (act !== 'hr' && !(a.own && editableByEmployee(r))) return back(req, res, page, 'This form is locked; HR can reopen it by asking for a correction.', 'err');
  const { d, errors } = parseData(b); const old = r ? readData(r) : emptyData(); const consent = b.consent === '1';
  const missing = act === 'submit' ? [...errors, ...submitErrors(d, consent)] : errors;
  const submitting = act === 'submit' && !missing.length; const now = iso();
  tx(() => {
    const enc = encrypt(JSON.stringify(d), aad(a.emp.id, 'data'));
    if (!r) run("INSERT INTO bgv_records (employee_id, status, position, data_enc, created_at, updated_at) VALUES (?,?,?,?,?,?)", a.emp.id, 'draft', a.emp.designation ?? null, enc, now, now);
    else run('UPDATE bgv_records SET data_enc = ?, updated_at = ? WHERE id = ?', enc, now, r.id);
    const id = recordOf(a.emp.id).id;
    if (submitting) { run("UPDATE bgv_records SET status = 'submitted', submitted_at = ?, consent_at = ?, consent_version = ?, correction_note = NULL WHERE id = ?", now, now, CONSENT_VERSION, id);
      audit(req, 'bgv.submitted', 'bgv', id, { employee: a.emp.id, consent_version: CONSENT_VERSION, from: r?.status ?? 'none', resubmission: r?.status === 'correction' }); }
    else audit(req, act === 'hr' ? 'bgv.edited_by_hr' : 'bgv.draft_saved', 'bgv', id, { employee: a.emp.id, fields_changed: changedFields(old, d), status: recordOf(a.emp.id).status });
  });
  void u;
  if (act === 'submit' && missing.length) return back(req, res, page, `Saved as a draft, but it cannot be submitted yet: ${missing.slice(0, 4).join('; ')}${missing.length > 4 ? `; and ${missing.length - 4} more` : ''}.`, 'err');
  back(req, res, page, submitting ? 'Submitted for verification. HR will review it.' : errors.length ? `Saved, with a problem: ${errors[0]}` : 'Saved.', errors.length && !submitting ? 'err' : 'ok');
});

/* ---------- HR verification, correction loop, completion ---------- */
function hrOnly(req: any, res: any) { if (!isHR(req.user)) { forbidden(req, res, 'bgv hr action'); return null; } const emp = get<any>('SELECT id, first_name, last_name FROM employees WHERE id = ?', idParam(req)); if (!emp) { notFound(req, res); return null; } const r = recordOf(emp.id); return { emp, r }; }
bgvRouter.post('/bgv/:id/review', needPerm('profile.self'), (req, res) => {
  const h = hrOnly(req, res); if (!h) return; const { emp, r } = h; const page = `/bgv/${emp.id}`; if (!r) return back(req, res, page, 'There is no BGV record yet.', 'err');
  const b = body(req); const d = readData(r); const old = readReview(r); const st = (v: unknown): St => oneOf(S(v, 20), STATUSES) ?? 'pending';
  const rv: BgvReview = { identity: { via: S(b.rv_identity_via, 80), status: st(b.rv_identity_status), remarks: S(b.rv_identity_remarks, 300) }, address: { via: S(b.rv_address_via, 80), status: st(b.rv_address_status), remarks: S(b.rv_address_remarks, 300) },
    employment: { remarks: S(b.rv_employment_remarks, 300), items: Array.from({ length: N_EMP }, (_, i) => ({ status: st(b[`rv_emp_status_${i + 1}`]), remarks: S(b[`rv_emp_remarks_${i + 1}`], 300) })) },
    education: { remarks: S(b.rv_education_remarks, 300), items: Array.from({ length: N_EDU }, (_, i) => ({ status: st(b[`rv_edu_status_${i + 1}`]), remarks: S(b[`rv_edu_remarks_${i + 1}`], 300) })) },
    reference: { status: st(b.rv_reference_status), remarks: S(b.rv_reference_remarks, 300), items: Array.from({ length: N_REF }, (_, i) => ({ feedback: S(b[`rv_ref_feedback_${i + 1}`], 600) })) } };
  const vd = S(b.verification_date, 10); if (vd && (!isDate(vd) || vd > today())) return back(req, res, page, 'The verification date must be a valid date, not in the future.', 'err');
  const rec = oneOf(S(b.recommendation, 20), REC); const position = S(b.position, 100) || null;
  const before = checksOf(d, old), after = checksOf(d, rv); const statusChanges: Record<string, { old: unknown; new: unknown }> = {};
  for (const k of CHECK_NAMES) if ((before as any)[k] !== (after as any)[k]) statusChanges[k] = { old: (before as any)[k], new: (after as any)[k] };
  if ((r.recommendation ?? null) !== rec) statusChanges.recommendation = { old: r.recommendation ?? null, new: rec };
  if ((r.verification_date ?? null) !== (vd || null)) statusChanges.verification_date = { old: r.verification_date ?? null, new: vd || null };
  if ((r.position ?? null) !== position) statusChanges.position = { old: r.position ?? null, new: position };
  const textChanged = freeText(old) !== freeText(rv); // remarks, 'verified using' and reference feedback are never written to the audit log, only whether they were edited
  tx(() => { run('UPDATE bgv_records SET review_enc = ?, checks = ?, recommendation = ?, verification_date = ?, position = ?, updated_at = ? WHERE id = ?', encrypt(JSON.stringify(rv), aad(emp.id, 'review')), JSON.stringify(after), rec, vd || null, position, iso(), r.id);
    audit(req, 'bgv.review_saved', 'bgv', r.id, { employee: emp.id, changes: statusChanges, remarks_or_feedback_edited: textChanged }); });
  back(req, res, page, 'Verification saved.');
});
bgvRouter.post('/bgv/:id/correction', needPerm('profile.self'), (req, res) => {
  const h = hrOnly(req, res); if (!h?.r) { if (h) back(req, res, `/bgv/${h.emp.id}`, 'There is no BGV record yet.', 'err'); return; } const { emp, r } = h; const note = S(body(req).note, 500);
  if (!note) return back(req, res, `/bgv/${emp.id}`, 'Say what needs correcting.', 'err');
  run("UPDATE bgv_records SET status = 'correction', correction_note = ?, correction_count = correction_count + 1, completed_at = NULL, updated_at = ? WHERE id = ?", note, iso(), r.id);
  audit(req, 'bgv.correction_requested', 'bgv', r.id, { employee: emp.id, from: r.status, to: 'correction', round: r.correction_count + 1 }); back(req, res, `/bgv/${emp.id}`, 'Sent back to the employee for correction.');
});
bgvRouter.post('/bgv/:id/complete', needPerm('profile.self'), (req, res) => {
  const h = hrOnly(req, res); if (!h?.r) { if (h) back(req, res, `/bgv/${h.emp.id}`, 'There is no BGV record yet.', 'err'); return; } const { emp, r } = h; const page = `/bgv/${emp.id}`;
  const ck = r.checks ? JSON.parse(r.checks) : {}; const open = CHECK_NAMES.filter((k) => !ck[k] || ck[k] === 'pending');
  if (open.length) return back(req, res, page, `Resolve these checks first (verified or not verified): ${open.join(', ')}.`, 'err');
  if (!r.recommendation) return back(req, res, page, 'Choose the final recommendation first.', 'err');
  if (!r.verification_date) return back(req, res, page, 'Enter the date of verification first.', 'err');
  run("UPDATE bgv_records SET status = 'complete', completed_at = ?, verified_by = ?, updated_at = ? WHERE id = ?", iso(), req.user!.id, iso(), r.id);
  audit(req, 'bgv.completed', 'bgv', r.id, { employee: emp.id, from: r.status, to: 'complete', recommendation: r.recommendation, verification_date: r.verification_date }); back(req, res, page, 'Background verification completed.');
});
bgvRouter.post('/bgv/:id/reopen', needPerm('profile.self'), (req, res) => {
  const h = hrOnly(req, res); if (!h?.r) { if (h) back(req, res, `/bgv/${h.emp.id}`, 'There is no BGV record yet.', 'err'); return; } const { emp, r } = h;
  if (r.status !== 'complete') return back(req, res, `/bgv/${emp.id}`, 'Only a completed BGV can be reopened.', 'err');
  run("UPDATE bgv_records SET status = 'submitted', completed_at = NULL, updated_at = ? WHERE id = ?", iso(), r.id); audit(req, 'bgv.reopened', 'bgv', r.id, { employee: emp.id, from: 'complete', to: 'submitted' }); back(req, res, `/bgv/${emp.id}`, 'Reopened for review.');
});
/** HR confirms: the BGV is complete, so the onboarding checklist task "BGV report" is marked done with the date HR enters. Never automatic. */
bgvRouter.post('/bgv/:id/mark-task', needPerm('profile.self'), (req, res) => {
  const h = hrOnly(req, res); if (!h?.r) { if (h) back(req, res, `/bgv/${h.emp.id}`, 'There is no BGV record yet.', 'err'); return; } const { emp, r } = h; const b = body(req);
  if (r.status !== 'complete') return back(req, res, `/bgv/${emp.id}`, 'Complete the BGV first.', 'err');
  const t = get<any>("SELECT t.*, c.id cid, c.anchor_date, c.created_at ccreated, c.status cstatus FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id WHERE t.id = ? AND c.employee_id = ?", I(b.task_id), emp.id);
  if (!t || t.category !== 'Compliance' || !/^bgv/i.test(t.title) || t.status !== 'pending' || t.cstatus !== 'open') return back(req, res, `/bgv/${emp.id}`, 'That checklist task is not open.', 'err');
  const on = S(b.done_on, 10); const e = doneDateError({ anchor_date: t.anchor_date, created_at: t.ccreated }, on); if (e) return back(req, res, `/bgv/${emp.id}`, e, 'err');
  tx(() => { run("UPDATE checklist_tasks SET status = 'done', completed_by = ?, completed_at = ?, done_on = ? WHERE id = ?", req.user!.id, iso(), on, t.id); maybeCompleteCase(t.cid);
    audit(req, 'checklist.task_done', 'checklist_task', t.id, { case: t.cid, title: t.title, done_on: on, source: 'bgv_complete' }); });
  back(req, res, `/onboarding/cases/${t.cid}`, 'Checklist task marked done.');
});

/* ---------- supporting documents (existing encrypted store, type and size limits) ---------- */
bgvRouter.post('/bgv/:id/files', needPerm('profile.self'), (req, res) => {
  const a = access(req, res); if (!a) return; const page = `/bgv/${a.emp.id}`; let r = recordOf(a.emp.id);
  if (!a.hr && !(a.own && editableByEmployee(r))) return back(req, res, page, 'This form is locked; documents cannot be added now.', 'err');
  const f = (req as any).file as Express.Multer.File | undefined; const bad = f ? (['.pdf', '.png', '.jpg', '.jpeg'].includes(path.extname(f.originalname).toLowerCase()) ? validateUpload(f) : 'Only pdf, png or jpg files can be attached here.') : 'Choose a file.'; if (bad || !f) return back(req, res, page, bad ?? 'Choose a file.', 'err');
  const type = oneOf(S(body(req).doc_type, 80), DOC_TYPES); if (!type) return back(req, res, page, 'Choose the document type.', 'err');
  if (!r) { run("INSERT INTO bgv_records (employee_id, status, position, created_at, updated_at) VALUES (?,?,?,?,?)", a.emp.id, 'draft', a.emp.designation ?? null, iso(), iso()); r = recordOf(a.emp.id); }
  if (get<{ n: number }>('SELECT COUNT(*) n FROM bgv_files WHERE bgv_id = ?', r.id)!.n >= MAX_FILES) return back(req, res, page, `At most ${MAX_FILES} documents.`, 'err');
  const sf = storeFile(f.buffer); run('INSERT INTO bgv_files (bgv_id, doc_type, description, file_name, file_path, file_sha256, uploaded_by, uploaded_at) VALUES (?,?,?,?,?,?,?,?)', r.id, type, S(body(req).description, 120) || null, safeName(f.originalname), sf.path, sf.sha256, req.user!.id, iso());
  audit(req, 'bgv.file_added', 'bgv', r.id, { employee: a.emp.id, doc_type: type, bytes: f.size }); back(req, res, page, 'Document attached.');
});
bgvRouter.get('/bgv/:id/files/:fid', needPerm('profile.self'), (req, res) => {
  const a = access(req, res); if (!a) return; const r = recordOf(a.emp.id); const f = r && get<any>('SELECT * FROM bgv_files WHERE id = ? AND bgv_id = ?', I(req.params.fid), r.id); if (!f) return notFound(req, res);
  audit(req, 'bgv.file_viewed', 'bgv', r.id, { employee: a.emp.id, doc_type: f.doc_type, by_hr: a.hr && !a.own });
  res.set({ 'Content-Type': MIME[path.extname(f.file_name).toLowerCase()] ?? 'application/octet-stream', 'Content-Disposition': `attachment; filename="${safeName(f.file_name)}"`, 'X-Content-Type-Options': 'nosniff' }).send(readFile(f.file_path));
});
bgvRouter.post('/bgv/:id/files/:fid/delete', needPerm('profile.self'), (req, res) => {
  const a = access(req, res); if (!a) return; const r = recordOf(a.emp.id); const page = `/bgv/${a.emp.id}`; if (!r) return notFound(req, res);
  if (!a.hr && !(a.own && editableByEmployee(r))) return back(req, res, page, 'This form is locked; documents cannot be removed now.', 'err');
  const f = get<any>('SELECT * FROM bgv_files WHERE id = ? AND bgv_id = ?', I(req.params.fid), r.id); if (!f) return notFound(req, res);
  secureDeleteFile(f.file_path); run('DELETE FROM bgv_files WHERE id = ?', f.id); audit(req, 'bgv.file_removed', 'bgv', r.id, { employee: a.emp.id, doc_type: f.doc_type }); back(req, res, page, 'Document removed.');
});

/* ---------- used by other modules ---------- */
/** Everything held for the employee, decrypted, for the personal-data export (identifiers are only ever the last four characters). */
export function bgvExport(empId: number) {
  const r = recordOf(empId); if (!r) return null;
  return { status: r.status, position: r.position, consent_at: r.consent_at, consent_version: r.consent_version, submitted_at: r.submitted_at, completed_at: r.completed_at, recommendation: r.recommendation, verification_date: r.verification_date,
    entries: readData(r), verification: readReview(r), checks: r.checks ? JSON.parse(r.checks) : null, documents: all('SELECT doc_type, description, file_name, uploaded_at FROM bgv_files WHERE bgv_id = ?', r.id) };
}
