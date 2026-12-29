/* The printed Background Verification Report, laid out as the company's "Un-maze BGV Report" template: logo, candidate details, verification summary,
   detailed results per check, reference feedback, final recommendation and "Verified By" (left to be signed by hand: no signature image is stamped),
   with the confidentiality footer on every page. It carries verification results, so only HR can open it. No ID numbers, address or phone numbers are printed. */
import { html, fmtDate } from './views.ts';
import type { Raw } from './views.ts';
import type { BgvData, BgvReview } from './routes/bgv.ts';

const box = (on: boolean): string => (on ? '☒' : '☐');
const verified = (s: string): Raw | string => (s === 'na' ? 'Not applicable' : html`<span class="opt">${box(s === 'verified')} Verified</span> <span class="opt">${box(s === 'not_verified')} Not Verified</span>`);
const yesNo = (s: string): Raw => html`<span class="opt">${box(s === 'verified')} Yes</span> <span class="opt">${box(s === 'not_verified')} No</span>`;
const join = (xs: string[]): string => [...new Set(xs.map((x) => x.trim()).filter(Boolean))].join('; ');
const details = (rows: Array<[string, unknown]>): Raw => html`<table class="grid two"><thead><tr><th>Criteria</th><th>Details</th></tr></thead><tbody>${rows.map(([k, v]) => html`<tr><td>${k}</td><td>${v}</td></tr>`)}</tbody></table>`;

export interface ReportInput { name: string; position: string; verificationDate: string | null; data: BgvData; review: BgvReview; checks: Record<string, string>; recommendation: string | null; verifiedBy: string; complete: boolean; back: string }

export function bgvReportPage(x: ReportInput): string {
  const d = x.data, rv = x.review, ck = x.checks;
  const jobs = d.fresher ? [] : d.employment.map((e, i) => ({ e, r: rv.employment.items[i] })).filter(({ e }) => e.employer || e.duration || e.designation);
  const edus = d.education.map((e, i) => ({ e, r: rv.education.items[i] })).filter(({ e }) => e.degree || e.institution || e.year);
  const refs = d.references.map((r, i) => ({ r, f: rv.reference.items[i]?.feedback ?? '' })).filter(({ r }) => r.name);
  const summary: Array<[string, string, string]> = [
    ['Identity Verification', 'identity', rv.identity.remarks || rv.identity.via || d.id_type],
    ['Address Verification', 'address', rv.address.remarks || rv.address.via || d.addr_proof_type],
    ['Employment Verification', 'employment', d.fresher ? 'No previous employment' : rv.employment.remarks || join(jobs.map((j) => j.r.remarks))],
    ['Education Verification', 'education', rv.education.remarks || join(edus.map((j) => j.r.remarks))],
    ['Reference Check', 'reference', rv.reference.remarks]];
  return '<!DOCTYPE html>' + html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>BGV report - ${x.name}</title><link rel="stylesheet" href="/static/report.css"><script src="/static/app.js" defer></script></head><body>
<div class="toolbar"><a href="${x.back}">← Back to the BGV form</a><button type="button" data-print>Print / Save as PDF</button></div>
<table class="page"><thead><tr><td><img class="logo" src="/static/unmaze-logo.png" alt="Un-maze"></td></tr></thead>
<tfoot><tr><td><div class="foot"><span>Confidential | For Internal Use Only</span><span>Urban Habitats Private Limited</span></div></td></tr></tfoot>
<tbody><tr><td>
<h1>Background Verification Report</h1>
${x.complete ? '' : html`<p class="draft">Draft: verification not yet completed</p>`}
<h2>Candidate Details:</h2>
<table class="grid two"><tbody><tr><td>Full Name</td><td>${x.name}</td></tr><tr><td>Position Applied For</td><td>${x.position}</td></tr><tr><td>Date of Verification</td><td>${x.verificationDate ? fmtDate(x.verificationDate) : ''}</td></tr></tbody></table>
<h2>Verification Summary</h2>
<table class="grid three"><thead><tr><th>Check Type</th><th>Status</th><th>Remarks</th></tr></thead><tbody>${summary.map(([label, k, remarks]) => html`<tr><td>${label}</td><td>${verified(ck[k])}</td><td>${remarks}</td></tr>`)}</tbody></table>
<h2>Detailed Verification Results</h2>
<section><h3>Identity Verification</h3>${details([['Verified using', rv.identity.via || d.id_type], ['Status', yesNo(ck.identity)]])}</section>
<section><h3>Address Verification</h3>${details([['Verified via', rv.address.via || d.addr_proof_type], ['Status', yesNo(ck.address)]])}</section>
<section><h3>Employment History</h3>${jobs.length ? jobs.map(({ e, r }) => details([['Employer', e.employer], ['Duration', e.duration], ['Designation', e.designation], ['Verified', yesNo(r.status)], ['Remarks', r.remarks]])) : html`<p>${d.fresher ? 'No previous employment.' : 'None entered.'}</p>`}</section>
<section><h3>Education Verification</h3>${edus.length ? edus.map(({ e, r }) => details([['Degree', e.degree], ['Institution', e.institution], ['Year', e.year], ['Verified', yesNo(r.status)], ['Remarks', r.remarks]])) : html`<p>None entered.</p>`}</section>
<section><h3>Reference Feedback</h3><table class="grid two"><thead><tr><th>Reference</th><th>Feedback Summary</th></tr></thead><tbody>${refs.map(({ r, f }, i) => html`<tr><th>Reference ${i + 1}</th><td>${r.name}${r.relationship ? ` – ${r.relationship}` : ''}${f ? html`<br>${f}` : ''}</td></tr>`)}</tbody></table></section>
<section><h3>Final Recommendation</h3>
<p class="rec"><span class="opt">${box(x.recommendation === 'cleared')} Cleared for Onboarding</span> <span class="opt">${box(x.recommendation === 'not_recommended')} Not Recommended</span> <span class="opt">${box(x.recommendation === 'pending')} Pending / Conditional Approval</span></p>
<div class="sign"></div><p><b>Verified By:</b> ${x.verifiedBy}</p></section>
</td></tr></tbody></table></body></html>`.s;
}
