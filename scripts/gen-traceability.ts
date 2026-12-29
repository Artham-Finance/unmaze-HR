// Generates docs/ISO27001-traceability.md from the clause table below and src/isms/annexA.ts (also used by the app's SoA page).
// Run: npm run docs:trace
import fs from 'node:fs';
import path from 'node:path';
import { ANNEX_A, type Kind } from '../src/isms/annexA.ts';

type CKind = 'S' | 'M' | 'O';
interface Clause { id: string; title: string; req: string; how: string; where: string; kind: CKind }
const L: Record<CKind, string> = { S: 'Software', M: 'Software + organisation', O: 'Organisational' };

const CLAUSES: Clause[] = [
  { id: '4.1', title: 'Understanding the organisation and its context', req: 'Determine external and internal issues relevant to the ISMS purpose and its intended outcomes.', how: 'Context register holds internal and external issues, each with owner and review date; reviewed as an input to the management review.', where: 'ISMS ▸ Context & objectives ▸ Internal / External issues', kind: 'M' },
  { id: '4.2', title: 'Understanding the needs and expectations of interested parties', req: 'Determine interested parties, their relevant requirements, and which will be addressed through the ISMS.', how: 'Register of interested parties with their requirements, including legal and regulatory ones (management, customers, suppliers, regulatory bodies, employees), with owners and review dates; retention rules and the data-subject export support privacy obligations. Identifying the parties and the legal analysis are done by people.', where: 'ISMS ▸ Context & objectives ▸ Interested parties; Legal & contractual requirements', kind: 'M' },
  { id: '4.3', title: 'Determining the scope of the ISMS', req: 'Determine boundaries and applicability; document the scope.', how: 'Scope statement held as a managed record and in the controlled "ISMS Manual and Scope" document (versioned, approved, reviewed). The scope text itself is the certified scope and is entered by the organisation.', where: 'ISMS ▸ Context & objectives ▸ ISMS scope; ISMS documents ▸ ISMS-DOC-001', kind: 'M' },
  { id: '4.4', title: 'Information security management system', req: 'Establish, implement, maintain and continually improve an ISMS including the processes needed and their interactions.', how: 'The app is itself the ISMS tooling: processes for document control, risk, incident / nonconformity, audit, review and improvement are implemented as linked registers; the ISMS dashboard shows process performance.', where: 'ISMS dashboard and all ISMS menu items', kind: 'M' },
  { id: '5.1', title: 'Leadership and commitment', req: 'Top management demonstrates leadership: policy and objectives, integration, resources, communication, direction, continual improvement.', how: 'Top management is a named role in the ISMS roles register; approves the policy (document approval trail), sets objectives, attends management reviews (attendees recorded, decisions on resources recorded). Commitment itself is behavioural.', where: 'Context & objectives ▸ Roles, Objectives; Management review', kind: 'M' },
  { id: '5.2', title: 'Policy', req: 'Establish an information security policy, communicate it, make it available.', how: 'Information Security Policy is a controlled document (version, effective date, approver ≠ author, review date). Publication triggers an acknowledgement task for every employee; acknowledgement rate is tracked per person. Joiners are required to acknowledge via the onboarding checklist.', where: 'ISMS documents ▸ ISMS-POL-001; dashboard "Policy acknowledgement"', kind: 'M' },
  { id: '5.3', title: 'Organisational roles, responsibilities and authorities', req: 'Assign and communicate ISMS responsibilities and authorities.', how: 'Roles register records ISMS responsibilities; application roles (Employee / Manager / HR) enforce authorities technically (RBAC) and are visible in the directory. Segregation-of-duties rules are enforced in code.', where: 'Context & objectives ▸ Roles; src/rbac.ts', kind: 'M' },
  { id: '6.1.1', title: 'Actions to address risks and opportunities — general', req: 'Plan actions for risks and opportunities, integrate into ISMS processes, evaluate effectiveness.', how: 'Risk register and corrective-action register; treatment plans feed corrective actions; effectiveness evaluated via action verification and management review.', where: 'Risk register; Context & objectives ▸ Improvement register; Corrective actions', kind: 'M' },
  { id: '6.1.2', title: 'Information security risk assessment', req: 'Define and apply a risk assessment process with criteria, consistent results, identification, analysis (likelihood × impact) and evaluation; keep documented information.', how: 'Risk register with asset, threat, vulnerability, 1–5 likelihood and impact, calculated score and level (High ≥ 15, Medium 8–14, Low < 8), owner, and next-review date; heat-map. The methodology is a controlled document. Risk criteria and acceptance levels are set by management.', where: 'ISMS ▸ Risk register; ISMS-PRO-003', kind: 'M' },
  { id: '6.1.3', title: 'Information security risk treatment', req: 'Select treatment options and controls, compare with Annex A, produce a Statement of Applicability, a treatment plan and obtain risk-owner approval of residual risk.', how: 'Treatment option, plan, mapped Annex A controls and residual score per risk; "accepted" status records who accepted the residual risk. Statement of Applicability page lists all 93 controls with applicability, justification, status and implementation reference (this document is generated from the same data).', where: 'Risk register ▸ risk detail; Statement of Applicability', kind: 'M' },
  { id: '6.2', title: 'Information security objectives and planning to achieve them', req: 'Set measurable objectives consistent with policy; plan what, resources, who, when, how evaluated.', how: 'Objectives records with owner, measure and target; the dashboard computes the measures automatically (acknowledgement %, training coverage %, leavers with access, overdue actions).', where: 'Context & objectives ▸ Security objectives; ISMS dashboard', kind: 'M' },
  { id: '6.3', title: 'Planning of changes (2024 amendment)', req: 'Changes to the ISMS are carried out in a planned manner.', how: 'Organisational: planning of changes follows ISMS Manual §6.3 and is decided at management review (there is no change register in the app); changes to documents are versioned and approved; changes to roles, retention rules and entitlements are audited.', where: 'Management reviews; document version history; audit log', kind: 'M' },
  { id: '7.1', title: 'Resources', req: 'Determine and provide resources for the ISMS.', how: 'Resource decisions are recorded as outputs of the management review. Provision of resources is organisational.', where: 'Management review ▸ outputs', kind: 'O' },
  { id: '7.2', title: 'Competence', req: 'Determine necessary competence, ensure it through education, training or experience, and retain evidence.', how: 'Skill matrix (self-rating and manager-assessed proficiency per skill), role requirements and gap analysis by team and role; training records with attendance, completion, score and certificates; appraisal history.', where: 'Skills ▸ Matrix, Gap analysis; Training; Appraisals', kind: 'S' },
  { id: '7.3', title: 'Awareness', req: 'Persons are aware of the policy, their contribution and the implications of not conforming.', how: 'Policy acknowledgement per person and version; mandatory Security Awareness training sessions with completion tracking and a 12-month coverage KPI; onboarding tasks require joiners to acknowledge within 2 days and complete awareness training within 14 days; reminders appear on the person\'s dashboard.', where: 'ISMS documents; Training; Dashboard alerts; Onboarding template', kind: 'S' },
  { id: '7.4', title: 'Communication', req: 'Determine internal and external communications (what, when, with whom, how).', how: 'Communication plan register. In-app alerts on the dashboard communicate pending acknowledgements, tasks and approvals. Actual messages (e.g. quarterly updates) are sent by people.', where: 'Context & objectives ▸ Communication plan; Dashboard', kind: 'M' },
  { id: '7.5.1', title: 'Documented information — general', req: 'ISMS includes documented information required by the standard and determined as necessary.', how: 'Controlled ISMS documents area plus the registers in the app (risk, SoA, incident, corrective action, audit, review, access review, training, acknowledgement, audit log) constitute the documented information.', where: 'ISMS documents; ISMS menu', kind: 'S' },
  { id: '7.5.2', title: 'Creating and updating', req: 'Appropriate identification, description, format and review / approval.', how: 'Document code, title, category, owner, classification, version, effective date, change summary; text or file (type allow-list, ≤ 10 MB); draft → approved by a different HR user → published.', where: 'ISMS documents; HR policies', kind: 'S' },
  { id: '7.5.3', title: 'Control of documented information', req: 'Availability, protection, distribution, access, retrieval, use, storage, preservation, change control, retention and disposition; control of external origin.', how: 'Role- and classification-based access; version history retained; file SHA-256 verified on every download; files encrypted at rest; review dates and overdue flags; retention schedule and secure deletion; audit trail of views, downloads and changes. Back-ups are a deployment task.', where: 'Documents; Retention & deletion; Audit log', kind: 'M' },
  { id: '8.1', title: 'Operational planning and control', req: 'Plan, implement and control the processes needed to meet requirements; control planned changes; control outsourced processes.', how: 'Operational processes are executable: onboarding / offboarding checklists (joiner-leaver), mover handling, access reviews, retention runs, incident handling. Outsourced-process control is organisational.', where: 'Onboarding; JML; Access reviews; Retention', kind: 'M' },
  { id: '8.2', title: 'Information security risk assessment (operation)', req: 'Perform risk assessments at planned intervals or when significant changes occur; retain results.', how: 'Risks carry next-review dates and overdue flags; results are retained with history in the audit log; review feeds the management review.', where: 'Risk register', kind: 'M' },
  { id: '8.3', title: 'Information security risk treatment (operation)', req: 'Implement the risk treatment plan; retain results.', how: 'Treatment status (open / treating / accepted / closed), residual re-scoring, links to corrective actions.', where: 'Risk register; Corrective actions', kind: 'M' },
  { id: '9.1', title: 'Monitoring, measurement, analysis and evaluation', req: 'Determine what to monitor and measure, methods, when, who; evaluate performance and effectiveness; retain evidence.', how: 'ISMS dashboard computes 15 indicators from live data (audit-log integrity, acknowledgement %, awareness %, incidents, overdue actions, high risks, overdue documents, access reviews, JML backlog, leavers with access, MFA coverage, failed logins, denied access, audit / review dates). Snapshot stored in each management review.', where: 'ISMS dashboard; Management review KPI snapshot', kind: 'S' },
  { id: '9.2.1', title: 'Internal audit — general', req: 'Conduct internal audits at planned intervals to check conformity and effective implementation.', how: 'Audit programme with planned date, scope, clauses / controls covered, auditor, status; reminders on the dashboard for the next audit.', where: 'ISMS ▸ Internal audits', kind: 'M' },
  { id: '9.2.2', title: 'Internal audit programme', req: 'Plan programme, define criteria and scope, select objective and impartial auditors, report to management, retain evidence.', how: 'Findings classified (major / minor nonconformity, improvement opportunity, conformity) against a clause or control; nonconformities automatically raise a corrective action; audit summary retained. Auditor independence is an organisational choice.', where: 'Internal audits ▸ audit detail', kind: 'M' },
  { id: '9.3.1', title: 'Management review — general', req: 'Top management reviews the ISMS at planned intervals.', how: 'Management review record with date and attendees; dashboard flags when no review is final within 12 months.', where: 'ISMS ▸ Management review', kind: 'M' },
  { id: '9.3.2', title: 'Management review inputs', req: 'Status of previous actions; changes in issues; feedback; nonconformities and corrective actions; monitoring and measurement; audit results; objectives; risk results; improvement opportunities.', how: 'Review form has one field per required input; KPI snapshot is generated automatically; open actions from earlier reviews are listed.', where: 'Management review ▸ review detail', kind: 'S' },
  { id: '9.3.3', title: 'Management review results', req: 'Decisions on improvement opportunities and any need for changes; retain documented results.', how: 'Decisions and conclusions are mandatory to finalise; finalised reviews are locked against editing; follow-up actions are created and tracked with source = review.', where: 'Management review; Corrective actions', kind: 'S' },
  { id: '10.1', title: 'Continual improvement', req: 'Continually improve suitability, adequacy and effectiveness of the ISMS.', how: '"Improvement" report type available to every employee, corrective actions and management-review decisions (no separate improvement register); improvements feed management review inputs; objectives trended on the dashboard.', where: 'Management reviews; Corrective actions; Report / incidents', kind: 'M' },
  { id: '10.2', title: 'Nonconformity and corrective action', req: 'React to nonconformities, evaluate need for action, implement, review effectiveness, update risks / ISMS if needed; retain evidence.', how: 'Incident & nonconformity register: containment, root cause, corrective actions with owner and due date. Nonconformities cannot be closed without a corrective action; incidents cannot be closed with open actions; actions must be verified for effectiveness by someone other than the owner.', where: 'Incidents; Corrective actions', kind: 'S' },
];

