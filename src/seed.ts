// Demo seed — FICTIONAL TEST DATA ONLY. Never load real personal data into a non-production instance (A.8.33).
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { openDb, all, get, run, tx, setRef } from './db.ts';
import { audit, SYSTEM } from './audit.ts';
import { encrypt, sha256 } from './crypto.ts';
import { addDays, addMonths, dow, iso, today, isDate } from './clock.ts';
import { createEmployee, startChecklist, thisYear, isWorkingDay, activeEmployees } from './lib.ts';
import { setPassword } from './auth.ts';
import { ANNEX_A } from './isms/annexA.ts';
import { DEFAULT_RULES } from './retention.ts';
import { MANUAL_RECORDS } from './isms/manualContent.ts';
import { loadAppraisalFormat } from './appraisal/load.ts';

export const DEMO_PASSWORD = 'Demo#Pass2026!x';
const MFA_SECRETS: Record<string, string> = { 'priya.raman@urbanhabitat.test': 'JBSWY3DPEHPK3PXP', 'karthik.subramanian@urbanhabitat.test': 'KRSXG5CTMVRXEZLU' };

let seedState = 42;
const rnd = () => { seedState = (seedState * 1664525 + 1013904223) % 4294967296; return seedState / 4294967296; };
const workday = (from: string, step = 1) => { let d = from; while (!isWorkingDay(d)) d = addDays(d, step); return d; };
const hm = (mins: number) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

export function seedIfEmpty() {
  if (get<{ n: number }>('SELECT COUNT(*) n FROM employees')!.n === 0) { console.log('Empty database: loading demo seed (fictional data).'); seed(); }
}

