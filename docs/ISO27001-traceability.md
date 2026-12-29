# ISO/IEC 27001:2022 traceability — Artham HR App

Maps each clause (4–10) and each Annex A control to the feature, setting or process of this HR application (or to an organisational activity) that supports it. **Generated** by `npm run docs:trace` from `scripts/gen-traceability.ts` and `src/isms/annexA.ts`; the same Annex A data populates the in-app Statement of Applicability, so the two cannot drift apart.

> **What this document is not.** It is a design-time mapping of software features to requirements, to help the ISMS owner and auditors find evidence. It does not itself demonstrate conformity or replace the organisation's certified ISMS, its risk assessment, or its own Statement of Applicability. Software can only support a requirement; the organisation must operate it and keep the evidence. Where the requirement is organisational or physical it is flagged **Organisational** and left to the ISMS owner.

## 1. How to read this document

| Label | Meaning |
|---|---|
| **Software** | The requirement is satisfied by behaviour the application enforces or records. |
| **Software + organisation** | The application provides the mechanism or the records, but people must also act (write the policy text, make the decision, operate the process). |
| **Organisational** | Outside software (premises, contracts, HR practice, network, hosting, management behaviour). The app may offer a place to record evidence. |
| **Not applicable** | Excluded from the SoA with justification. |

Menu paths use the app's own names. Source paths are relative to the project root.

## 2. Management-system clauses 4–10

### Clause 4 — Context of the organisation

| Clause | Requirement (summary) | How the app / process satisfies it | Where | Type |
|---|---|---|---|---|
| **4.1** Understanding the organisation and its context | Determine external and internal issues relevant to the ISMS purpose and its intended outcomes. | Context register holds internal and external issues, each with owner and review date; reviewed as an input to the management review. | ISMS ▸ Context & objectives ▸ Internal / External issues | Software + organisation |
| **4.2** Understanding the needs and expectations of interested parties | Determine interested parties, their relevant requirements, and which will be addressed through the ISMS. | Register of interested parties with their requirements, including legal and regulatory ones (management, customers, suppliers, regulatory bodies, employees), with owners and review dates; retention rules and the data-subject export support privacy obligations. Identifying the parties and the legal analysis are done by people. | ISMS ▸ Context & objectives ▸ Interested parties; Legal & contractual requirements | Software + organisation |
| **4.3** Determining the scope of the ISMS | Determine boundaries and applicability; document the scope. | Scope statement held as a managed record and in the controlled "ISMS Manual and Scope" document (versioned, approved, reviewed). The scope text itself is the certified scope and is entered by the organisation. | ISMS ▸ Context & objectives ▸ ISMS scope; ISMS documents ▸ ISMS-DOC-001 | Software + organisation |
| **4.4** Information security management system | Establish, implement, maintain and continually improve an ISMS including the processes needed and their interactions. | The app is itself the ISMS tooling: processes for document control, risk, incident / nonconformity, audit, review and improvement are implemented as linked registers; the ISMS dashboard shows process performance. | ISMS dashboard and all ISMS menu items | Software + organisation |

### Clause 5 — Leadership

| Clause | Requirement (summary) | How the app / process satisfies it | Where | Type |
|---|---|---|---|---|
| **5.1** Leadership and commitment | Top management demonstrates leadership: policy and objectives, integration, resources, communication, direction, continual improvement. | Top management is a named role in the ISMS roles register; approves the policy (document approval trail), sets objectives, attends management reviews (attendees recorded, decisions on resources recorded). Commitment itself is behavioural. | Context & objectives ▸ Roles, Objectives; Management review | Software + organisation |
| **5.2** Policy | Establish an information security policy, communicate it, make it available. | Information Security Policy is a controlled document (version, effective date, approver ≠ author, review date). Publication triggers an acknowledgement task for every employee; acknowledgement rate is tracked per person. Joiners are required to acknowledge via the onboarding checklist. | ISMS documents ▸ ISMS-POL-001; dashboard "Policy acknowledgement" | Software + organisation |
| **5.3** Organisational roles, responsibilities and authorities | Assign and communicate ISMS responsibilities and authorities. | Roles register records ISMS responsibilities; application roles (Employee / Manager / HR) enforce authorities technically (RBAC) and are visible in the directory. Segregation-of-duties rules are enforced in code. | Context & objectives ▸ Roles; src/rbac.ts | Software + organisation |

### Clause 6 — Planning

| Clause | Requirement (summary) | How the app / process satisfies it | Where | Type |
|---|---|---|---|---|
| **6.1.1** Actions to address risks and opportunities — general | Plan actions for risks and opportunities, integrate into ISMS processes, evaluate effectiveness. | Risk register and corrective-action register; treatment plans feed corrective actions; effectiveness evaluated via action verification and management review. | Risk register; Context & objectives ▸ Improvement register; Corrective actions | Software + organisation |
| **6.1.2** Information security risk assessment | Define and apply a risk assessment process with criteria, consistent results, identification, analysis (likelihood × impact) and evaluation; keep documented information. | Risk register with asset, threat, vulnerability, 1–5 likelihood and impact, calculated score and level (High ≥ 15, Medium 8–14, Low < 8), owner, and next-review date; heat-map. The methodology is a controlled document. Risk criteria and acceptance levels are set by management. | ISMS ▸ Risk register; ISMS-PRO-003 | Software + organisation |
| **6.1.3** Information security risk treatment | Select treatment options and controls, compare with Annex A, produce a Statement of Applicability, a treatment plan and obtain risk-owner approval of residual risk. | Treatment option, plan, mapped Annex A controls and residual score per risk; "accepted" status records who accepted the residual risk. Statement of Applicability page lists all 93 controls with applicability, justification, status and implementation reference (this document is generated from the same data). | Risk register ▸ risk detail; Statement of Applicability | Software + organisation |
| **6.2** Information security objectives and planning to achieve them | Set measurable objectives consistent with policy; plan what, resources, who, when, how evaluated. | Objectives records with owner, measure and target; the dashboard computes the measures automatically (acknowledgement %, training coverage %, leavers with access, overdue actions). | Context & objectives ▸ Security objectives; ISMS dashboard | Software + organisation |
| **6.3** Planning of changes (2024 amendment) | Changes to the ISMS are carried out in a planned manner. | Organisational: planning of changes follows ISMS Manual §6.3 and is decided at management review (there is no change register in the app); changes to documents are versioned and approved; changes to roles, retention rules and entitlements are audited. | Management reviews; document version history; audit log | Software + organisation |

