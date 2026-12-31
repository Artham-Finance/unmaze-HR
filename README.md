# Artham HR App

> This app lives in its own folder (`Documents\Artham HR App`) and its own git repository, separate from the Akshayam finance code. Run it with `npm install` then `npm start`.

An HR web app for **Urban Habitat Private Limited** (advisory firm, ISO/IEC 27001:2022 certified) for three roles — **Employees, Managers and HR** — with ISMS (clauses 4–10) and Annex A controls built into the software.

> **Two kinds of data.** A fresh install (`npm run reset`) loads a fictional demo (`@urbanhabitat.test`, demo password in `src/seed.ts`) used by the tests. This installation has since been loaded with the company's real employee data (see *Company data* below), so treat `data/` as confidential personal data and never commit it.

## Quick start

Requires **Node.js ≥ 22.13** (uses the built-in `node:sqlite`; developed on Node 24). No database server to install.

```powershell
npm install
npm run reset      # creates data/hr.sqlite and loads the fictional seed data
npm start          # http://localhost:3000
```

Other scripts:

| Command | What it does |
|---|---|
| `npm test` | 39 end-to-end tests on a throw-away database (auth, RBAC, every module, audit chain, encryption) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run totp -- <email>` | Prints the current 6-digit code for a seeded HR user (demo only) |
| `npm run verify-audit` | Re-computes the audit-log hash chain and reports tampering |
| `npm run docs:trace` | Regenerates `docs/ISO27001-traceability.md` from the Annex A data in `src/isms/annexA.ts` |
| `npm run dev` | Start with file watching |

## Company data (current state of this installation)

> **Update, 10 Dec 2026:** the people loaded from the workbook were removed again (`npm run remove:employees -- --keep <email>`, backup in `data/backups`). The directory now holds only the signed-in HR user; people are added with *Directory ▸ Add employees from Excel*. Company-level records (clients, job descriptions, training sessions and plan, appraisal cycles and format, ISMS records, policies, org chart versions) were kept. The paragraphs below describe the original import.

This installation holds the company's real employee data, loaded from the "Employee Database" workbook, and the demo people are gone.

- **Loaded by:** `npm run import:employees -- "<workbook.xlsx>" [--dry-run]`. It backs the database up to `data/backups/` first, removes the demo employees and what hangs off them, then loads every sheet. Person-specific rules (name aliases between sheets, partner roles, known e-mails) are in the git-ignored `data/import-config.json`; no names are stored in the source code.
- **Never commit `data/`.** It is git-ignored and holds personal data, the keys and the backups.
- **`npm run reset` refuses to run** on this database (it would wipe the real data). `--force` overrides it; there is no automatic backup in that case.
- **E-mails:** the workbook has none, so staff have placeholder logins (`name@pending.invalid`) and an unknown password. HR can set them one at a time (Directory ▸ the person ▸ *Edit name and work email*) or in bulk with `npm run import:emails -- "<workbook.xlsx>" [--dry-run]`. A changed email signs that person out and is audited. Afterwards use *Reset password* on each person to issue a temporary password.
- **Roles:** HR = Krithika and Aparna (partners); Muthu and the Delivery Heads are Managers; everyone else Employee.
- **Inferred, please confirm:** teams (Venus / Falcon, from the clients each person is assigned to), reporting lines (members report to their team's Delivery Head, Delivery Heads and IT to Krithika, partners to Muthu), joining dates of partners (not in the workbook), and 2026 leave entitlements (the app's default CL 12 / SL 8 / PL 15).

### Org chart version history

The Org chart page shows the live chart (from reporting lines) and, under it, a **Revision history** like the company's Org Chart deck: Version, Date, Author, Approved by, Change details. HR publishes a new version (V3, V4 …) with a different person as approver; each published version stores a snapshot of the chart, can be viewed later, and shows the changes since the previous version (joined, left, reporting line, designation, team). V1 (10 Oct 2025) and V2 (01 Jul 2026) were recorded from the company's PowerPoint files: each keeps the issued deck (downloadable) and its chart picture, shown under **Details**; the newest version shows **View chart**. Earlier versions are recorded with `npm run org:add-version` (`--file`, `--image`, `--snapshot`).

### Date the work was done (onboarding evidence)

When a checklist task is marked done, HR also records the date the work was actually done: *Date compliance done* (Compliance tasks, e.g. BGV report), *Date access given* (Access tasks, e.g. Email, Basecamp, Dropbox) or *Date completed* (the rest). It defaults to today; HR can back-date it, but not into the future or before the checklist started. Other people's clicks are dated today. The date is stored on the task (`done_on`) apart from the time of the click (`completed_at`), shown in the checklist's task table and included in the personal-data export. HR can correct it later (*Save date* on a completed task); each change is audited as `checklist.task_date_changed` with the old and new value. **HR can edit any task, always** (*Edit* on every row, whatever the task's status and the checklist's state, including cancelled checklists, which are clearly marked): change the status in any direction (pending, done, skipped), the note or skip reason, the date and the assignee. Reopening a task (back to Pending) clears its date and who/when completed it; the old values stay in the audit entry `checklist.task_edited` (old and new value of every changed field, and who). Reopening a task on a completed checklist reopens the checklist; closing the last required task completes it; a cancelled checklist stays cancelled. Skipping needs a reason. Assignees who are not HR keep only *Done* on their own open tasks and see no controls on done or skipped rows. Tasks completed before this existed show "not recorded" until HR fills them in. Existing databases are migrated on start-up: the column is added and a backup is written to `data/backups` first.

### Checklists started by mistake

On a checklist page HR can use *Cancel this checklist* (reason required, audited as `checklist.cancelled`). The employee record is not changed, and the Exits tracker, task lists and counts ignore cancelled checklists. From the command line: `npm run cancel:checklist -- --list` then `--case <id> --reason "…"`.

### Background verification (BGV)

The form follows the company's *Background Verification Report* (identity, address, employment history, education, references, final recommendation). **Employees** open *Onboarding & tasks* (the *My background verification* box), fill their own form (identity document type and the **last four characters** of its number, address and proof, employment history, education, two references), save a draft, then submit it with the consent and declaration. **HR** uses the BGV box and BGV column on *Onboarding & tasks* for the queue (status per employee), verifies each item (Pending / Verified / Not verified, remarks, date of verification, recommendation), can ask the employee for a correction (a message, then the employee edits and resubmits), completes the BGV, and can always edit. **Managers see nothing** (they get a refusal that is logged).

- Classified **Confidential**. Entries and HR results are encrypted at rest; full ID numbers are never stored or shown, lists never show identifiers; supporting documents (pdf, png, jpg, size limited) use the encrypted file store.
- The audit log records every view, save, submission, verification, correction, completion, document and export, with statuses old to new, but **never** the personal values or remarks.
- The onboarding task *BGV report* shows the BGV status and a link (to HR and the employee only). When HR completes the BGV, HR is offered *Mark this task done* with a date; nothing is marked automatically.
- Included in the personal-data export, and in retention: a rule deletes the BGV record and attachments some months after the person leaves (24 is a placeholder, change it under ISMS retention after Legal confirms), and anonymising a leaver deletes them too.
- The consent wording (in `src/routes/bgv.ts`) is a draft: have Legal or HR approve it before use.

### Joining set-up sheets

Six joining items have an input sheet: **BGV** (opens the BGV form), **Email access**, **Unmaze app access**, **Basecamp access**, **Dropbox access** and **System access**. The five access sheets are kept **per employee** (table `employee_setup`), independent of onboarding checklists, so they work for existing staff and new joiners alike.

- **Lists:** each sheet's page (`/onboarding/sheets/<item>`) lists every current employee for HR, a manager's direct reports (and themselves) for a manager, and only themselves for an employee: *Employee, Joining date (the checklist's anchor date if there is one, otherwise the date of joining), Status, Date access given, Recorded*, and an Open / View sheet link.
- **Filling in:** HR opens any person's sheet and records the account details, an independent **status** (not recorded / pending / done / not applicable) and the **date access was given**. The date cannot be in the future or before the employee's joining date; HR can back-date and change it at any time. Everyone else can only view (employee, manager, task assignee). Sheets hold work-account details only: never passwords or one-time codes.
- **Fields:** each sheet shows the employee code, name, joining date and BGV status (Done / Pending / Not recorded / Not applicable) for reference. *Email access:* email address created (picked from the employee directory), two-step verification (Yes / No), remarks. *Unmaze, Basecamp and Dropbox:* email request date, date access given, account (starts as the work email) and remarks, plus role level 1 to 6 (Unmaze), and clients picked from the client master (all three) and Restricted / Admin (Dropbox). *System access:* status, configuration date, remarks.
- **Printed BGV report:** once a BGV form is filled, HR gets a printer icon on the BGV page (and in the BGV list once submitted). It opens the report laid out as the company template, with **Print / Save as PDF**. It prints no ID numbers, address or phone numbers, is marked *Draft* until the BGV is completed, and leaves the signature to be signed by hand.
- **Picker:** Onboarding & tasks has an employee picker (HR: everyone; a manager: their reports) showing the person's six sheets with status, date and a summary, whether or not they have a checklist. The same table is on the employee profile and in the personal-data export (`joining_setup_sheets`).
- **Checklist link:** when the person has an onboarding checklist, its matching task is linked to the same sheet (the old `/onboarding/tasks/<id>/sheet` link opens it). A task action (done, reopened, skipped, date edited) updates the sheet automatically; a sheet change is *offered* to HR on the sheet page ("Make the task match this sheet") and applied only when HR confirms, so the two never disagree and nothing changes silently. Cancelled checklists are not linked.
- **Audit:** `setup.sheet_saved` lists the fields changed (not their values) and the old and new status and date; `setup.status_synced` (task to sheet) and `setup.task_matched` (sheet to task) record the other direction.
- **Migration:** on start-up, any sheet in the old per-task table (`setup_sheets`) is moved onto the per-employee table after a database backup (`data/backups/hr-before-setup-sheets-migration-...`), keeping its details and taking its status and date from its own task; nothing is deleted or invented and checklists and tasks are never touched. It does nothing when there is nothing to move.
- **Bulk Excel (HR only):** on Onboarding & tasks, **Download template / current data (Excel)** and **Upload Excel** (and a per-sheet download on each access sheet's list). The workbook has one row per current employee (code, name and joining date for reference, BGV *status* for reference only, never BGV content) and, for each of the five items, Status (drop-down), Date access given (dd-mmm-yyyy) and every detail field the sheet holds, with the same labels; it is pre-filled with what is saved, the header row is frozen, the **Summary** sheet's counts are live formulas, and an **About** sheet explains the columns, allowed values and the Confidential classification.
  Upload: match by employee code; unknown codes, leavers and inactive staff, duplicate rows, invalid statuses, bad or future dates or dates before joining, over-length text, formula cells, options that are not allowed, a saved sheet set back to *Not recorded*, and anything that looks like a password or one-time code (also refused on the sheet page) are skipped and listed with the row, cell and reason (an item with a problem is skipped as a whole for that person). A blank cell leaves the saved value as it is. *Done* needs a date unless HR ticks the option to record it as "not recorded". The preview lists every change (old to new) and every skip with counts and saves nothing; **Confirm** takes a database backup (`data/backups/hr-before-setup-upload-...`), saves everything in one transaction (a failed save changes nothing) and writes audit events: one `setup.bulk_imported` with counts, and one `setup.sheet_saved` per sheet with old and new status and date (source excel_upload), never the detail values. The preview is held on the server for 30 minutes and works for one confirm by the person who made it. Checklist tasks are never changed silently: the preview shows how many would be out of step, and a separate tick brings them in line (`setup.task_matched`); otherwise each sheet page still offers "Make the task match this sheet". HR or an administrator can roll back by restoring the backup on request.

### Training: Excel download and upload (HR only)

On the **Training** page, **Download template / current data (Excel)** and **Upload Excel**. Load all past training in one go, or edit what is saved.

- **Workbook layout.** *Training sessions* (one row per training: Training reference, Title, Category, Date, Duration, Trainer, Trainer type, Mode, Mandatory, Status, Description; grey reference columns count attendees and completions with live formulas) and *Attendance* (one row per training and employee: Training reference, Employee code, Attendance, Completion, Score, Completed on, Feedback status; grey reference columns for title, name and the system-issued certificate number). A *Summary* sheet (counts, completion rate, average score, hours and sessions by category, all live formulas) and an *About* sheet (columns, allowed values, what is and is not in the file, Confidential classification). Drop-downs for the fixed-choice columns, dates as dd-mmm-yyyy, frozen header, text starting with = + - or @ is neutralised on download (and restored on upload).
- **Keys.** The app has no natural key besides its own training number, so a saved session is **TR-<number>** (as downloaded) and an employee is matched by employee code. A **new** training takes any label you choose (for example NEW-ISMS-2025) in Training reference, used again on the Attendance sheet. A new row whose title and date match a saved session is treated as that session, so uploading the same file twice never duplicates anything.
- **Rules.** .xlsx only, 5 MB, 1,000 session rows and 5,000 attendance rows. Skipped and listed with row and reason: unknown training references or employee codes, leavers and inactive staff, duplicate rows (the first is kept), invalid choices, bad dates, a *completed* session dated in the future (a *planned* one may be), completion without attendance "attended", completion dates in the future or before the session date, scores outside 0–100, over-length text, formula cells (never evaluated), and text that looks like a password or one-time code. A new training needs Title, Category, Date and Trainer; defaults are Internal, In person, 1 hour, not mandatory, completed if the date has passed. A blank cell leaves the saved value as it is; to clear something use the training page.
- **Preview and save.** The preview lists every addition and change (old to new) and every skip; nothing is saved until HR confirms. Confirm takes a database backup (`data/backups/hr-before-training-upload-...`) and saves everything in one transaction, so a failed save changes nothing. The preview is held on the server for 30 minutes and works once, for the person who made it.
- **What it feeds.** The same tables as entering training by hand: the dashboard's mandatory-training reminders, the team compliance matrix, the security-awareness KPI (category *Security Awareness*, completed, last 12 months), a person's completed-training count, the Training feedback page (the Feedback status column) and the HR tracker counts. Setting an attendee *completed* (when they were not) issues the same numbered certificate as the page does and clears it again if completion is taken back; records that are already completed are never given a certificate number by an upload that does not change them. **Not changed:** uploaded certificate files, feedback form responses and ratings, the training plan, and **skill levels** (the app never changes those from training, by hand or by upload).
- **Audit.** `training.exported`, `training.bulk_previewed`, `training.bulk_imported` (counts and backup file name), `training.bulk_failed`, and per record `training.created`, `training.updated` and `training.record_updated` with `source: excel_upload` and old and new values of the non-sensitive fields only (status, category, date, mode, attendance, completion, completion date); titles, trainers, descriptions, scores and feedback text are never logged.

### Directory Excel download

HR sees **Download Excel** on the Employee directory (everyone); a manager sees **Download my team's list (Excel)** (their direct reports only, never leavers). The workbook holds what is on screen (same search, department, location and *Including leavers* filters): code, name, work email, designation, department, location, employment type, joining and last working day, reports to, role and status. Personal data (phone, address, date of birth, emergency contact) is never included. Each download is recorded in the audit log (row count and filters, not names).

### Skill matrix: employee picker and Excel

On **Skills**, HR (everyone) and managers (their direct reports) have an employee picker that shows one person's skills: required level for their designation, self rating, assessed level, effective level and gap, with a button to assess them. **Download Excel** gives the matrix (HR: everyone except themselves; a manager: their direct reports): an *Assessed levels* sheet with one row per person and one column per skill, plus reference sheets for self ratings and required levels, and an About sheet (classification Confidential, scale, handling). **Upload Excel** is HR only: the file is read, a preview lists every level that would change and every row or cell skipped (unknown code, own row, level outside 0 to 4), and nothing is saved until HR confirms. Blank cells leave a level as it is; uploaded levels are recorded as assessed levels by the uploader, and the apply step checks everything again (the form is not trusted). Audit events `skills.exported`, `skills.import_previewed` and `skills.imported` carry counts only, never names or ratings.

### Adding people from Excel

Directory ▸ *Add employees from Excel*: download the template, fill one row per new person (up to 100), upload, check the preview, confirm. Only valid rows are created (each with a one-time temporary password shown once); the HR role cannot be granted in bulk. Optionally starts an onboarding checklist for each person.

### Performance appraisal format

Appraisals follow the company's *Performance Assessment Format* (one sheet per designation: Delivery Head, Project Lead, Sr. Associate, Associate). When HR launches a cycle, each person gets the parameters for their designation (parameter, expectation, measurement). They rate themselves, the manager rates them (**Needs Improvement / Meet Expectations / Exceeded Expectations / Superior Performance**, with comments; the fourth level comes from the completed Performance Documents) and gives the overall assessment; HR then calibrates and releases. The employer ratings and comments stay hidden from the employee until HR closes the cycle. Designations with no sheet (Trainee, Consultant, Senior Software Engineer, partners) get a simple overall rating and comments.

- A completed Performance Document (one employee, one year) is loaded with `npm run import:appraisal -- "<workbook.xlsx>" [--dry-run]`: it fills that person's appraisal for the period named in the sheet (backs the database up first).
- HR can read the format at *Appraisals ▸ Assessment format by designation*.
- To change it, edit the workbook and run `npm run build:appraisal-format -- "<workbook.xlsx>"` then `npm run apply:appraisal-format`. Appraisals already launched keep the parameters they started with.

### Where each workbook sheet lives

HR ▸ *HR record checklist* shows the same mapping with live record counts.

| Workbook sheet | App module |
|---|---|
| Master Checklist | HR records ▸ HR record checklist |
| Emp List | Directory (profile + "Employee file" card) |
| BGV Check status, NDA Status | HR records ▸ Employee file compliance |
| Emp Induction Checklist | Onboarding & tasks (completed induction cases) |
| Exit Checklist status, Exit Interview Analysis | HR records ▸ Exits (offboarding cases + analysis) |
| Recruitment Tracker, System access - new, System Access (hidden) | Clients & staffing (teams, assignments, access levels), tool access on each profile |
| Training Tracker, Training Assessment Tracker | Training (sessions, attendance, scores) and the training plan |
| Emp training feedback tracker, Form Responses 1 | Training feedback |
| Perf Assessment Tracker | Appraisals (cycle FY 2025-26; the workbook records "Completed" only, no ratings) |
| Skill matrix | Skills (Proficient = level 3, Non-proficient = level 1) |
| Disciplinary tracker, List of absconding emp | HR records ▸ Conduct records |
| IT Escalation Matrix | Information security ▸ IT escalation matrix |
| Job Description | HR records ▸ Job descriptions |

## Client operations (OPS tab)

The app has two entry tabs: **Human Resources (HR)** and **Client Operations (OPS)**. OPS is open to managers and HR only and holds
the weekly meeting tracker (one client at a time in tabs, stored week by week), the client master (with MSME details), the client onboarding
checklist, clients & staffing, access matrices (Unmaze App, Basecamp, Dropbox, with the date each access was given; recorded by picking the client and employee, shown per
person on the three matching joining set-up sheets, and updated for everyone at once by Excel download and upload; until another date is entered, access is shown as given on the joining date; the people named in the client master are given Unmaze Level 6
(partner, delivery head), 5 (project lead) or 4 (project support) with Basecamp and Dropbox, filled once at start-up and pre-filled on the record form), MFA status, the client exit form, and an overview that flags
access still held on exited clients or by leavers. The employee directory and the client master can be opened from both tabs.

**Client master** holds, per client: name, Unmaze URL, partner in charge, team, delivery head (filled in from the team), project lead,
project support 1 and 2 (picked from the employee directory; these six are shown, filled in, at the top of the weekly meeting),
category (A/B/C), type of services, monthly fees, mandate start date, and MSME details (MSME yes/no, number, type of enterprise, certificate
copy, registered name). A group client can have several registered entities; entries that could not be matched to a client with certainty
are listed on the page to be matched. The drop-down choices are edited on that page. **Download Excel** gives those columns plus a "Fees summary" sheet with live
totals; **Bulk upload from Excel** matches clients by name, previews every change, keeps saved values where a cell is blank, and takes a
database backup before saving.

The week is chosen from a list; from 2027 weeks are numbered (ISO: Week 1 of 2027 starts 4 January). The **date of the meeting** is entered
on that page, one date per week for all clients.

**TEAM - Weekly meeting** (the client-wise tracker is now called **NEXT GEN - Weekly meeting**): minutes per team per week, with date, time,
chair, recorder, attendance, agenda, discussion, action items with owner and due date, other matters and the next date. Open actions carry forward
to later weeks until marked done or dropped. Printing a week with nothing saved gives the empty format to write on.

**Weekly meeting printouts:** the printer buttons on the weekly meeting page give the saved entries for the chosen week, for one client or for all
clients (with a list of those with no entry), to print or save as PDF.

**Client onboarding** is a per-client checklist (engagement letter shared, signed, and covering scope, fee and NDA; more items can be added)
with comments, sign-off and a printout. **Client exit** has its own checklist and lists every employee who still has access to the client
in the access matrices, client staffing and joining set-up sheets. Ticking a line as removed updates those records only, so remove the access
in the system itself first. The exit can be signed off (which marks the client exited) only when nothing is left.

**Sign-in access is optional** when HR adds employees (one at a time or from Excel). Unticked, the record is created with no password, so the person
cannot sign in; **Give sign-in access** on their page issues a temporary password later.

**Clients & staffing:** managers and HR pick an employee from the directory to set their Unmaze level or assignment on a client.

Load or refresh it from the "Client Operations - Database" workbook (a database backup is written first; re-running replaces app edits
with what the workbook says):

```bash
npm run import:ops -- "C:/path/Client Operations - Database.xlsx"
```

Names in the workbook that differ from the app (nicknames, short client names) go in `data/ops-aliases.json` (not in git):
`{"clients": {"Short": "Name in app"}, "people": {"Nickname": "First Last"}}`.

## Modules

| Module | Employee | Manager | HR |
|---|---|---|---|
| **Leave** — types, balances, holiday calendar, apply / approve / reject / cancel | apply, own balances | + approve direct reports | + all requests, balances, leave types, holidays |
| **Attendance** — check-in/out, regularisation, monthly view | own | + approve team regularisations | + everyone, corrections |
| **Onboarding / offboarding** — templates, per-joiner tasks, owners, due dates | own tasks | tasks assigned to them | templates, cases, all tasks |
| **Background verification** — self-service form, HR verification, correction loop | own form only | nothing | queue, verify, correct, complete, always edit |
| **Directory** — profiles, search/filter, reporting line | view (personal data hidden) | view | create/edit, personal data (access logged), DSAR export |
| **Org chart** — generated from reporting lines | ✔ | ✔ | ✔ |
| **Appraisals** — cycles, self-review, manager review, HR calibration, history | self | + review reports | cycles, calibration (cannot calibrate self) |
| **HR policies** — upload, versions, effective dates, acknowledgement tracking | read, acknowledge | read, acknowledge | author, approve (different person), track |
| **Training** — sessions, attendees, trainer, completion, certificates | own records | team records | manage sessions, attendance, certificates |
| **Skill matrix** — proficiency per skill, role gap view | self-rate | + assess reports, team gaps | all, role requirements |
| **ISMS** | report incidents, read controlled documents | same | dashboard/KPIs, context & objectives, risk register, Statement of Applicability, incidents, corrective actions, internal audits, management reviews, access reviews, JML, retention, audit-log viewer, controlled ISMS documents |

Permissions are enforced on the server (`src/rbac.ts` + row-level checks in each route); hiding a menu item is never the only control. Denied attempts are written to the audit log.

## Security features

- **Auth:** scrypt password hashing; policy of 12+ characters, 4 character classes, common-password and name checks, history of 5, 90-day expiry; temporary passwords force a change; lockout after 5 failures (15 min) and per-IP rate limiting; generic login errors.
- **MFA (OTP): currently switched off** (`MFA_ENABLED=0`, the default): no code prompt, and the enrolment pages and MFA dashboard figures are hidden. The code is kept; set `MFA_ENABLED=1` in `.env` and restart to bring back TOTP (RFC 6238) with recovery codes, QR enrolment at *Account*, and mandatory use for HR (`MFA_REQUIRED_ROLES`). Until then, ISO control A.8.5 relies on the password policy, lockout and session controls alone; record this as an accepted temporary exception.
- **Sessions:** server-side, id stored hashed, 15 min idle / 8 h absolute timeout, rotated at login; HttpOnly + SameSite=Strict cookie (`__Host-` over HTTPS).
- **Request safety:** CSRF token plus Origin / `Sec-Fetch-Site` checks, strict CSP (no inline script/style), HSTS over HTTPS, auto-escaped templates, parameterised SQL only.
- **Audit log:** append-only (DB triggers block UPDATE/DELETE), each row HMAC-chained to the previous; `npm run verify-audit` and the ISMS dashboard detect tampering. Details never contain personal-data values.
- **Encryption:** AES-256-GCM for phone, address, date of birth, emergency contact and every stored file (with SHA-256 integrity check). TLS in transit (see below).
- **Classification & retention:** Public / Internal / Confidential / Restricted labels (Confidential and Restricted documents are HR-only); retention rules with dry-run, secure deletion and leaver anonymisation.
- **Segregation of duties:** requester ≠ approver, author ≠ approver, HR cannot calibrate themselves, review or revoke their own access, or change their own role; corrective-action owner ≠ verifier.

Clause-by-clause and control-by-control mapping: **[docs/ISO27001-traceability.md](docs/ISO27001-traceability.md)** (ISMS clauses 4–10, all 93 Annex A controls, which are satisfied by software, partly by software, or are organisational/physical and not something software can satisfy).

## Configuration

Copy `.env.example` to `.env` to change settings.

- **Keys.** `DATA_KEY` (field/file encryption) and `AUDIT_KEY` (audit HMAC) must each be 32 random bytes, base64: `openssl rand -base64 32`. In development, if unset, keys are generated into `data/dev-keys.json`; **in production the app refuses to start without them.** Keep keys separate from backups. Changing `DATA_KEY` makes existing encrypted data unreadable — decrypt/re-encrypt before rotating; changing `AUDIT_KEY` breaks verification of earlier audit rows, so record the rotation in the ISMS change log and keep the old key for verification.
- **TLS.** Either set `TLS_KEY_FILE` and `TLS_CERT_FILE` to serve HTTPS directly, or run behind a TLS-terminating reverse proxy and set `TRUST_PROXY=1`. Plain HTTP is for localhost development only.
- **Policy knobs.** `SESSION_IDLE_MINUTES`, `SESSION_ABSOLUTE_HOURS`, `PASSWORD_MAX_AGE_DAYS`, `MFA_REQUIRED_ROLES`, `COMPANY_TZ`.
- **Backups.** Back up `data/hr.sqlite` and `data/files/` together; store the keys elsewhere.

## Known limitations (read before any real use)

- This is a demo-grade build seeded with sample content; the sample policies, risk scores, retention periods and the "planned/partial" statuses of organisational controls in the Statement of Applicability are **placeholders** for the firm to replace.
- The HR role is also the ISMS administrator; there is no separate ISMS-manager role, so two HR users are needed for approvals.
- Encryption at rest covers sensitive fields and uploaded files only; the SQLite file itself relies on host disk encryption (BitLocker/LUKS) for the remainder.
- Single-node SQLite; no email/SMS notifications; no SSO. Run `npm audit` and keep dependencies patched before exposing it beyond localhost.
- Organisational controls (physical security, supplier management, HR screening, etc.) are *recorded* in the app but must be performed by people; the traceability document flags each one.
- Software verification here is the automated test suite plus a manual browser pass; it is not a penetration test or a substitute for the firm's own internal audit.