export function seed() {
  const T = today(); const Y = thisYear();
  const ACT = { ...SYSTEM };
  tx(() => {
    /* ---------- people ---------- */
    const P = (first: string, last: string, designation: string, department: string, role: 'employee' | 'manager' | 'hr', join: string, mgr: string | null, extra: Record<string, string> = {}) => {
      const email = `${first}.${last}@urbanhabitat.test`.toLowerCase();
      const m = mgr ? get<{ id: number }>('SELECT id FROM employees WHERE email = ?', mgr)?.id ?? null : null;
      const { id } = createEmployee({ first_name: first, last_name: last, email, designation, department, role, join_date: join, manager_id: m, location: extra.location ?? 'Chennai', employment_type: extra.type ?? 'Full-time',
        phone: '+91 90000 ' + String(10000 + Math.floor(rnd() * 89999)), address: 'Flat ' + Math.floor(rnd() * 90 + 10) + ', Test Street, Chennai (fictional)', dob: `${1982 + Math.floor(rnd() * 18)}-0${1 + Math.floor(rnd() * 9)}-1${Math.floor(rnd() * 9)}`, emergency: 'Test Contact +91 90000 00000' }, ACT, DEMO_PASSWORD);
      setPassword(id, DEMO_PASSWORD, false);
      return id;
    };
    const meera = P('Meera', 'Iyer', 'Managing Partner', 'Leadership', 'manager', '2015-04-01', null);
    const priya = P('Priya', 'Raman', 'HR Manager', 'People & Culture', 'hr', '2017-06-12', 'meera.iyer@urbanhabitat.test');
    const karthik = P('Karthik', 'Subramanian', 'HR Executive & ISMS Coordinator', 'People & Culture', 'hr', '2020-02-03', 'priya.raman@urbanhabitat.test');
    const anand = P('Anand', 'Krishnan', 'Head, Advisory', 'Advisory', 'manager', '2016-09-05', 'meera.iyer@urbanhabitat.test');
    const divya = P('Divya', 'Nair', 'Head, Risk & Compliance', 'Risk & Compliance', 'manager', '2018-01-15', 'meera.iyer@urbanhabitat.test');
    const rohan = P('Rohan', 'Mehta', 'Senior Consultant', 'Advisory', 'employee', '2019-07-01', 'anand.krishnan@urbanhabitat.test');
    const sneha = P('Sneha', 'Pillai', 'Consultant', 'Advisory', 'employee', '2021-03-22', 'anand.krishnan@urbanhabitat.test');
    const arjun = P('Arjun', 'Das', 'Analyst', 'Advisory', 'employee', '2023-08-14', 'anand.krishnan@urbanhabitat.test');
    const lakshmi = P('Lakshmi', 'Venkat', 'Senior Consultant', 'Risk & Compliance', 'employee', '2019-11-04', 'divya.nair@urbanhabitat.test');
    const imran = P('Imran', 'Sheikh', 'Analyst', 'Risk & Compliance', 'employee', '2024-01-08', 'divya.nair@urbanhabitat.test');
    const neha = P('Neha', 'Gupta', 'Consultant', 'Risk & Compliance', 'employee', '2022-05-16', 'divya.nair@urbanhabitat.test', { location: 'Bengaluru' });
    const vikram = P('Vikram', 'Rao', 'Finance Executive', 'Finance & Operations', 'employee', '2021-10-11', 'meera.iyer@urbanhabitat.test');
    const joinDate = workday(addDays(T, -4), -1);
    const aditi = P('Aditi', 'Sharma', 'Analyst', 'Advisory', 'employee', joinDate, 'anand.krishnan@urbanhabitat.test');
    // A long-gone leaver, to demonstrate retention / anonymisation (dry-run on the retention page lists him).
    const ravi = P('Ravi', 'Kumar', 'Consultant', 'Advisory', 'employee', '2014-02-10', 'anand.krishnan@urbanhabitat.test');
    run("UPDATE employees SET status = 'left', is_active = 0, left_at = '2018-03-31', last_working_day = '2018-03-31', pw_hash = NULL WHERE id = ?", ravi);

    for (const [email, secret] of Object.entries(MFA_SECRETS)) run('UPDATE employees SET mfa_enabled = 1, mfa_secret_enc = ? WHERE email = ?', encrypt(secret, 'mfa'), email);
    run('UPDATE employees SET last_login_at = ? WHERE is_active = 1', addDays(T, -2) + 'T09:00:00.000Z');
    // joiner must change his temporary-style password: realistic first-login experience
    run('UPDATE employees SET must_change_pw = 1, last_login_at = NULL WHERE id = ?', aditi);

    /* ---------- leave ---------- */
    for (const [code, name, days, paid, cf, bal] of [['CL', 'Casual Leave', 12, 1, 0, 1], ['SL', 'Sick Leave', 8, 1, 0, 1], ['PL', 'Privilege Leave', 15, 1, 10, 1], ['LWP', 'Leave Without Pay', 0, 0, 0, 0]] as const)
      run('INSERT INTO leave_types (code, name, annual_days, paid, carry_forward_max, requires_balance) VALUES (?,?,?,?,?,?)', code, name, days, paid, cf, bal);
    for (const e of all("SELECT id FROM employees WHERE status != 'left'")) for (const t of all('SELECT * FROM leave_types WHERE requires_balance = 1')) run('INSERT INTO leave_entitlements (employee_id, leave_type_id, year, days, note) VALUES (?,?,?,?,?)', e.id, t.id, Y, t.annual_days, 'annual grant');
    for (const [md, name, kind] of [['01-01', "New Year's Day", 'company'], ['01-14', 'Pongal', 'national'], ['01-26', 'Republic Day', 'national'], ['04-14', 'Tamil New Year', 'national'], ['05-01', 'May Day', 'national'], ['08-15', 'Independence Day', 'national'], ['10-02', 'Gandhi Jayanti', 'national'], ['12-25', 'Christmas', 'national'], ['03-30', 'Local festival (optional)', 'optional']] as const)
      run('INSERT OR IGNORE INTO holidays (date, name, kind) VALUES (?,?,?)', `${Y}-${md}`, name, kind);
    const cl = get<{ id: number }>("SELECT id FROM leave_types WHERE code = 'CL'")!.id, sl = get<{ id: number }>("SELECT id FROM leave_types WHERE code = 'SL'")!.id, pl = get<{ id: number }>("SELECT id FROM leave_types WHERE code = 'PL'")!.id;
    const lv = (emp: number, type: number, start: string, end: string, days: number, status: string, by: number | null, reason: string, note: string | null = null) =>
      run('INSERT INTO leave_requests (employee_id, leave_type_id, start_date, end_date, half_day, days, reason, status, approver_id, decided_by, decided_at, decision_note, created_at) VALUES (?,?,?,?,0,?,?,?,?,?,?,?,?)', emp, type, start, end, days, reason, status, by, by, status === 'pending' ? null : iso(), note, iso());
    const past = workday(addDays(T, -20), 1);
    lv(rohan, cl, past, past, 1, 'approved', anand, 'Personal errand');
    lv(sneha, sl, addDays(workday(addDays(T, -12), 1), 0), addDays(workday(addDays(T, -12), 1), 0), 1, 'approved', anand, 'Fever');
    lv(lakshmi, pl, workday(addDays(T, 10), 1), workday(addDays(T, 12), 1), 3, 'pending', null, 'Family trip');
    lv(arjun, cl, workday(addDays(T, 6), 1), workday(addDays(T, 6), 1), 1, 'pending', null, 'Bank work');
    lv(neha, cl, workday(addDays(T, 20), 1), workday(addDays(T, 20), 1), 1, 'rejected', divya, 'Personal', 'Client deadline that week — please reschedule');
    // fix pending days where range spans non-working days
    for (const r of all("SELECT id, start_date, end_date FROM leave_requests WHERE status = 'pending'")) { let n = 0; for (let d = r.start_date; d <= r.end_date; d = addDays(d, 1)) if (isWorkingDay(d)) n++; run('UPDATE leave_requests SET days = ? WHERE id = ?', n, r.id); }

    /* ---------- attendance (last ~3 weeks, deterministic) ---------- */
    for (const e of all("SELECT id FROM employees WHERE status != 'left' AND id != ?", aditi)) {
      for (let i = 1; i <= 24; i++) {
        const d = addDays(T, -i); if (!isWorkingDay(d)) continue;
        if (get('SELECT 1 FROM leave_requests WHERE employee_id = ? AND status = \'approved\' AND start_date <= ? AND end_date >= ?', e.id, d, d)) continue;
        const r = rnd(); if (r < 0.04) continue; // a rare absence
        const inM = 9 * 60 + 15 + Math.floor(rnd() * 50), outM = 17 * 60 + 40 + Math.floor(rnd() * 80);
        run('INSERT OR IGNORE INTO attendance (employee_id, date, check_in, check_out, source) VALUES (?,?,?,?,?)', e.id, d, hm(inM), r > 0.97 ? null : hm(outM), 'web');
      }
    }
    run('INSERT INTO regularisations (employee_id, date, check_in, check_out, reason, status, approver_id, created_at) VALUES (?,?,?,?,?,?,?,?)', imran, workday(addDays(T, -3), -1), '09:30', '18:15', 'Forgot to check out; was at client site', 'pending', divya, iso());
    // very old attendance to demonstrate the retention dry-run
    for (let i = 0; i < 5; i++) run('INSERT OR IGNORE INTO attendance (employee_id, date, check_in, check_out, source) VALUES (?,?,?,?,?)', ravi, addMonths(T, -90) + '', '09:30', '18:00', 'web');
    run("UPDATE attendance SET date = date(date, '-' || id || ' days') WHERE employee_id = ?", ravi);

    /* ---------- onboarding / offboarding templates ---------- */
    const tpl = (name: string, kind: string, description: string) => run('INSERT INTO checklist_templates (name, kind, description) VALUES (?,?,?)', name, kind, description).id;
    const task = (t: number, title: string, owner: string, cat: string, off: number, desc: string, required = 1) => run('INSERT INTO template_tasks (template_id, title, description, owner_role, category, due_offset_days, required, sort) VALUES (?,?,?,?,?,?,?,?)', t, title, desc, owner, cat, off, required, (get<{ n: number }>('SELECT COUNT(*) n FROM template_tasks WHERE template_id = ?', t)!.n) + 1);
    const on = tpl('Standard onboarding (ISO 27001 joiner process)', 'onboarding', 'Joiner checklist incl. screening, agreements, least-privilege access and security awareness');
    task(on, 'Pre-employment screening completed', 'HR', 'Documents', -7, 'Background / reference checks per policy (A.6.1)');
    task(on, 'Signed employment contract and confidentiality (NDA) undertaking filed', 'HR', 'Documents', 0, 'Contract terms incl. information-security responsibilities (A.6.2, A.6.6)');
    task(on, 'Verify identity documents (view only — do not store copies in the app)', 'HR', 'Documents', 0, 'Data minimisation (A.5.34)');
    task(on, 'Manager: confirm role-based access requirements (least privilege)', 'Manager', 'Access', -2, 'List systems and permission level the joiner needs; HR provisions only what is approved (A.5.18)');
    task(on, 'Create user account with approved role and temporary password', 'IT', 'Access', -1, 'Unique ID, no shared accounts (A.5.16); joiner must change password at first sign-in');
    task(on, 'Issue laptop and record the asset', 'IT', 'Equipment', 0, 'Asset register entry and acceptable-use briefing (A.5.9, A.5.11)');
    task(on, 'Issue access card / building access', 'Facilities', 'Equipment', 0, 'A.7.2');
    task(on, 'Change password and set up two-step verification', 'Employee', 'Access', 1, 'My account → Security (A.5.17, A.8.5)');
    task(on, 'Read and acknowledge the Information Security Policy and Acceptable Use Policy', 'Employee', 'Compliance', 2, 'Via ISMS documents (A.5.1, A.5.10, A.6.3)');
    task(on, 'Complete Information Security Awareness training', 'Employee', 'Training', 14, 'Mandatory within 14 days (A.6.3)');
    task(on, 'Complete personal details in your profile', 'Employee', 'Documents', 3, 'Phone, address, emergency contact — stored encrypted');
    task(on, 'Induction, buddy and 30-60-90 day plan', 'Manager', 'Induction', 7, 'Welcome and role expectations');
    task(on, 'Add to payroll', 'Finance', 'Documents', 5, 'Bank details are collected outside this app');
    task(on, 'Welcome lunch', 'HR', 'Induction', 10, 'Optional', 0);
    const off = tpl('Standard offboarding (ISO 27001 leaver process)', 'offboarding', 'Leaver checklist incl. asset return, access removal and confidentiality reminder');
    task(off, 'Manager: handover of work, files and client contacts', 'Manager', 'Exit', -3, 'Business continuity');
    task(off, 'Exit interview', 'HR', 'Exit', -2, 'Capture feedback, security observations');
    task(off, 'Remind of continuing confidentiality obligations and collect acknowledgement', 'HR', 'Compliance', -1, 'A.6.5');
    task(off, 'Return laptop and accessories', 'IT', 'Equipment', 0, 'A.5.11; wipe per secure disposal procedure (A.7.14)');
    task(off, 'Return access card and keys', 'Facilities', 'Equipment', 0, 'A.7.2');
    task(off, 'Remove system access and third-party accounts', 'IT', 'Access', 0, 'App account is disabled automatically after the last working day; remove other systems manually (A.5.18)');
    task(off, 'Final settlement', 'Finance', 'Exit', 7, 'Payroll');
    task(off, 'Confirm records retention clock has started', 'HR', 'Compliance', 0, 'See Retention & deletion (A.5.33)');
    const hrId = priya;
    const case1 = startChecklist(aditi, on, joinDate, { id: hrId, label: 'Priya Raman <priya.raman@urbanhabitat.test>', ip: null }, karthik);
    for (const t of all('SELECT id, title FROM checklist_tasks WHERE case_id = ? ORDER BY sort LIMIT 5', case1)) run("UPDATE checklist_tasks SET status = 'done', completed_by = ?, completed_at = ? WHERE id = ?", karthik, iso(), t.id);

    /* ---------- documents: HR policies + ISMS controlled documents ---------- */
    const doc = (kind: string, code: string, title: string, cat: string, cls: string, ack: number, months: number, eff: string, body: string, owner = priya, ageMonths = 0) => {
      const d = run('INSERT INTO documents (kind, code, title, category, classification, owner_id, requires_ack, review_months, created_at) VALUES (?,?,?,?,?,?,?,?,?)', kind, code, title, cat, cls, owner, ack, months, iso());
      const txt = body + '\n\n[SAMPLE TEXT for demonstration — replace with the company\'s approved wording.]';
      const v = run('INSERT INTO document_versions (document_id, version, effective_date, summary, body, file_sha256, status, created_by, created_at, approved_by, approved_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', d.id, '1.0', eff, 'Initial release', txt, sha256(txt), 'published', karthik, iso(), priya, iso());
      return { d: d.id, v: v.id, ageMonths };
    };
    const E = (m: number) => addMonths(T, -m);
    const docs = [
      doc('HR_POLICY', 'HR-POL-001', 'Leave Policy', 'HR policy', 'Internal', 0, 12, E(14), 'Entitlements: Casual 12, Sick 8, Privilege 15 days per year. Leave is applied for in the HR app and approved by the reporting manager.'),
      doc('HR_POLICY', 'HR-POL-002', 'Attendance and Working Hours Policy', 'HR policy', 'Internal', 0, 12, E(14), 'Standard hours 09:30–18:00 Monday to Friday. Check in and out in the HR app. Missed entries are regularised within 31 days.'),
      doc('HR_POLICY', 'HR-POL-003', 'Code of Conduct', 'HR policy', 'Internal', 1, 12, E(8), 'All employees act with integrity, protect client confidentiality, and report concerns without fear of retaliation.'),
      doc('HR_POLICY', 'HR-POL-004', 'Remote Working Policy', 'HR policy', 'Internal', 1, 12, E(5), 'Remote work requires a secure network, a locked screen when unattended, no use of public Wi-Fi for client data without a VPN, and compliance with the Acceptable Use Policy.'),
      doc('HR_POLICY', 'HR-POL-005', 'Disciplinary Procedure', 'HR policy', 'Confidential', 0, 24, E(20), 'Describes the stages of the disciplinary process. Visible to HR only in this demo because it contains case-handling guidance.'),
      doc('ISMS', 'ISMS-POL-001', 'Information Security Policy', 'Policy', 'Internal', 1, 12, E(6), 'Top management commits to protecting the confidentiality, integrity and availability of information, to meeting applicable requirements, and to continually improving the ISMS. Objectives are set in the ISMS context register.', karthik),
      doc('ISMS', 'ISMS-POL-002', 'Acceptable Use Policy', 'Policy', 'Internal', 1, 12, E(6), 'Company systems and information are used for business purposes; passwords are never shared; suspected incidents are reported immediately through the HR app.', karthik),
      doc('ISMS', 'ISMS-PRO-001', 'Access Control Procedure', 'Procedure', 'Internal', 0, 12, E(7), 'Access is granted on a need-to-know, least-privilege basis; joiners, movers and leavers are processed through the checklists; access is reviewed quarterly.', karthik),
      doc('ISMS', 'ISMS-PRO-002', 'Incident Management Procedure', 'Procedure', 'Internal', 0, 12, E(7), 'Report → triage → contain → investigate root cause → corrective action → verify effectiveness → learn.', karthik),
      doc('ISMS', 'ISMS-DOC-001', 'ISMS Manual and Scope', 'Manual', 'Internal', 0, 12, E(13), 'Scope: HR and advisory operations of Urban Habitat Private Limited, including the HR application and the people who use it. (Replace with the certified scope statement.)', karthik),
      doc('ISMS', 'ISMS-PRO-003', 'Risk Assessment and Treatment Methodology', 'Procedure', 'Confidential', 0, 12, E(7), 'Likelihood × impact on 1–5 scales; High ≥ 15, Medium 8–14, Low < 8. Treatment options: mitigate, accept, transfer, avoid.', karthik),
      doc('ISMS', 'ISMS-PRO-004', 'Control of Documented Information', 'Procedure', 'Internal', 0, 12, E(13), 'Documents have an owner, classification, version, effective date and review date; new versions are approved by someone other than the author.', karthik),
    ];
    // a draft awaiting a second approver, and a document overdue for review
    const lp = docs[0];
    run("INSERT INTO document_versions (document_id, version, effective_date, summary, body, status, created_by, created_at) VALUES (?,?,?,?,?,'draft',?,?)", lp.d, '1.1', addDays(T, 14), 'Add parental leave and clarify carry-forward', 'Draft text for v1.1 (sample).', karthik, iso());
    run("UPDATE document_versions SET effective_date = ? WHERE document_id = ?", E(15), docs[3].d);
    const staff = all("SELECT id FROM employees WHERE status != 'left' AND id != ?", aditi).map((r) => r.id);
    docs.filter((d) => get('SELECT requires_ack FROM documents WHERE id = ?', d.d)!.requires_ack).forEach((d, i) => {
      staff.forEach((s, j) => { if (j < staff.length - 1 - (i % 3)) run('INSERT OR IGNORE INTO acknowledgements (version_id, employee_id, acked_at) VALUES (?,?,?)', d.v, s, iso()); });
    });

    /* ---------- appraisals ---------- */
    const old = run("INSERT INTO appraisal_cycles (name, period_start, period_end, self_due, manager_due, calibration_due, status, created_by, created_at) VALUES (?,?,?,?,?,?,'closed',?,?)", `FY${Y - 2}-${String(Y - 1).slice(2)} Annual`, `${Y - 2}-04-01`, `${Y - 1}-03-31`, `${Y - 1}-04-15`, `${Y - 1}-04-30`, `${Y - 1}-05-15`, priya, iso()).id;
    const cur = run("INSERT INTO appraisal_cycles (name, period_start, period_end, self_due, manager_due, calibration_due, status, created_by, created_at) VALUES (?,?,?,?,?,?,'self',?,?)", `FY${Y}-${String(Y + 1).slice(2)} Mid-year`, `${Y}-04-01`, `${Y}-09-30`, addDays(T, 10), addDays(T, 24), addDays(T, 35), priya, iso()).id;
    for (const e of all("SELECT * FROM employees WHERE status != 'left' AND id != ? AND join_date < ?", aditi, `${Y - 1}-01-01`)) {
      const r = 1 + Math.floor(rnd() * 3);
      run('INSERT INTO appraisals (cycle_id, employee_id, manager_id, department, designation, self_rating, self_comments, self_submitted_at, mgr_rating, mgr_comments, mgr_submitted_at, final_rating, calibration_note, calibrated_by, calibrated_at, acknowledged_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        old, e.id, e.manager_id, e.department, e.designation, Math.min(3, r + 1), 'Delivered committed client work; developing stronger analytical depth. (sample text)', iso(), r, 'Solid, dependable contributor. (sample text)', iso(), r, null, priya, iso(), iso());
    }
    for (const e of all("SELECT * FROM employees WHERE status != 'left'")) run('INSERT INTO appraisals (cycle_id, employee_id, manager_id, department, designation) VALUES (?,?,?,?,?)', cur, e.id, e.manager_id, e.department, e.designation);
    for (const id of [rohan, sneha]) run("UPDATE appraisals SET self_rating = 3, self_comments = 'Led two client engagements; mentored a junior. (sample text)', self_submitted_at = ? WHERE cycle_id = ? AND employee_id = ?", iso(), cur, id);

    loadAppraisalFormat();

    /* ---------- training ---------- */
    const tr = (title: string, cat: string, months: number, trainer: string, type: string, mandatory: number, status: string, hours = 1.5) =>
      run('INSERT INTO trainings (title, category, description, trainer, trainer_type, mode, session_date, duration_hours, mandatory, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', title, cat, 'Sample session record (test data).', trainer, type, 'In person', months >= 0 ? addMonths(T, -months) : addMonths(T, -months), hours, mandatory, status, karthik, iso()).id;
    const t1 = tr(`Information Security Awareness ${Y}`, 'Security Awareness', 4, 'Karthik Subramanian', 'Internal', 1, 'completed', 2);
    const t2 = tr('Phishing & Social Engineering Workshop', 'Security Awareness', 2, 'CyberSafe Learning (external)', 'External', 0, 'completed');
    const t3 = tr('Data Protection & Privacy Basics', 'Compliance', 7, 'Divya Nair', 'Internal', 0, 'completed');
    const t4 = tr('Advanced Excel for Analysts', 'Technical', 5, 'Anand Krishnan', 'Internal', 0, 'completed', 3);
    const t5 = tr('ISMS Internal Auditor Training', 'Compliance', -1, 'External certified trainer', 'External', 0, 'planned', 8);
    const ta = (t: number, e: number, att: string, comp: string, score: number | null) => run('INSERT OR IGNORE INTO training_attendees (training_id, employee_id, attendance, completion, score, completed_on, certificate_no) VALUES (?,?,?,?,?,?,?)', t, e, att, comp, score,
      comp === 'completed' ? get<{ d: string }>('SELECT session_date d FROM trainings WHERE id = ?', t)!.d : null, comp === 'completed' ? `UH-CERT-${Y}-${String(t).padStart(3, '0')}-${String(e).padStart(4, '0')}` : null);
    staff.forEach((e, i) => { const ok = i !== 3 && i !== 8; ta(t1, e, ok ? 'attended' : 'absent', ok ? 'completed' : 'pending', ok ? 80 + (i * 3) % 20 : null); });
    ta(t1, aditi, 'invited', 'pending', null);
    [rohan, sneha, arjun, lakshmi, imran].forEach((e) => ta(t2, e, 'attended', 'completed', 90));
    [divya, lakshmi, imran, neha, vikram].forEach((e) => ta(t3, e, 'attended', 'completed', 85));
    [arjun, sneha, imran].forEach((e) => ta(t4, e, 'attended', 'completed', null));
    [karthik, priya, divya].forEach((e) => ta(t5, e, 'invited', 'pending', null));

    /* ---------- skills ---------- */
    const sk = (name: string, cat: string) => run('INSERT INTO skills (name, category) VALUES (?,?)', name, cat).id;
    const S = { risk: sk('Risk assessment', 'Advisory'), reg: sk('Regulatory compliance', 'Advisory'), model: sk('Financial modelling', 'Technical'), excel: sk('Excel & data analysis', 'Technical'), comm: sk('Client communication', 'Behavioural'), pm: sk('Project management', 'Behavioural'), sec: sk('Information security awareness', 'Compliance'), write: sk('Report writing', 'Advisory') };
    const req = (d: string, s: number, l: number) => run('INSERT INTO role_requirements (designation, skill_id, required_level) VALUES (?,?,?)', d, s, l);
    for (const d of ['Analyst', 'Consultant', 'Senior Consultant']) { req(d, S.sec, 3); req(d, S.excel, d === 'Analyst' ? 3 : 3); req(d, S.write, d === 'Analyst' ? 2 : 3); }
    req('Consultant', S.comm, 3); req('Senior Consultant', S.comm, 4); req('Senior Consultant', S.pm, 3); req('Senior Consultant', S.risk, 3); req('Consultant', S.risk, 2); req('Senior Consultant', S.reg, 3); req('Analyst', S.model, 2); req('Consultant', S.model, 3);
    const lvl = (e: number, s: number, self: number, assessed: number | null, by: number | null) => run('INSERT INTO employee_skills (employee_id, skill_id, self_level, level, assessed_by, assessed_at) VALUES (?,?,?,?,?,?)', e, s, self, assessed, assessed === null ? null : by, assessed === null ? null : iso());
    for (const e of all("SELECT id, designation, manager_id FROM employees WHERE status != 'left' AND designation IN ('Analyst','Consultant','Senior Consultant')")) for (const s of Object.values(S)) {
      const base = e.designation === 'Senior Consultant' ? 3 : e.designation === 'Consultant' ? 2 : 1; const v = Math.max(0, Math.min(4, base + Math.floor(rnd() * 3) - 1));
      lvl(e.id, s, Math.min(4, v + 1), rnd() > 0.35 ? v : null, e.manager_id);
    }

    /* ---------- ISMS records ---------- */
    for (const r of MANUAL_RECORDS) run('INSERT INTO isms_records (kind, title, description, owner_id, measure, target, review_date, created_at) VALUES (?,?,?,?,?,?,?,?)', r.kind, r.title, r.description, karthik, r.measure ?? null, r.target ?? null, addMonths(T, 6), iso());
    const risk = (title: string, asset: string, threat: string, vuln: string, l: number, i: number, t: string, plan: string, controls: string, rl: number | null, ri: number | null, status: string, months: number) => {
      const r = run('INSERT INTO risks (title, asset, threat, vulnerability, likelihood, impact, score, treatment, treatment_plan, controls, owner_id, res_likelihood, res_impact, res_score, status, review_date, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', title, asset, threat, vuln, l, i, l * i, t, plan, controls, priya, rl, ri, rl && ri ? rl * ri : null, status, addMonths(T, months), iso()); setRef('risks', r.id, 'RISK');
    };
    risk('Unauthorised access to employee personal data', 'HR application database', 'Credential theft or privilege misuse', 'Weak passwords, excessive roles', 4, 5, 'mitigate', 'RBAC, MFA for HR, field encryption, access logging, quarterly access review', 'A.5.15, A.5.17, A.5.18, A.8.2, A.8.5, A.8.24', 2, 4, 'treating', 3);
    risk('Phishing leads to account takeover', 'User credentials', 'Social engineering', 'Staff awareness gaps', 4, 4, 'mitigate', 'Awareness training, MFA roll-out to all staff, reporting channel', 'A.6.3, A.6.8, A.8.5', 3, 3, 'treating', 3);
    risk('Leaver retains access', 'User accounts', 'Insider misuse after exit', 'Manual deprovisioning', 3, 4, 'mitigate', 'Offboarding checklist + automatic deactivation after last working day', 'A.5.18, A.6.5', 1, 3, 'treating', 6);
    risk('Loss or theft of laptop', 'Endpoint devices', 'Physical loss', 'Unencrypted disks', 3, 4, 'mitigate', 'Full-disk encryption, remote wipe, incident reporting', 'A.7.9, A.8.1', 2, 3, 'treating', 6);
    risk('Bulk export of HR data by privileged user', 'HR exports', 'Data leakage', 'Single-person export rights', 2, 5, 'mitigate', 'Exports restricted to HR and audited; periodic review of audit log', 'A.5.14, A.8.12, A.8.15', 2, 4, 'treating', 6);
    risk('Tampering with audit records', 'Audit log', 'Insider tampering to hide misuse', 'DBA access to database', 2, 5, 'mitigate', 'Append-only triggers, HMAC chain, head-hash anchored off-system', 'A.8.15, A.5.28', 1, 5, 'accepted', 12);
    risk('Hosting or SaaS provider outage', 'HR application availability', 'Supplier failure', 'Single instance', 3, 3, 'transfer', 'Backups, restore tests, supplier SLA', 'A.5.19, A.5.30, A.8.13', null, null, 'open', 3);
    risk('Retention rules not applied (over-retention of personal data)', 'Personal data records', 'Regulatory non-compliance', 'Manual process', 3, 3, 'mitigate', 'Quarterly retention run with dry-run review', 'A.5.33, A.5.34, A.8.10', 2, 2, 'closed', 12);
    const inc = (kind: string, title: string, desc: string, sev: string, status: string, by: number, root: string | null = null, close: string | null = null, pd = 0) => {
      const r = run('INSERT INTO incidents (kind, title, description, severity, status, reported_by, reported_at, owner_id, root_cause, containment, personal_data_involved, closed_at, closure_note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', kind, title, desc, sev, status, by, iso(), karthik, root, root ? 'Account reset; sender blocked' : null, pd, status === 'closed' ? iso() : null, close); setRef('incidents', r.id, kind === 'Nonconformity' ? 'NC' : kind === 'Improvement' ? 'OFI' : 'INC'); return r.id;
    };
    const i1 = inc('Near miss', 'Phishing email reported before click', 'Suspicious "payroll update" email reported by an analyst. No credentials were entered. (test data)', 'Low', 'closed', arjun, 'Phishing campaign targeting finance terms', 'Staff reminded; mail filter rule added');
    const i2 = inc('Security incident', 'Laptop left in a taxi', 'Company laptop left in a taxi; recovered next day. Disk is encrypted. (test data)', 'Medium', 'investigating', sneha, null, null, 0);
    const i3 = inc('Nonconformity', 'Quarterly access review overdue', 'Internal audit found the Q2 access review was not completed within the quarter. (test data)', 'Low', 'investigating', karthik);
    const ca = (src: string, sid: number | null, desc: string, owner: number, due: string, status: string) => { const c = run('INSERT INTO corrective_actions (source_type, source_id, description, owner_id, due_date, status, created_at, completed_at) VALUES (?,?,?,?,?,?,?,?)', src, sid, desc, owner, due, status, iso(), status === 'done' || status === 'verified' ? iso() : null); setRef('corrective_actions', c.id, 'CA'); return c.id; };
    ca('incident', i2, 'Confirm disk encryption on all laptops and add to asset register', karthik, addDays(T, -5), 'in_progress');
    ca('incident', i3, 'Schedule quarterly access reviews in the calendar and add reminder', priya, addDays(T, 15), 'open');
    ca('incident', i1, 'Add phishing scenario to next awareness session', karthik, addDays(T, -30), 'done');
    const au = run("INSERT INTO audits (title, scope, clause_refs, planned_date, auditor_id, status, summary, conducted_on, created_at) VALUES (?,?,?,?,?,'completed',?,?,?)", 'Internal audit — access control and HR processes', 'Joiner/mover/leaver, access review, MFA, logging', '5.18, 8.2, 8.5, 8.15', addMonths(T, -3), divya, 'Process largely effective; one minor nonconformity and two improvement opportunities. (test data)', addMonths(T, -3), iso()).id;
    setRef('audits', au, 'IA');
    const caAudit = ca('audit', au, 'Address minor nonconformity: Q2 access review not completed', priya, addDays(T, 15), 'open');
    run('INSERT INTO audit_findings (audit_id, kind, clause, description, ca_id) VALUES (?,?,?,?,?)', au, 'minor_nc', 'A.5.18', 'Quarterly access review for Q2 not completed.', caAudit);
    run('INSERT INTO audit_findings (audit_id, kind, clause, description) VALUES (?,?,?,?)', au, 'ofi', '8.5', 'Extend MFA beyond HR users.');
    run('INSERT INTO audit_findings (audit_id, kind, clause, description) VALUES (?,?,?,?)', au, 'conformity', 'A.8.15', 'Audit log is tamper-evident and reviewed.');
    const au2 = run("INSERT INTO audits (title, scope, clause_refs, planned_date, auditor_id, status, created_at) VALUES (?,?,?,?,?,'planned',?)", 'Internal audit — documented information and awareness', 'Document control, acknowledgements, training records', '7.2, 7.3, 7.5, A.6.3', addMonths(T, 2), divya, iso()).id; setRef('audits', au2, 'IA');
    run("INSERT INTO management_reviews (review_date, attendees, inputs, outputs, decisions, kpi_snapshot, status, created_by, created_at) VALUES (?,?,?,?,?,?,'final',?,?)", addMonths(T, -4), 'Meera Iyer, Priya Raman, Karthik Subramanian, Divya Nair',
      JSON.stringify({ prev_actions: 'Two actions closed, one carried forward.', changes: 'Hybrid working increased.', feedback: 'No client complaints.', nonconformities: 'One minor NC raised.', monitoring: 'KPIs within target except training coverage.', audit_results: 'Internal audit scheduled quarterly.', objectives: 'Policy acknowledgement target not yet met.', risks: 'Top risks treated; phishing remains high.', improvement: 'Extend MFA.' }),
      'ISMS is suitable and adequate; effectiveness to be improved through MFA roll-out.', 'Approve MFA roll-out; allocate time for quarterly access reviews.', JSON.stringify({ policy_ack_pct: 88, awareness_training_pct: 82 }), karthik, iso());
    const ar = run("INSERT INTO access_reviews (name, status, created_by, created_at, completed_at) VALUES (?,'completed',?,?,?)", 'Access review Q3', priya, iso(), iso()).id;
    for (const e of all("SELECT * FROM employees WHERE status != 'left' AND id != ?", aditi)) run("INSERT INTO access_review_items (review_id, employee_id, role_snapshot, reviewer_id, decision, note, decided_at) VALUES (?,?,?,?,'keep','Role matches job', ?)", ar, e.id, `${e.role} · ${e.designation}`, e.id === priya ? karthik : priya, iso());
    for (const r of DEFAULT_RULES) run('INSERT INTO retention_rules (entity, label, retain_months, action, basis) VALUES (?,?,?,?,?)', r.entity, r.label, r.retain_months, r.action, r.basis);
    for (const c of ANNEX_A) run('INSERT INTO soa_controls (id, name, theme, applicable, justification, status, kind, implementation, location) VALUES (?,?,?,?,?,?,?,?,?)', c.id, c.name, c.theme, c.kind === 'n/a' ? 0 : 1, c.kind === 'n/a' ? c.how : 'Applicable to the organisation\'s HR processing and supporting systems', c.kind === 'software' ? 'implemented' : c.kind === 'mixed' ? 'partial' : c.kind === 'n/a' ? 'not_applicable' : 'planned', c.kind, c.how, c.where ?? null);
    run("UPDATE jml_events SET status = 'confirmed', confirmed_by = ?, confirmed_at = ? WHERE employee_id != ?", priya, iso(), aditi);
    audit(ACT, 'seed.completed', 'system', null, 'Demo data loaded (fictional)');
  });
  console.log('Seed complete.');
}

// CLI: `npm run seed` (adds if empty) / `npm run reset` (wipes data dir content and reseeds)
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  if (process.argv.includes('--reset')) {
    // Safety: never wipe a database that holds the imported company data unless explicitly forced
    if (fs.existsSync(config.dbFile) && !process.argv.includes('--force')) {
      const d = openDb();
      const real = (() => { try { return (get<{ n: number }>('SELECT COUNT(*) n FROM employee_extra')?.n ?? 0) > 0; } catch { return false; } })();
      d.close();
      if (real) { console.error('Refusing to reset: this database holds the imported company data. Add --force to wipe it (no automatic backup is made).'); process.exit(1); }
    }
    for (const f of [config.dbFile, config.dbFile + '-wal', config.dbFile + '-shm']) if (fs.existsSync(f)) fs.rmSync(f);
    for (const f of fs.readdirSync(config.filesDir)) fs.rmSync(path.join(config.filesDir, f));
  }
  openDb();
  if (get<{ n: number }>('SELECT COUNT(*) n FROM employees')!.n === 0) seed(); else console.log('Database already has data; use `npm run reset` to start over.');
}
void isDate; void dow; void activeEmployees;