### Clause 7 — Support

| Clause | Requirement (summary) | How the app / process satisfies it | Where | Type |
|---|---|---|---|---|
| **7.1** Resources | Determine and provide resources for the ISMS. | Resource decisions are recorded as outputs of the management review. Provision of resources is organisational. | Management review ▸ outputs | Organisational |
| **7.2** Competence | Determine necessary competence, ensure it through education, training or experience, and retain evidence. | Skill matrix (self-rating and manager-assessed proficiency per skill), role requirements and gap analysis by team and role; training records with attendance, completion, score and certificates; appraisal history. | Skills ▸ Matrix, Gap analysis; Training; Appraisals | Software |
| **7.3** Awareness | Persons are aware of the policy, their contribution and the implications of not conforming. | Policy acknowledgement per person and version; mandatory Security Awareness training sessions with completion tracking and a 12-month coverage KPI; onboarding tasks require joiners to acknowledge within 2 days and complete awareness training within 14 days; reminders appear on the person's dashboard. | ISMS documents; Training; Dashboard alerts; Onboarding template | Software |
| **7.4** Communication | Determine internal and external communications (what, when, with whom, how). | Communication plan register. In-app alerts on the dashboard communicate pending acknowledgements, tasks and approvals. Actual messages (e.g. quarterly updates) are sent by people. | Context & objectives ▸ Communication plan; Dashboard | Software + organisation |
| **7.5.1** Documented information — general | ISMS includes documented information required by the standard and determined as necessary. | Controlled ISMS documents area plus the registers in the app (risk, SoA, incident, corrective action, audit, review, access review, training, acknowledgement, audit log) constitute the documented information. | ISMS documents; ISMS menu | Software |
| **7.5.2** Creating and updating | Appropriate identification, description, format and review / approval. | Document code, title, category, owner, classification, version, effective date, change summary; text or file (type allow-list, ≤ 10 MB); draft → approved by a different HR user → published. | ISMS documents; HR policies | Software |
| **7.5.3** Control of documented information | Availability, protection, distribution, access, retrieval, use, storage, preservation, change control, retention and disposition; control of external origin. | Role- and classification-based access; version history retained; file SHA-256 verified on every download; files encrypted at rest; review dates and overdue flags; retention schedule and secure deletion; audit trail of views, downloads and changes. Back-ups are a deployment task. | Documents; Retention & deletion; Audit log | Software + organisation |

### Clause 8 — Operation

| Clause | Requirement (summary) | How the app / process satisfies it | Where | Type |
|---|---|---|---|---|
| **8.1** Operational planning and control | Plan, implement and control the processes needed to meet requirements; control planned changes; control outsourced processes. | Operational processes are executable: onboarding / offboarding checklists (joiner-leaver), mover handling, access reviews, retention runs, incident handling. Outsourced-process control is organisational. | Onboarding; JML; Access reviews; Retention | Software + organisation |
| **8.2** Information security risk assessment (operation) | Perform risk assessments at planned intervals or when significant changes occur; retain results. | Risks carry next-review dates and overdue flags; results are retained with history in the audit log; review feeds the management review. | Risk register | Software + organisation |
| **8.3** Information security risk treatment (operation) | Implement the risk treatment plan; retain results. | Treatment status (open / treating / accepted / closed), residual re-scoring, links to corrective actions. | Risk register; Corrective actions | Software + organisation |

### Clause 9 — Performance evaluation

| Clause | Requirement (summary) | How the app / process satisfies it | Where | Type |
|---|---|---|---|---|
| **9.1** Monitoring, measurement, analysis and evaluation | Determine what to monitor and measure, methods, when, who; evaluate performance and effectiveness; retain evidence. | ISMS dashboard computes 15 indicators from live data (audit-log integrity, acknowledgement %, awareness %, incidents, overdue actions, high risks, overdue documents, access reviews, JML backlog, leavers with access, MFA coverage, failed logins, denied access, audit / review dates). Snapshot stored in each management review. | ISMS dashboard; Management review KPI snapshot | Software |
| **9.2.1** Internal audit — general | Conduct internal audits at planned intervals to check conformity and effective implementation. | Audit programme with planned date, scope, clauses / controls covered, auditor, status; reminders on the dashboard for the next audit. | ISMS ▸ Internal audits | Software + organisation |
| **9.2.2** Internal audit programme | Plan programme, define criteria and scope, select objective and impartial auditors, report to management, retain evidence. | Findings classified (major / minor nonconformity, improvement opportunity, conformity) against a clause or control; nonconformities automatically raise a corrective action; audit summary retained. Auditor independence is an organisational choice. | Internal audits ▸ audit detail | Software + organisation |
| **9.3.1** Management review — general | Top management reviews the ISMS at planned intervals. | Management review record with date and attendees; dashboard flags when no review is final within 12 months. | ISMS ▸ Management review | Software + organisation |
| **9.3.2** Management review inputs | Status of previous actions; changes in issues; feedback; nonconformities and corrective actions; monitoring and measurement; audit results; objectives; risk results; improvement opportunities. | Review form has one field per required input; KPI snapshot is generated automatically; open actions from earlier reviews are listed. | Management review ▸ review detail | Software |
| **9.3.3** Management review results | Decisions on improvement opportunities and any need for changes; retain documented results. | Decisions and conclusions are mandatory to finalise; finalised reviews are locked against editing; follow-up actions are created and tracked with source = review. | Management review; Corrective actions | Software |

### Clause 10 — Improvement