const kindLabel = (k: Kind) => (k === 'software' ? 'Software' : k === 'mixed' ? 'Software + organisation' : k === 'org' ? 'Organisational' : 'Not applicable');
const esc = (s: string) => s.replace(/\|/g, '\\|');
const out: string[] = [];
const P = (s = '') => out.push(s);

P('# ISO/IEC 27001:2022 traceability — Artham HR App');
P();
P('Maps each clause (4–10) and each Annex A control to the feature, setting or process of this HR application (or to an organisational activity) that supports it. **Generated** by `npm run docs:trace` from `scripts/gen-traceability.ts` and `src/isms/annexA.ts`; the same Annex A data populates the in-app Statement of Applicability, so the two cannot drift apart.');
P();
P('> **What this document is not.** It is a design-time mapping of software features to requirements, to help the ISMS owner and auditors find evidence. It does not itself demonstrate conformity or replace the organisation\'s certified ISMS, its risk assessment, or its own Statement of Applicability. Software can only support a requirement; the organisation must operate it and keep the evidence. Where the requirement is organisational or physical it is flagged **Organisational** and left to the ISMS owner.');
P();
P('## 1. How to read this document');
P();
P('| Label | Meaning |');
P('|---|---|');
P('| **Software** | The requirement is satisfied by behaviour the application enforces or records. |');
P('| **Software + organisation** | The application provides the mechanism or the records, but people must also act (write the policy text, make the decision, operate the process). |');
P('| **Organisational** | Outside software (premises, contracts, HR practice, network, hosting, management behaviour). The app may offer a place to record evidence. |');
P('| **Not applicable** | Excluded from the SoA with justification. |');
P();
P('Menu paths use the app\'s own names. Source paths are relative to the project root.');
P();