| Clause | Requirement (summary) | How the app / process satisfies it | Where | Type |
|---|---|---|---|---|
| **10.1** Continual improvement | Continually improve suitability, adequacy and effectiveness of the ISMS. | "Improvement" report type available to every employee, corrective actions and management-review decisions (no separate improvement register); improvements feed management review inputs; objectives trended on the dashboard. | Management reviews; Corrective actions; Report / incidents | Software + organisation |
| **10.2** Nonconformity and corrective action | React to nonconformities, evaluate need for action, implement, review effectiveness, update risks / ISMS if needed; retain evidence. | Incident & nonconformity register: containment, root cause, corrective actions with owner and due date. Nonconformities cannot be closed without a corrective action; incidents cannot be closed with open actions; actions must be verified for effectiveness by someone other than the owner. | Incidents; Corrective actions | Software |

## 3. Annex A controls (all 93)

Applicability: every control is included in the SoA seed except A.8.23 (web filtering), which is a network/endpoint control with no function in this application. A control marked **Organisational** is still applicable to the company; it is simply not something this software can satisfy. Statuses shown in the app's SoA page start as *implemented* (Software), *partial* (Software + organisation) and *planned* (Organisational) — **the ISMS owner must confirm the real status and evidence for organisational controls**.

### A.5 Organizational controls (37)

| Control | Name | Type | How the app / organisation addresses it | Where |
|---|---|---|---|---|
| A.5.1 | Policies for information security | Software + organisation | Information Security Policy kept under document control (versions, approver ≠ author, effective dates, review dates) and acknowledged by every employee. Policy content is written by management (organisational). | /isms/documents |
| A.5.2 | Information security roles and responsibilities | Software + organisation | Role-based permissions (Employee / Manager / HR) implemented in code; ISMS roles and responsibilities recorded as a controlled document and in the ISMS context register. Appointing people to roles is organisational. | src/rbac.ts, /isms/context |
| A.5.3 | Segregation of duties | Software | Enforced in code: authors cannot approve their own document versions; approvers cannot decide their own leave or regularisation; HR cannot change own role, calibrate own appraisal, revoke own access or review own access; managers cannot assess own skills. | document publish, leave decide, appraisal calibrate, access reviews |
| A.5.4 | Management responsibilities | Software + organisation | Management review records, security objectives and policy-acknowledgement tracking give management visibility; the commitment itself is organisational. | /isms/reviews, /isms/context |
| A.5.5 | Contact with authorities | Organisational | Organisational. The incident register has a "personal data involved" flag that prompts regulator-notification decisions; contact lists are held outside the app. | /isms/incidents |
| A.5.6 | Contact with special interest groups | Organisational | Organisational. May be recorded as an interested party in the ISMS context register. | /isms/context |
| A.5.7 | Threat intelligence | Organisational | Organisational. Findings can feed the risk register and incident register. | /isms/risks |
| A.5.8 | Information security in project management | Organisational | Organisational. Organisational: security review of changes and projects follows the ISMS Manual (planning of changes, §6.3); no change register is kept in the app. | /isms/context |
| A.5.9 | Inventory of information and other associated assets | Software + organisation | Risk register lists information assets; personal-data fields and their classes are listed in the retention and classification register. Hardware and software inventory is outside the app. | /isms/risks, /isms/retention |
| A.5.10 | Acceptable use of information and other associated assets | Software + organisation | Acceptable Use Policy is a controlled ISMS document with employee acknowledgement tracking. | /isms/documents |
| A.5.11 | Return of assets | Software + organisation | Offboarding checklist template includes asset-return tasks with owners and due dates; completion recorded. | /onboarding (offboarding template) |
| A.5.12 | Classification of information | Software | Four labels (Public, Internal, Confidential, Restricted) on documents and shown on every page; Confidential and Restricted documents are visible to HR only; the field register shows each personal-data field and its class. | document forms, page header badge, /isms/retention |
| A.5.13 | Labelling of information | Software | Classification badge in the header of every page and on every document. Handling of printed or forwarded copies is organisational. | layout, documents |
| A.5.14 | Information transfer | Software + organisation | TLS-only transport in production (HSTS, Secure cookies); file downloads are authenticated and logged; exports restricted to HR and audited. External transfer agreements are organisational. | src/server.ts, src/app.ts |
| A.5.15 | Access control | Software | Deny-by-default RBAC: every route needs a permission; row-level checks (own record / direct reports); denied attempts are logged. | src/rbac.ts, src/http.ts |
| A.5.16 | Identity management | Software | One unique account per employee (unique work email and employee code); no shared accounts; accounts created only by HR and linked to the employee record; leaver accounts are deactivated, never re-used. | /directory |
| A.5.17 | Authentication information | Software | Password policy (length 12+, complexity, common-password and name checks, history of 5, 90-day expiry); scrypt hashing; temporary passwords shown once and force a change; MFA recovery codes stored hashed. | src/auth.ts |
| A.5.18 | Access rights | Software | Joiner provisioning via onboarding checklist; mover events on role/manager/department change; leaver revocation (automatic after last working day, or immediate); periodic access-review campaigns with keep/change/revoke decisions. | /isms/jml, /isms/access-reviews |
| A.5.19 | Information security in supplier relationships | Organisational | Organisational. Supplier risks can be recorded in the risk register. | /isms/risks |
| A.5.20 | Addressing information security within supplier agreements | Organisational | Organisational (contracts). | — |
| A.5.21 | Managing information security in the ICT supply chain | Organisational | Organisational. App dependencies are deliberately minimal (express, multer, qrcode) and pinned by lockfile. | — |
| A.5.22 | Monitoring, review and change management of supplier services | Organisational | Organisational. The internal audit programme can include suppliers. | /isms/audits |
| A.5.23 | Information security for use of cloud services | Organisational | Organisational. Hosting is the deployer's choice; key-management settings (DATA_KEY / AUDIT_KEY) are documented in the README. | — |
| A.5.24 | Information security incident management planning and preparation | Software + organisation | Incident and nonconformity register with severity, owner, containment, root cause, personal-data flag and workflow statuses. The incident response procedure is a controlled document (organisational). | /isms/incidents |
| A.5.25 | Assessment and decision on information security events | Software | Every report is triaged by HR/ISMS: severity assigned, owner assigned, status moved through investigating / contained / closed. | /isms/incidents |
| A.5.26 | Response to information security incidents | Software + organisation | Containment, root cause and closure notes recorded per incident; corrective actions tracked to completion and effectiveness verification. | /isms/incidents, /isms/actions |
| A.5.27 | Learning from information security incidents | Software | Root cause and corrective actions feed the management review inputs; improvements logged as register entries. | /isms/reviews |
| A.5.28 | Collection of evidence | Software + organisation | Tamper-evident HMAC-chained audit log with chain verification and head-hash display for off-system anchoring; incident records preserved. Forensic procedure is organisational. | /isms/audit-log |
| A.5.29 | Information security during disruption | Organisational | Organisational (BCP/DR). Backup of the data directory is a deployment task (README). | — |
| A.5.30 | ICT readiness for business continuity | Organisational | Organisational / deployment (backups, restore tests). | — |
| A.5.31 | Legal, statutory, regulatory and contractual requirements | Software + organisation | The ISMS context register lists interested parties with their legal and regulatory requirements; retention rules and the data-subject export support privacy and employment-law obligations. Legal review of retention periods is organisational. | /isms/context, /isms/retention |
| A.5.32 | Intellectual property rights | Organisational | Organisational (policy and contracts). An IP/confidentiality undertaking is part of the onboarding checklist. | /onboarding |
| A.5.33 | Protection of records | Software | Retention schedule per record type, append-only audit log, encrypted storage, version history for documents with file-hash integrity checks. | /isms/retention |
| A.5.34 | Privacy and protection of PII | Software + organisation | Personal fields encrypted at rest; visible only to the employee and HR; access to others' personal data is logged; data minimisation (no government IDs or bank data); data-subject export; anonymisation of leavers. Privacy notice and lawful basis are organisational. | /directory/:id, /isms/retention |
| A.5.35 | Independent review of information security | Software + organisation | Internal and external audit results recorded; findings create corrective actions. Independence of the reviewer is an organisational decision. | /isms/audits |
| A.5.36 | Compliance with policies, rules and standards for information security | Software | Acknowledgement tracker, awareness-training KPI, overdue document reviews and access-review status are shown on the ISMS dashboard. | /isms |
| A.5.37 | Documented operating procedures | Software + organisation | Procedures held as controlled ISMS documents; onboarding and offboarding procedures are executable checklists. | /isms/documents, /onboarding/templates |

### A.6 People controls (8)

| Control | Name | Type | How the app / organisation addresses it | Where |
|---|---|---|---|---|
| A.6.1 | Screening | Software + organisation | Onboarding checklist task "Pre-employment screening completed" with owner and due date. Screening itself is organisational. | /onboarding/templates |
| A.6.2 | Terms and conditions of employment | Software + organisation | Onboarding tasks for the signed contract and the confidentiality / information-security undertaking; policy acknowledgement recorded. | /onboarding/templates |
| A.6.3 | Information security awareness, education and training | Software | Training records (sessions, attendees, dates, trainer, attendance, completion, certificates) with a "Security Awareness" category and a 12-month coverage KPI; policy acknowledgements. | /training, /isms |
| A.6.4 | Disciplinary process | Organisational | Organisational (HR policy held in the policy repository). | /policies |
| A.6.5 | Responsibilities after termination or change of employment | Software + organisation | Offboarding checklist reminds leavers of continuing confidentiality duties; leaver access removed; mover events trigger an access review. | /isms/jml |
| A.6.6 | Confidentiality or non-disclosure agreements | Software + organisation | NDA signature tracked as an onboarding task; agreement text is a controlled HR policy. | /onboarding/templates, /policies |
| A.6.7 | Remote working | Software + organisation | Remote-working policy is a controlled document with acknowledgement; the app enforces HTTPS, session timeouts and MFA for HR users irrespective of location. | /policies |
| A.6.8 | Information security event reporting | Software | Any employee can report an event, near miss, nonconformity or improvement; reports are time-stamped, attributed and audited. | /isms/incidents |

### A.7 Physical controls (14)

| Control | Name | Type | How the app / organisation addresses it | Where |
|---|---|---|---|---|
| A.7.1 | Physical security perimeters | Organisational | Organisational (office premises). | — |
| A.7.2 | Physical entry | Organisational | Organisational. Onboarding/offboarding checklists include access-card issue and return tasks. | /onboarding/templates |
| A.7.3 | Securing offices, rooms and facilities | Organisational | Organisational. | — |
| A.7.4 | Physical security monitoring | Organisational | Organisational. | — |
| A.7.5 | Protecting against physical and environmental threats | Organisational | Organisational. | — |
| A.7.6 | Working in secure areas | Organisational | Organisational. | — |
| A.7.7 | Clear desk and clear screen | Software + organisation | Policy acknowledged by staff; the app enforces an idle session timeout (15 min) and no-store caching. | src/auth.ts |
| A.7.8 | Equipment siting and protection | Organisational | Organisational. | — |
| A.7.9 | Security of assets off-premises | Organisational | Organisational. | — |
| A.7.10 | Storage media | Organisational | Organisational. Uploaded files are stored encrypted; files are securely overwritten on deletion. | src/crypto.ts |
| A.7.11 | Supporting utilities | Organisational | Organisational. | — |
| A.7.12 | Cabling security | Organisational | Organisational. | — |
| A.7.13 | Equipment maintenance | Organisational | Organisational. | — |
| A.7.14 | Secure disposal or re-use of equipment | Software + organisation | Offboarding asset tasks (organisational). For data held by the app: SQLite secure_delete on, files overwritten before unlink, anonymisation of leavers. | src/retention.ts |

### A.8 Technological controls (34)