// ---- Clause table
P('## 2. Management-system clauses 4–10');
P();
const byMain = new Map<string, Clause[]>();
for (const c of CLAUSES) { const m = c.id.split('.')[0]; (byMain.get(m) ?? byMain.set(m, []).get(m)!).push(c); }
const MAIN: Record<string, string> = { '4': 'Context of the organisation', '5': 'Leadership', '6': 'Planning', '7': 'Support', '8': 'Operation', '9': 'Performance evaluation', '10': 'Improvement' };
for (const [m, list] of byMain) {
  P(`### Clause ${m} — ${MAIN[m]}`);
  P();
  P('| Clause | Requirement (summary) | How the app / process satisfies it | Where | Type |');
  P('|---|---|---|---|---|');
  for (const c of list) P(`| **${c.id}** ${esc(c.title)} | ${esc(c.req)} | ${esc(c.how)} | ${esc(c.where)} | ${L[c.kind]} |`);
  P();
}

// ---- Annex A
P('## 3. Annex A controls (all 93)');
P();
P('Applicability: every control is included in the SoA seed except A.8.23 (web filtering), which is a network/endpoint control with no function in this application. A control marked **Organisational** is still applicable to the company; it is simply not something this software can satisfy. Statuses shown in the app\'s SoA page start as *implemented* (Software), *partial* (Software + organisation) and *planned* (Organisational) — **the ISMS owner must confirm the real status and evidence for organisational controls**.');
P();
const themes: Array<[string, string]> = [['Organizational', 'A.5 Organizational controls (37)'], ['People', 'A.6 People controls (8)'], ['Physical', 'A.7 Physical controls (14)'], ['Technological', 'A.8 Technological controls (34)']];
for (const [theme, heading] of themes) {
  P(`### ${heading}`);
  P();
  P('| Control | Name | Type | How the app / organisation addresses it | Where |');
  P('|---|---|---|---|---|');
  for (const c of ANNEX_A.filter((x) => x.theme === theme)) P(`| ${c.id} | ${esc(c.name)} | ${kindLabel(c.kind)} | ${esc(c.how)} | ${esc(c.where ?? '—')} |`);
  P();
}