| Control | Name | Type | How the app / organisation addresses it | Where |
|---|---|---|---|---|
| A.8.1 | User endpoint devices | Software + organisation | Endpoint policy is acknowledged; the app limits endpoint exposure (session timeout, no persistent client storage, CSP, no inline scripts). Device management is organisational. | — |
| A.8.2 | Privileged access rights | Software | HR is the only privileged role; MFA is required for it; privileged actions are audited; segregation rules apply; role changes force sign-out and raise a mover event; at least one active HR account is always retained. | src/rbac.ts, src/auth.ts |
| A.8.3 | Information access restriction | Software | Per-route permissions plus row-level restriction: personal data only to the employee and HR; appraisals only to the employee, reviewing manager and HR; manager rating hidden until release; classification-based document access. | src/rbac.ts |
| A.8.4 | Access to source code | Organisational | Organisational (repository access). | — |
| A.8.5 | Secure authentication | Software | TOTP MFA (required for HR) with recovery codes; lockout after 5 failures for 15 min; generic error messages; per-IP rate limiting; session rotation at login; HttpOnly SameSite=Strict (Secure, __Host-) cookies; idle and absolute timeouts; server-side session revocation. | src/auth.ts |
| A.8.6 | Capacity management | Organisational | Organisational / deployment monitoring. | — |
| A.8.7 | Protection against malware | Software + organisation | Upload allow-list by extension and magic bytes, size cap, files never served inline (attachment + nosniff). Anti-malware scanning is deployment-level. | src/uploads.ts |
| A.8.8 | Management of technical vulnerabilities | Software + organisation | Minimal dependency set with lockfile (`npm audit` in README). The patching process is organisational; nonconformities are tracked in the register. | — |
| A.8.9 | Configuration management | Software | Security configuration is explicit and centralised (src/config.ts, .env): session, password, MFA and TLS settings; secure defaults; production refuses to start without keys. | src/config.ts |
| A.8.10 | Information deletion | Software | Retention rules with dry-run and execution; secure deletion (SQLite secure_delete, file overwrite); leaver anonymisation; each run audited. | /isms/retention |
| A.8.11 | Data masking | Software | Personal fields are hidden from users without need-to-know; audit logs record field names, never PII values; exports omit credentials and secrets. | src/audit.ts |
| A.8.12 | Data leakage prevention | Software + organisation | Exports restricted to HR and audited; downloads are attachments; CSV formula-injection guard; strict CSP and no third-party scripts. Endpoint DLP is organisational. | report exports |
| A.8.13 | Information backup | Organisational | Organisational / deployment: back up data/hr.sqlite and data/files, with the keys held separately (README). | — |
| A.8.14 | Redundancy of information processing facilities | Organisational | Organisational / deployment. | — |
| A.8.15 | Logging | Software | Append-only audit log of authentication, access denials, access to personal data, every create/update/delete, exports and configuration changes; DB triggers block UPDATE/DELETE; HMAC hash chain makes tampering detectable; viewer with filters, CSV export and verification. | /isms/audit-log, src/audit.ts |
| A.8.16 | Monitoring activities | Software + organisation | Audit-log filters surface failed logins, lockouts, denied access and exports; the ISMS dashboard shows KPIs. Alert routing / SIEM is organisational. | /isms/audit-log, /isms |
| A.8.17 | Clock synchronization | Software + organisation | All events are time-stamped in UTC from a single clock module; host NTP is a deployment task. | src/clock.ts |
| A.8.18 | Use of privileged utility programs | Organisational | Organisational. The app exposes no shell or admin utility; maintenance scripts (seed, verify-audit) run on the server only. | — |
| A.8.19 | Installation of software on operational systems | Organisational | Organisational / deployment. | — |
| A.8.20 | Networks security | Organisational | Organisational / deployment (firewall, segmentation). The app serves TLS or sits behind a TLS-terminating proxy. | — |
| A.8.21 | Security of network services | Organisational | Organisational / deployment. | — |
| A.8.22 | Segregation of networks | Organisational | Organisational / deployment. | — |
| A.8.23 | Web filtering | Not applicable | Not applicable to this application (endpoint / network control). | — |
| A.8.24 | Use of cryptography | Software | AES-256-GCM for personal fields and files at rest; scrypt for passwords; TOTP; HMAC-SHA-256 audit chain; TLS 1.2+ in transit; keys supplied via environment, separate from data; rotation procedure in README. | src/crypto.ts |
| A.8.25 | Secure development life cycle | Software + organisation | Typed code base, automated tests for security flows (npm test), this traceability document. The SDLC policy is organisational. | test/ |
| A.8.26 | Application security requirements | Software | Requirements captured in the traceability document; CSRF tokens, same-origin checks, CSP, secure headers, server-side validation, output escaping. | src/app.ts, src/views.ts |
| A.8.27 | Secure system architecture and engineering principles | Software | Deny by default, least privilege, defence in depth, fail closed, minimal dependencies, no secrets in code. | — |
| A.8.28 | Secure coding | Software | Parameterised SQL everywhere; auto-escaping HTML templates; strict input-validation helpers; no eval or inline script; generic error pages with reference IDs. | src/db.ts, src/views.ts, src/http.ts |
| A.8.29 | Security testing in development and acceptance | Software + organisation | Automated end-to-end tests cover authentication, RBAC, CSRF, audit chain, encryption and the main flows. Penetration testing is organisational. | test/flows.test.ts |
| A.8.30 | Outsourced development | Organisational | Organisational. | — |
| A.8.31 | Separation of development, test and production environments | Software + organisation | Separate DB and keys per environment via DATA_DIR/.env; production mode refuses auto-generated dev keys; only test data in the demo seed. | src/config.ts |
| A.8.32 | Change management | Software + organisation | Document and policy changes are versioned and approved; changes to retention, entitlements and roles are audited. Code change control is organisational (git / pull requests). | — |
| A.8.33 | Test information | Software | Seed data is fictional test data only; the README forbids loading real personal data into non-production. | src/seed.ts |
| A.8.34 | Protection of information systems during audit testing | Software + organisation | Auditors need only read-only views; no write access is required. Audit scheduling is organisational. | /isms/audits |

### Coverage summary

| Type | Annex A controls |
|---|---|
| Software | 25 |
| Software + organisation | 32 |
| Organisational | 35 |
| Not applicable | 1 |
| **Total** | **93** |

Clauses 4–10: 30 requirement groups — 8 Software, 21 Software + organisation, 1 Organisational.

## 4. Security feature index (where each software control lives)

| Capability | Implementation | Controls / clauses |
|---|---|---|
| Role-based access control, least privilege, deny-by-default | `src/rbac.ts`, `needPerm()` on every route, row-level checks (own record / direct reports / classification) | A.5.15, A.5.18, A.8.2, A.8.3; 5.3 |
| Segregation of duties | Author ≠ approver (documents); requester ≠ approver (leave, regularisation); HR cannot self-calibrate / self-review access / change own role / revoke own access; owner ≠ verifier of corrective actions; managers cannot assess themselves | A.5.3 |
| MFA-ready authentication | TOTP (RFC 6238) enrolment with QR code, recovery codes (hashed), required for HR role (`MFA_REQUIRED_ROLES`), resettable by HR with audit | A.5.17, A.8.5 |
| Password policy | 12+ chars, 4 classes, common-password and name checks, history of 5, 90-day expiry, temporary passwords force change, scrypt hashing | A.5.17, A.8.5, A.8.24 |
| Session policy | Server-side sessions, random 256-bit IDs stored hashed, idle 15 min, absolute 8 h, rotation at login, revocation on password / role change / leaver, HttpOnly + SameSite=Strict + `__Host-` Secure cookie, user can end other sessions | A.8.5, A.7.7 |
| Brute-force defence | 5 failures → 15 min lock; per-IP rate limit; generic error messages; equal-time verification for unknown users | A.8.5 |
| Tamper-evident audit log | Append-only table (UPDATE/DELETE trigger-blocked), HMAC-SHA-256 hash chain, verification page + `npm run verify-audit`, filtered viewer and CSV export (itself audited); logs auth, denials, personal-data views, all changes, exports; never stores PII values | A.8.15, A.8.16, A.5.28; 9.1 |
| Encryption in transit | Native TLS (`TLS_KEY_FILE`/`TLS_CERT_FILE`, TLS ≥ 1.2) or TLS-terminating proxy with `TRUST_PROXY=1`; HSTS and Secure cookies when enabled; production warns if HTTP | A.5.14, A.8.24 |
| Encryption at rest | AES-256-GCM per personal-data field (phone, address, DOB, emergency contact), policy / certificate files encrypted with SHA-256 integrity hash; key in env, separate from data | A.8.24, A.5.34, A.8.11 |
| Data classification labels | Public / Internal / Confidential / Restricted on documents and every page; HR-only for Confidential / Restricted documents; field register | A.5.12, A.5.13 |
| Retention and secure deletion | Configurable schedule, dry-run, execution with SQLite `secure_delete`, file overwrite, leaver anonymisation, audited | A.5.33, A.8.10, A.7.14 |
| Access reviews | Campaign snapshot of all active accounts; keep / change / revoke with note; revoke disables account immediately; no self-review; completion record | A.5.18, A.8.2 |
| Joiner-mover-leaver | Onboarding template creates account + least-privilege tasks; each completed task records the date the work was actually done or access given (date compliance done / date access given, back-datable by HR but never future or before the checklist started, edits audited with old and new value) separately from the time of the click, as dated evidence of provisioning; mover event on role / manager / department / designation change (and forced sign-out on role change); offboarding template, automatic deactivation after last working day, immediate revoke, JML event confirmation; dormant-account and leaver-with-access checks | A.5.16, A.5.18, A.6.5; 8.1 |
| Checklist evidence dates | checklist_tasks.done_on (date work done / access given) beside completed_at (click time); HR-only Edit on every task whatever the task status or checklist state (pending / done / skipped, active / complete / cancelled; status in any direction, note or skip reason, date, assignee) with audit event checklist.task_edited {changes: old→new, who}; reopening clears the date (the old one stays in the audit entry) and reopens a finished checklist; non-HR assignees keep only Done on their own open tasks; audit event checklist.task_date_changed for date-only edits; shown in the task table and the personal-data export; migration adds the column with a backup, old rows read "not recorded" | A.5.16, A.5.18, A.6.5; 8.1, 7.5 |
| Background verification (BGV) | Classified Confidential; only the employee and HR can open it (a manager or colleague gets 403 and the attempt is audited as access.denied); the employee fills the form (identity, address, employment history, education, references), saves a draft, then submits with a consent and declaration recorded with version and timestamp; HR verifies every item (pending / verified / not verified, remarks, verification date, recommendation), can request corrections (employee edits again, resubmits), completes the BGV, can reopen it and can always edit; ID numbers are never stored in full, only the last four characters, shown masked and never in lists; entries and HR results are AES-256-GCM encrypted bound to the employee, attachments (pdf / png / jpg, size capped, content checked) use the encrypted file store; audit events bgv.viewed, bgv.queue_viewed, bgv.draft_saved, bgv.submitted, bgv.edited_by_hr, bgv.review_saved (status old to new), bgv.correction_requested, bgv.completed, bgv.reopened, bgv.file_added / viewed / removed, bgv.exported record what happened and who but never personal values or remarks; included in the personal-data export; retention rule (leavers, months after leaving) securely deletes record and attachments, and anonymisation does too; HR is offered, never forced, to mark the onboarding task BGV report done with a date | A.5.12, A.5.15, A.5.33, A.5.34, A.6.1, A.6.2, A.8.3, A.8.15, A.8.24 |
| Joining set-up sheets | Five access sheets (email, Unmaze app, Basecamp, Dropbox, system) kept per employee, independent of onboarding checklists, so existing staff can be recorded; each lists every current employee for HR, a manager's direct reports for a manager and only the person for an employee; only HR edits (others refused with 403, audited as access.denied); independent status and date access given, validated server-side (no future date, not before joining date; HR can back-date); sheets hold work-account details only and warn against passwords; the linked checklist task follows the sheet automatically one way (setup.status_synced) and the other way only on HR confirmation (setup.task_matched); setup.sheet_saved records fields changed (not values) and old and new status and date; BGV opens the BGV form and is never opened for a manager; included in the personal-data export; details of a leaver are cleared on anonymisation; a one-time, backup-first, non-destructive migration moved the old per-task sheets (setup.migrated) | A.5.3, A.5.16, A.5.18, A.8.2, A.8.9, A.8.15, A.7.9 |
| Joining set-up bulk Excel download and upload | HR only (manager, employee and anyone else refused with 403, audited as access.denied); the download is Confidential-labelled, work-account details only, BGV shown as a status only and never changed; text cells cannot start a formula; upload accepts .xlsx only (type, content, size and row caps), reads values and refuses formula cells, matches by employee code, validates every cell server-side (status, dates not future and not before joining, option lists, length, no password or one-time code), lists every skipped row or cell with its reason, previews every change before saving, saves only on HR confirmation in one transaction after a database backup, and the preview is held on the server (single use, 30 minutes, bound to the user); audit events setup.exported, setup.bulk_previewed, setup.bulk_imported, setup.bulk_failed and per-sheet setup.sheet_saved carry counts and old and new status and date, never detail values; checklist tasks change only on HR confirmation (setup.task_matched) | A.5.3, A.5.12, A.5.15, A.8.3, A.8.15, A.8.26 |
| Training Excel download and upload (competence evidence) | HR only (training.manage; managers and employees refused with 403); Confidential-labelled download with live-formula summary; .xlsx only with type, content, size and row caps; formula cells never evaluated and text cannot start a formula; employees matched by code, leavers and unknown codes skipped; every cell validated server-side (choices, dates, completion rules, scores, length, no password or one-time code) and every skip listed with its reason; preview of every addition and change before saving; saved only on HR confirmation after a database backup in one transaction; preview single-use, 30 minutes, bound to the user; certificates issued exactly as on the training page and skill levels never changed; audit events training.exported, training.bulk_previewed, training.bulk_imported, training.bulk_failed and per-record entries with old and new values of non-sensitive fields only | A.6.3, A.5.12, A.5.15, A.8.3, A.8.15, A.8.26; 7.2, 7.3 |
| Client operations (OPS): client master, weekly tracker, MSME, access matrices, MFA | Managers and HR only (employees refused with 403, audited as access.denied); Confidential pages; access matrix, MFA and client changes audited with old and new values, weekly notes and remarks never written to the audit log; access still held on exited clients or by leavers is listed for removal; a leaver's access and MFA rows are deleted on anonymisation or removal; workbook import backs up the database first and logs counts only | A.5.15, A.5.18, A.8.2, A.8.3, A.8.5, A.8.15 |
| Skill matrix: employee picker, Excel download and upload | Picker and download: HR sees everyone, a manager only their direct reports, others are refused (403, audited as access.denied); nobody downloads or assesses their own row. Upload is HR only: preview first, nothing saved until confirmed, the apply step re-validates every cell server-side (current employee, not the uploader, existing skill, level 0 to 4) so a forged form cannot write anything else; file type and content are checked; text cells cannot start a formula; the workbook states its Confidential classification; audit events skills.exported, skills.import_previewed and skills.imported record counts only, no names or ratings | A.5.3, A.5.12, A.5.15, A.8.3, A.8.15, A.8.26 |
| Directory Excel download | HR: everyone; a manager: only their direct reports (leavers never); an employee without a team is refused; exports the directory as currently filtered; work details only (the Internal-classified fields), never phone, address, date of birth or emergency contact; the workbook states its classification and handling; text cells cannot start a formula; audit event directory.exported records row count, scope (all / team) and which filters were used, not names or search text | A.5.12, A.5.13, A.5.14, A.8.3, A.8.15 |
| Policy acknowledgement | Per person per version; tracker; dashboard alert; joiner task; ISMS dashboard KPI | A.5.1, A.5.10, A.6.3; 5.2, 7.3 |
| Security awareness training records | Sessions, attendees, trainer, attendance, completion, score, numbered certificates (printable) and optional uploaded certificate files | A.6.3; 7.2, 7.3 |
| Incident & nonconformity register + corrective actions | Any employee can report; HR triage; closure gates; verification of effectiveness | A.5.24–A.5.27, A.6.8; 10.2 |
| Document control with version history | One engine for HR policies and ISMS documents: versions, effective dates, approval, file hash, review dates, acknowledgement | A.5.37; 7.5 |
| Internal audit, management review, risk register, SoA | Registers with gating rules described in section 2 | 9.2, 9.3, 6.1.2, 6.1.3 |
| Secure coding controls | Parameterised SQL only; auto-escaping templates; CSRF tokens + Origin check; CSP without inline script / style; upload allow-list + magic bytes; attachments only; security headers; generic errors with reference IDs | A.8.26, A.8.28, A.8.7 |
| Test data only | Seed is fictional; README forbids real personal data in non-production | A.8.33 |