// ---- Counts
const cnt = (k: Kind) => ANNEX_A.filter((c) => c.kind === k).length;
P('### Coverage summary');
P();
P('| Type | Annex A controls |');
P('|---|---|');
P(`| Software | ${cnt('software')} |`);
P(`| Software + organisation | ${cnt('mixed')} |`);
P(`| Organisational | ${cnt('org')} |`);
P(`| Not applicable | ${cnt('n/a')} |`);
P(`| **Total** | **${ANNEX_A.length}** |`);
P();
const cc = (k: CKind) => CLAUSES.filter((c) => c.kind === k).length;
P(`Clauses 4–10: ${CLAUSES.length} requirement groups — ${cc('S')} Software, ${cc('M')} Software + organisation, ${cc('O')} Organisational.`);
P();

// ---- Security feature index
P('## 4. Security feature index (where each software control lives)');
P();
P('| Capability | Implementation | Controls / clauses |');
P('|---|---|---|');
const F: Array<[string, string, string]> = [
  ['Role-based access control, least privilege, deny-by-default', '`src/rbac.ts`, `needPerm()` on every route, row-level checks (own record / direct reports / classification)', 'A.5.15, A.5.18, A.8.2, A.8.3; 5.3'],
  ['Segregation of duties', 'Author ≠ approver (documents); requester ≠ approver (leave, regularisation); HR cannot self-calibrate / self-review access / change own role / revoke own access; owner ≠ verifier of corrective actions; managers cannot assess themselves', 'A.5.3'],
  ['MFA-ready authentication', 'TOTP (RFC 6238) enrolment with QR code, recovery codes (hashed), required for HR role (`MFA_REQUIRED_ROLES`), resettable by HR with audit', 'A.5.17, A.8.5'],
  ['Password policy', '12+ chars, 4 classes, common-password and name checks, history of 5, 90-day expiry, temporary passwords force change, scrypt hashing', 'A.5.17, A.8.5, A.8.24'],
  ['Session policy', 'Server-side sessions, random 256-bit IDs stored hashed, idle 15 min, absolute 8 h, rotation at login, revocation on password / role change / leaver, HttpOnly + SameSite=Strict + `__Host-` Secure cookie, user can end other sessions', 'A.8.5, A.7.7'],
  ['Brute-force defence', '5 failures → 15 min lock; per-IP rate limit; generic error messages; equal-time verification for unknown users', 'A.8.5'],
  ['Tamper-evident audit log', 'Append-only table (UPDATE/DELETE trigger-blocked), HMAC-SHA-256 hash chain, verification page + `npm run verify-audit`, filtered viewer and CSV export (itself audited); logs auth, denials, personal-data views, all changes, exports; never stores PII values', 'A.8.15, A.8.16, A.5.28; 9.1'],
  ['Encryption in transit', 'Native TLS (`TLS_KEY_FILE`/`TLS_CERT_FILE`, TLS ≥ 1.2) or TLS-terminating proxy with `TRUST_PROXY=1`; HSTS and Secure cookies when enabled; production warns if HTTP', 'A.5.14, A.8.24'],
  ['Encryption at rest', 'AES-256-GCM per personal-data field (phone, address, DOB, emergency contact), policy / certificate files encrypted with SHA-256 integrity hash; key in env, separate from data', 'A.8.24, A.5.34, A.8.11'],
  ['Data classification labels', 'Public / Internal / Confidential / Restricted on documents and every page; HR-only for Confidential / Restricted documents; field register', 'A.5.12, A.5.13'],
  ['Retention and secure deletion', 'Configurable schedule, dry-run, execution with SQLite `secure_delete`, file overwrite, leaver anonymisation, audited', 'A.5.33, A.8.10, A.7.14'],
  ['Access reviews', 'Campaign snapshot of all active accounts; keep / change / revoke with note; revoke disables account immediately; no self-review; completion record', 'A.5.18, A.8.2'],
  ['Joiner-mover-leaver', 'Onboarding template creates account + least-privilege tasks; each completed task records the date the work was actually done or access given (date compliance done / date access given, back-datable by HR but never future or before the checklist started, edits audited with old and new value) separately from the time of the click, as dated evidence of provisioning; mover event on role / manager / department / designation change (and forced sign-out on role change); offboarding template, automatic deactivation after last working day, immediate revoke, JML event confirmation; dormant-account and leaver-with-access checks', 'A.5.16, A.5.18, A.6.5; 8.1'],
  ['Checklist evidence dates', 'checklist_tasks.done_on (date work done / access given) beside completed_at (click time); HR-only Edit on every task whatever the task status or checklist state (pending / done / skipped, active / complete / cancelled; status in any direction, note or skip reason, date, assignee) with audit event checklist.task_edited {changes: old→new, who}; reopening clears the date (the old one stays in the audit entry) and reopens a finished checklist; non-HR assignees keep only Done on their own open tasks; audit event checklist.task_date_changed for date-only edits; shown in the task table and the personal-data export; migration adds the column with a backup, old rows read "not recorded"', 'A.5.16, A.5.18, A.6.5; 8.1, 7.5'],
  ['Background verification (BGV)', 'Classified Confidential; only the employee and HR can open it (a manager or colleague gets 403 and the attempt is audited as access.denied); the employee fills the form (identity, address, employment history, education, references), saves a draft, then submits with a consent and declaration recorded with version and timestamp; HR verifies every item (pending / verified / not verified, remarks, verification date, recommendation), can request corrections (employee edits again, resubmits), completes the BGV, can reopen it and can always edit; ID numbers are never stored in full, only the last four characters, shown masked and never in lists; entries and HR results are AES-256-GCM encrypted bound to the employee, attachments (pdf / png / jpg, size capped, content checked) use the encrypted file store; audit events bgv.viewed, bgv.queue_viewed, bgv.draft_saved, bgv.submitted, bgv.edited_by_hr, bgv.review_saved (status old to new), bgv.correction_requested, bgv.completed, bgv.reopened, bgv.file_added / viewed / removed, bgv.exported record what happened and who but never personal values or remarks; included in the personal-data export; retention rule (leavers, months after leaving) securely deletes record and attachments, and anonymisation does too; HR is offered, never forced, to mark the onboarding task BGV report done with a date', 'A.5.12, A.5.15, A.5.33, A.5.34, A.6.1, A.6.2, A.8.3, A.8.15, A.8.24'],
  ['Joining set-up sheets', 'Five access sheets (email, Unmaze app, Basecamp, Dropbox, system) kept per employee, independent of onboarding checklists, so existing staff can be recorded; each lists every current employee for HR, a manager\'s direct reports for a manager and only the person for an employee; only HR edits (others refused with 403, audited as access.denied); independent status and date access given, validated server-side (no future date, not before joining date; HR can back-date); sheets hold work-account details only and warn against passwords; the linked checklist task follows the sheet automatically one way (setup.status_synced) and the other way only on HR confirmation (setup.task_matched); setup.sheet_saved records fields changed (not values) and old and new status and date; BGV opens the BGV form and is never opened for a manager; included in the personal-data export; details of a leaver are cleared on anonymisation; a one-time, backup-first, non-destructive migration moved the old per-task sheets (setup.migrated)', 'A.5.3, A.5.16, A.5.18, A.8.2, A.8.9, A.8.15, A.7.9'],
  ['Joining set-up bulk Excel download and upload', 'HR only (manager, employee and anyone else refused with 403, audited as access.denied); the download is Confidential-labelled, work-account details only, BGV shown as a status only and never changed; text cells cannot start a formula; upload accepts .xlsx only (type, content, size and row caps), reads values and refuses formula cells, matches by employee code, validates every cell server-side (status, dates not future and not before joining, option lists, length, no password or one-time code), lists every skipped row or cell with its reason, previews every change before saving, saves only on HR confirmation in one transaction after a database backup, and the preview is held on the server (single use, 30 minutes, bound to the user); audit events setup.exported, setup.bulk_previewed, setup.bulk_imported, setup.bulk_failed and per-sheet setup.sheet_saved carry counts and old and new status and date, never detail values; checklist tasks change only on HR confirmation (setup.task_matched)', 'A.5.3, A.5.12, A.5.15, A.8.3, A.8.15, A.8.26'],
  ['Training Excel download and upload (competence evidence)', 'HR only (training.manage; managers and employees refused with 403); Confidential-labelled download with live-formula summary; .xlsx only with type, content, size and row caps; formula cells never evaluated and text cannot start a formula; employees matched by code, leavers and unknown codes skipped; every cell validated server-side (choices, dates, completion rules, scores, length, no password or one-time code) and every skip listed with its reason; preview of every addition and change before saving; saved only on HR confirmation after a database backup in one transaction; preview single-use, 30 minutes, bound to the user; certificates issued exactly as on the training page and skill levels never changed; audit events training.exported, training.bulk_previewed, training.bulk_imported, training.bulk_failed and per-record entries with old and new values of non-sensitive fields only', 'A.6.3, A.5.12, A.5.15, A.8.3, A.8.15, A.8.26; 7.2, 7.3'],
  ['Client operations (OPS): client master, weekly tracker, MSME, access matrices, MFA', 'Managers and HR only (employees refused with 403, audited as access.denied); Confidential pages; access matrix, MFA and client changes audited with old and new values, weekly notes and remarks never written to the audit log; access still held on exited clients or by leavers is listed for removal; a leaver\'s access and MFA rows are deleted on anonymisation or removal; workbook import backs up the database first and logs counts only', 'A.5.15, A.5.18, A.8.2, A.8.3, A.8.5, A.8.15'],
  ['Skill matrix: employee picker, Excel download and upload', 'Picker and download: HR sees everyone, a manager only their direct reports, others are refused (403, audited as access.denied); nobody downloads or assesses their own row. Upload is HR only: preview first, nothing saved until confirmed, the apply step re-validates every cell server-side (current employee, not the uploader, existing skill, level 0 to 4) so a forged form cannot write anything else; file type and content are checked; text cells cannot start a formula; the workbook states its Confidential classification; audit events skills.exported, skills.import_previewed and skills.imported record counts only, no names or ratings', 'A.5.3, A.5.12, A.5.15, A.8.3, A.8.15, A.8.26'],
  ['Directory Excel download', 'HR: everyone; a manager: only their direct reports (leavers never); an employee without a team is refused; exports the directory as currently filtered; work details only (the Internal-classified fields), never phone, address, date of birth or emergency contact; the workbook states its classification and handling; text cells cannot start a formula; audit event directory.exported records row count, scope (all / team) and which filters were used, not names or search text', 'A.5.12, A.5.13, A.5.14, A.8.3, A.8.15'],
  ['Policy acknowledgement', 'Per person per version; tracker; dashboard alert; joiner task; ISMS dashboard KPI', 'A.5.1, A.5.10, A.6.3; 5.2, 7.3'],
  ['Security awareness training records', 'Sessions, attendees, trainer, attendance, completion, score, numbered certificates (printable) and optional uploaded certificate files', 'A.6.3; 7.2, 7.3'],
  ['Incident & nonconformity register + corrective actions', 'Any employee can report; HR triage; closure gates; verification of effectiveness', 'A.5.24–A.5.27, A.6.8; 10.2'],
  ['Document control with version history', 'One engine for HR policies and ISMS documents: versions, effective dates, approval, file hash, review dates, acknowledgement', 'A.5.37; 7.5'],
  ['Internal audit, management review, risk register, SoA', 'Registers with gating rules described in section 2', '9.2, 9.3, 6.1.2, 6.1.3'],
  ['Secure coding controls', 'Parameterised SQL only; auto-escaping templates; CSRF tokens + Origin check; CSP without inline script / style; upload allow-list + magic bytes; attachments only; security headers; generic errors with reference IDs', 'A.8.26, A.8.28, A.8.7'],
  ['Test data only', 'Seed is fictional; README forbids real personal data in non-production', 'A.8.33'],
];
for (const [a, b, c] of F) P(`| ${esc(a)} | ${esc(b)} | ${esc(c)} |`);
P();