## 5. Organisational items (not software) the ISMS owner must cover

The application cannot satisfy these; evidence must come from outside it. Each is flagged in the SoA page and below.

**Clauses**

- **4.1 Understanding the organisation and its context** — organisation must supply: the substance of the context, parties, scope and its approval.
- **4.2 Understanding the needs and expectations of interested parties** — organisation must supply: the substance of the context, parties, scope and its approval.
- **4.3 Determining the scope of the ISMS** — organisation must supply: the substance of the context, parties, scope and its approval.
- **4.4 Information security management system** — organisation must supply: the substance of the context, parties, scope and its approval.
- **5.1 Leadership and commitment** — organisation must supply: leadership behaviour, appointments and approval of policy / roles.
- **5.2 Policy** — organisation must supply: leadership behaviour, appointments and approval of policy / roles.
- **5.3 Organisational roles, responsibilities and authorities** — organisation must supply: leadership behaviour, appointments and approval of policy / roles.
- **6.1.1 Actions to address risks and opportunities — general** — organisation must supply: risk criteria, acceptance levels, decisions and the people who assess risk.
- **6.1.2 Information security risk assessment** — organisation must supply: risk criteria, acceptance levels, decisions and the people who assess risk.
- **6.1.3 Information security risk treatment** — organisation must supply: risk criteria, acceptance levels, decisions and the people who assess risk.
- **6.2 Information security objectives and planning to achieve them** — organisation must supply: risk criteria, acceptance levels, decisions and the people who assess risk.
- **6.3 Planning of changes (2024 amendment)** — organisation must supply: risk criteria, acceptance levels, decisions and the people who assess risk.
- **7.1 Resources** — entirely organisational.
- **7.4 Communication** — organisation must supply: the actual communications, resources and the content of controlled documents.
- **7.5.3 Control of documented information** — organisation must supply: the actual communications, resources and the content of controlled documents.
- **8.1 Operational planning and control** — organisation must supply: outsourced-process control and carrying out the operational processes.
- **8.2 Information security risk assessment (operation)** — organisation must supply: outsourced-process control and carrying out the operational processes.
- **8.3 Information security risk treatment (operation)** — organisation must supply: outsourced-process control and carrying out the operational processes.
- **9.2.1 Internal audit — general** — organisation must supply: auditor selection / independence and the management meeting itself.
- **9.2.2 Internal audit programme** — organisation must supply: auditor selection / independence and the management meeting itself.
- **9.3.1 Management review — general** — organisation must supply: auditor selection / independence and the management meeting itself.
- **10.1 Continual improvement** — organisation must supply: the improvement culture and decisions.