// ---- Org items
P('## 5. Organisational items (not software) the ISMS owner must cover');
P();
P('The application cannot satisfy these; evidence must come from outside it. Each is flagged in the SoA page and below.');
P();
P('**Clauses**');
P();
for (const c of CLAUSES.filter((x) => x.kind !== 'S')) P(`- **${c.id} ${c.title}** — ${c.kind === 'O' ? 'entirely organisational.' : 'organisation must supply: ' + (c.id.startsWith('4') ? 'the substance of the context, parties, scope and its approval.' : c.id.startsWith('5') ? 'leadership behaviour, appointments and approval of policy / roles.' : c.id.startsWith('6') ? 'risk criteria, acceptance levels, decisions and the people who assess risk.' : c.id.startsWith('7') ? 'the actual communications, resources and the content of controlled documents.' : c.id.startsWith('8') ? 'outsourced-process control and carrying out the operational processes.' : c.id.startsWith('9') ? 'auditor selection / independence and the management meeting itself.' : 'the improvement culture and decisions.')}`);
P();
P('**Annex A controls that are organisational or physical (no software function):** ' + ANNEX_A.filter((c) => c.kind === 'org').map((c) => c.id).join(', ') + '.');
P();
P('**Annex A controls where software supports but people / process must also act:** ' + ANNEX_A.filter((c) => c.kind === 'mixed').map((c) => c.id).join(', ') + '.');
P();
P('**Examples of things only the organisation can do:** write and approve policy wording; set risk acceptance criteria; confirm statutory retention periods with Legal; screen candidates; hold supplier agreements; run physical security; back up and restore the data directory and keys; patch hosts; configure firewalls / TLS certificates; centralise logs or alert on them; keep the audit-log head hash somewhere the app cannot write; choose independent internal auditors; conduct the management meeting.');
P();