**Annex A controls that are organisational or physical (no software function):** A.5.5, A.5.6, A.5.7, A.5.8, A.5.19, A.5.20, A.5.21, A.5.22, A.5.23, A.5.29, A.5.30, A.5.32, A.6.4, A.7.1, A.7.2, A.7.3, A.7.4, A.7.5, A.7.6, A.7.8, A.7.9, A.7.10, A.7.11, A.7.12, A.7.13, A.8.4, A.8.6, A.8.13, A.8.14, A.8.18, A.8.19, A.8.20, A.8.21, A.8.22, A.8.30.

**Annex A controls where software supports but people / process must also act:** A.5.1, A.5.2, A.5.4, A.5.9, A.5.10, A.5.11, A.5.14, A.5.24, A.5.26, A.5.28, A.5.31, A.5.34, A.5.35, A.5.37, A.6.1, A.6.2, A.6.5, A.6.6, A.6.7, A.7.7, A.7.14, A.8.1, A.8.7, A.8.8, A.8.12, A.8.16, A.8.17, A.8.25, A.8.29, A.8.31, A.8.32, A.8.34.

**Examples of things only the organisation can do:** write and approve policy wording; set risk acceptance criteria; confirm statutory retention periods with Legal; screen candidates; hold supplier agreements; run physical security; back up and restore the data directory and keys; patch hosts; configure firewalls / TLS certificates; centralise logs or alert on them; keep the audit-log head hash somewhere the app cannot write; choose independent internal auditors; conduct the management meeting.

## 6. Evidence an auditor can pull from the app

| Evidence | Where | Clause / control |
|---|---|---|
| Who did what, when (including failed logins and denied access) | ISMS ▸ Audit log (filter, CSV export) | A.8.15, A.8.16 |
| Proof the log has not been altered | Audit log ▸ chain verification, `npm run verify-audit` | A.8.15, A.5.28 |
| Who has acknowledged which version of which policy | Document page ▸ acknowledgement tracker | 5.2, 7.3, A.5.1 |
| Training delivered, attendees, completion, certificates | Training ▸ session | 7.2, 7.3, A.6.3 |
| Competence gaps | Skills ▸ Matrix / Gap analysis | 7.2 |
| Periodic confirmation that access is appropriate | Access reviews | A.5.18 |
| Joiner / mover / leaver actions and confirmations | JML; onboarding / offboarding cases | A.5.16, A.5.18, A.6.5 |
| Risk assessment and treatment | Risk register; Statement of Applicability | 6.1.2, 6.1.3 |
| Incidents, nonconformities and effectiveness checks | Incident register; corrective actions | 10.2 |
| Internal audit programme and results | Internal audits | 9.2 |
| Management review inputs, decisions, KPI snapshot | Management review | 9.3 |
| Version history and approvals of controlled documents | Document pages | 7.5 |
| Records disposed of under the retention schedule | Retention & deletion; audit log `retention.run` | A.5.33, A.8.10 |

## 7. Known limitations and assumptions

- HR users carry both HR and ISMS-administration permissions (the brief specified three roles). Independence is partly compensated by segregation rules and the tamper-evident log, but a larger organisation should add a separate ISMS / security role and external log anchoring.
- TOTP codes are accepted within a ±30 s window and are not single-use-tracked (no replay cache); acceptable for an internal tool behind TLS, to be tightened for high-risk use.
- Encryption at rest is field-level and file-level inside the application. The SQLite database file itself (appraisals, leave, etc.) relies on host disk encryption (BitLocker / LUKS / cloud volume encryption) — an organisational / deployment control.
- Keys (`DATA_KEY`, `AUDIT_KEY`) come from environment variables. Production requires them; rotation procedure is documented in the README but there is no built-in key-rotation job.
- Retention periods and SoA statuses for organisational controls are placeholders and must be confirmed by Legal / the ISMS owner.
- No e-mail or chat notifications are sent (to avoid transmitting personal data to external services in the demo); alerts appear on the dashboard.
- Single-node SQLite deployment; availability and back-up are deployment concerns (A.8.13, A.8.14).
- The 2024 amendment of ISO/IEC 27001:2022 (climate-change considerations in 4.1 / 4.2, new 6.3 planning of changes) is reflected only for 6.3 and the context registers.

---
Regenerate with `npm run docs:trace`. The Annex A wording follows the control names of ISO/IEC 27001:2022; consult the standard itself for the authoritative text.