// ---- Evidence map
P('## 6. Evidence an auditor can pull from the app');
P();
P('| Evidence | Where | Clause / control |');
P('|---|---|---|');
for (const r of [
  ['Who did what, when (including failed logins and denied access)', 'ISMS ▸ Audit log (filter, CSV export)', 'A.8.15, A.8.16'],
  ['Proof the log has not been altered', 'Audit log ▸ chain verification, `npm run verify-audit`', 'A.8.15, A.5.28'],
  ['Who has acknowledged which version of which policy', 'Document page ▸ acknowledgement tracker', '5.2, 7.3, A.5.1'],
  ['Training delivered, attendees, completion, certificates', 'Training ▸ session', '7.2, 7.3, A.6.3'],
  ['Competence gaps', 'Skills ▸ Matrix / Gap analysis', '7.2'],
  ['Periodic confirmation that access is appropriate', 'Access reviews', 'A.5.18'],
  ['Joiner / mover / leaver actions and confirmations', 'JML; onboarding / offboarding cases', 'A.5.16, A.5.18, A.6.5'],
  ['Risk assessment and treatment', 'Risk register; Statement of Applicability', '6.1.2, 6.1.3'],
  ['Incidents, nonconformities and effectiveness checks', 'Incident register; corrective actions', '10.2'],
  ['Internal audit programme and results', 'Internal audits', '9.2'],
  ['Management review inputs, decisions, KPI snapshot', 'Management review', '9.3'],
  ['Version history and approvals of controlled documents', 'Document pages', '7.5'],
  ['Records disposed of under the retention schedule', 'Retention & deletion; audit log `retention.run`', 'A.5.33, A.8.10'],
]) P(`| ${r[0]} | ${r[1]} | ${r[2]} |`);
P();

// ---- Limitations
P('## 7. Known limitations and assumptions');
P();
for (const s of [
  'HR users carry both HR and ISMS-administration permissions (the brief specified three roles). Independence is partly compensated by segregation rules and the tamper-evident log, but a larger organisation should add a separate ISMS / security role and external log anchoring.',
  'TOTP codes are accepted within a ±30 s window and are not single-use-tracked (no replay cache); acceptable for an internal tool behind TLS, to be tightened for high-risk use.',
  'Encryption at rest is field-level and file-level inside the application. The SQLite database file itself (appraisals, leave, etc.) relies on host disk encryption (BitLocker / LUKS / cloud volume encryption) — an organisational / deployment control.',
  'Keys (`DATA_KEY`, `AUDIT_KEY`) come from environment variables. Production requires them; rotation procedure is documented in the README but there is no built-in key-rotation job.',
  'Retention periods and SoA statuses for organisational controls are placeholders and must be confirmed by Legal / the ISMS owner.',
  'No e-mail or chat notifications are sent (to avoid transmitting personal data to external services in the demo); alerts appear on the dashboard.',
  'Single-node SQLite deployment; availability and back-up are deployment concerns (A.8.13, A.8.14).',
  'The 2024 amendment of ISO/IEC 27001:2022 (climate-change considerations in 4.1 / 4.2, new 6.3 planning of changes) is reflected only for 6.3 and the context registers.',
]) P(`- ${s}`);
P();
P('---');
P('Regenerate with `npm run docs:trace`. The Annex A wording follows the control names of ISO/IEC 27001:2022; consult the standard itself for the authoritative text.');

const file = path.resolve(import.meta.dirname, '..', 'docs', 'ISO27001-traceability.md');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, out.join('\n') + '\n');
console.log('Wrote', file, `(${ANNEX_A.length} controls, ${CLAUSES.length} clause rows)`);
