export const SCHEMA = `
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  first_name TEXT NOT NULL, last_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  designation TEXT NOT NULL, department TEXT NOT NULL, location TEXT NOT NULL DEFAULT 'Chennai',
  employment_type TEXT NOT NULL DEFAULT 'Full-time',
  join_date TEXT NOT NULL,
  manager_id INTEGER REFERENCES employees(id),
  role TEXT NOT NULL CHECK (role IN ('employee','manager','hr')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','notice','left')),
  last_working_day TEXT, left_at TEXT,
  -- Confidential personal data, AES-256-GCM encrypted at rest
  phone_enc TEXT, address_enc TEXT, dob_enc TEXT, emergency_enc TEXT,
  pw_hash TEXT, pw_changed_at TEXT, must_change_pw INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until TEXT,
  mfa_secret_enc TEXT, mfa_enabled INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  anonymised INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS password_history (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL, pw_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS recovery_codes (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL, code_hash TEXT NOT NULL, used_at TEXT);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id),
  csrf TEXT NOT NULL, created_at TEXT NOT NULL, last_seen TEXT NOT NULL, expires_at TEXT NOT NULL,
  ip TEXT, user_agent TEXT, mfa_ok INTEGER NOT NULL DEFAULT 0, flash TEXT
);

-- Leave
CREATE TABLE IF NOT EXISTS leave_types (id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, annual_days REAL NOT NULL DEFAULT 0,
  paid INTEGER NOT NULL DEFAULT 1, carry_forward_max REAL NOT NULL DEFAULT 0, requires_balance INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS leave_entitlements (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), leave_type_id INTEGER NOT NULL REFERENCES leave_types(id),
  year INTEGER NOT NULL, days REAL NOT NULL, note TEXT, UNIQUE(employee_id, leave_type_id, year));
CREATE TABLE IF NOT EXISTS leave_requests (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), leave_type_id INTEGER NOT NULL REFERENCES leave_types(id),
  start_date TEXT NOT NULL, end_date TEXT NOT NULL, half_day INTEGER NOT NULL DEFAULT 0, days REAL NOT NULL, reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  approver_id INTEGER REFERENCES employees(id), decided_by INTEGER REFERENCES employees(id), decided_at TEXT, decision_note TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS holidays (id INTEGER PRIMARY KEY, date TEXT UNIQUE NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'national' CHECK (kind IN ('national','company','optional')));

-- Attendance
CREATE TABLE IF NOT EXISTS attendance (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), date TEXT NOT NULL, check_in TEXT, check_out TEXT,
  source TEXT NOT NULL DEFAULT 'web', UNIQUE(employee_id, date));
CREATE TABLE IF NOT EXISTS regularisations (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), date TEXT NOT NULL, check_in TEXT NOT NULL, check_out TEXT NOT NULL,
  reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  approver_id INTEGER REFERENCES employees(id), decided_by INTEGER REFERENCES employees(id), decided_at TEXT, decision_note TEXT, created_at TEXT NOT NULL);

-- Onboarding / offboarding
CREATE TABLE IF NOT EXISTS checklist_templates (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('onboarding','offboarding')), description TEXT, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS template_tasks (id INTEGER PRIMARY KEY, template_id INTEGER NOT NULL REFERENCES checklist_templates(id) ON DELETE CASCADE,
  title TEXT NOT NULL, description TEXT, owner_role TEXT NOT NULL, category TEXT NOT NULL, due_offset_days INTEGER NOT NULL DEFAULT 0, required INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS checklist_cases (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), template_id INTEGER REFERENCES checklist_templates(id),
  kind TEXT NOT NULL, anchor_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','complete','cancelled')),
  started_by INTEGER REFERENCES employees(id), created_at TEXT NOT NULL, completed_at TEXT);
CREATE TABLE IF NOT EXISTS checklist_tasks (id INTEGER PRIMARY KEY, case_id INTEGER NOT NULL REFERENCES checklist_cases(id) ON DELETE CASCADE,
  title TEXT NOT NULL, description TEXT, category TEXT NOT NULL, owner_role TEXT NOT NULL, assignee_id INTEGER REFERENCES employees(id), due_date TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','skipped')),
  completed_by INTEGER REFERENCES employees(id), completed_at TEXT, note TEXT, sort INTEGER NOT NULL DEFAULT 0,
  done_on TEXT);

-- Appraisal
CREATE TABLE IF NOT EXISTS appraisal_cycles (id INTEGER PRIMARY KEY, name TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
  self_due TEXT, manager_due TEXT, calibration_due TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','self','manager','calibration','closed')), created_by INTEGER REFERENCES employees(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS appraisals (id INTEGER PRIMARY KEY, cycle_id INTEGER NOT NULL REFERENCES appraisal_cycles(id), employee_id INTEGER NOT NULL REFERENCES employees(id),
  manager_id INTEGER REFERENCES employees(id), department TEXT, designation TEXT,
  self_rating INTEGER, self_comments TEXT, self_submitted_at TEXT,
  mgr_rating INTEGER, mgr_comments TEXT, mgr_submitted_at TEXT,
  final_rating INTEGER, calibration_note TEXT, calibrated_by INTEGER REFERENCES employees(id), calibrated_at TEXT, acknowledged_at TEXT,
  UNIQUE(cycle_id, employee_id));

-- Documents (HR policies + ISMS controlled documents share one document-control engine)
CREATE TABLE IF NOT EXISTS documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('HR_POLICY','ISMS')), code TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
  category TEXT NOT NULL, classification TEXT NOT NULL DEFAULT 'Internal' CHECK (classification IN ('Public','Internal','Confidential','Restricted')),
  owner_id INTEGER REFERENCES employees(id), requires_ack INTEGER NOT NULL DEFAULT 0, review_months INTEGER NOT NULL DEFAULT 12,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS document_versions (id INTEGER PRIMARY KEY, document_id INTEGER NOT NULL REFERENCES documents(id), version TEXT NOT NULL, effective_date TEXT NOT NULL,
  summary TEXT, body TEXT, file_name TEXT, file_mime TEXT, file_path TEXT, file_sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  created_by INTEGER REFERENCES employees(id), created_at TEXT NOT NULL, approved_by INTEGER REFERENCES employees(id), approved_at TEXT, UNIQUE(document_id, version));
CREATE TABLE IF NOT EXISTS acknowledgements (id INTEGER PRIMARY KEY, version_id INTEGER NOT NULL REFERENCES document_versions(id), employee_id INTEGER NOT NULL REFERENCES employees(id),
  acked_at TEXT NOT NULL, UNIQUE(version_id, employee_id));

-- Training
CREATE TABLE IF NOT EXISTS trainings (id INTEGER PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, description TEXT, trainer TEXT NOT NULL, trainer_type TEXT NOT NULL DEFAULT 'Internal',
  mode TEXT NOT NULL DEFAULT 'In person', session_date TEXT NOT NULL, duration_hours REAL NOT NULL DEFAULT 1, mandatory INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','completed','cancelled')), created_by INTEGER REFERENCES employees(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS training_attendees (id INTEGER PRIMARY KEY, training_id INTEGER NOT NULL REFERENCES trainings(id) ON DELETE CASCADE, employee_id INTEGER NOT NULL REFERENCES employees(id),
  attendance TEXT NOT NULL DEFAULT 'invited' CHECK (attendance IN ('invited','attended','absent')), completion TEXT NOT NULL DEFAULT 'pending' CHECK (completion IN ('pending','completed','failed')),
  score REAL, completed_on TEXT, certificate_no TEXT, cert_file_name TEXT, cert_file_path TEXT, UNIQUE(training_id, employee_id));

-- Skills
CREATE TABLE IF NOT EXISTS skills (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, category TEXT NOT NULL, description TEXT);
CREATE TABLE IF NOT EXISTS employee_skills (employee_id INTEGER NOT NULL REFERENCES employees(id), skill_id INTEGER NOT NULL REFERENCES skills(id),
  self_level INTEGER, level INTEGER, assessed_by INTEGER REFERENCES employees(id), assessed_at TEXT, PRIMARY KEY (employee_id, skill_id));
CREATE TABLE IF NOT EXISTS role_requirements (id INTEGER PRIMARY KEY, designation TEXT NOT NULL, skill_id INTEGER NOT NULL REFERENCES skills(id), required_level INTEGER NOT NULL, UNIQUE(designation, skill_id));

-- ISMS
CREATE TABLE IF NOT EXISTS risks (id INTEGER PRIMARY KEY, ref TEXT, title TEXT NOT NULL, asset TEXT NOT NULL, threat TEXT NOT NULL, vulnerability TEXT,
  likelihood INTEGER NOT NULL, impact INTEGER NOT NULL, score INTEGER NOT NULL, treatment TEXT NOT NULL CHECK (treatment IN ('mitigate','accept','transfer','avoid')),
  treatment_plan TEXT, controls TEXT, owner_id INTEGER REFERENCES employees(id), res_likelihood INTEGER, res_impact INTEGER, res_score INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','treating','accepted','closed')), review_date TEXT, accepted_by INTEGER REFERENCES employees(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS incidents (id INTEGER PRIMARY KEY, ref TEXT, kind TEXT NOT NULL CHECK (kind IN ('Security incident','Nonconformity','Near miss','Improvement')), title TEXT NOT NULL, description TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'Low' CHECK (severity IN ('Low','Medium','High','Critical')),
  status TEXT NOT NULL DEFAULT 'reported' CHECK (status IN ('reported','investigating','contained','closed')),
  reported_by INTEGER REFERENCES employees(id), reported_at TEXT NOT NULL, owner_id INTEGER REFERENCES employees(id),
  root_cause TEXT, containment TEXT, personal_data_involved INTEGER NOT NULL DEFAULT 0, closed_at TEXT, closure_note TEXT);
CREATE TABLE IF NOT EXISTS corrective_actions (id INTEGER PRIMARY KEY, ref TEXT, source_type TEXT NOT NULL, source_id INTEGER, description TEXT NOT NULL,
  owner_id INTEGER REFERENCES employees(id), due_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','done','verified')),
  completed_at TEXT, effectiveness_note TEXT, verified_by INTEGER REFERENCES employees(id), verified_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audits (id INTEGER PRIMARY KEY, ref TEXT, title TEXT NOT NULL, scope TEXT NOT NULL, clause_refs TEXT, planned_date TEXT NOT NULL,
  auditor_id INTEGER REFERENCES employees(id), status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_progress','completed')), summary TEXT, conducted_on TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_findings (id INTEGER PRIMARY KEY, audit_id INTEGER NOT NULL REFERENCES audits(id), kind TEXT NOT NULL CHECK (kind IN ('major_nc','minor_nc','ofi','conformity')),
  clause TEXT, description TEXT NOT NULL, ca_id INTEGER REFERENCES corrective_actions(id));
CREATE TABLE IF NOT EXISTS management_reviews (id INTEGER PRIMARY KEY, review_date TEXT NOT NULL, attendees TEXT NOT NULL, inputs TEXT NOT NULL, outputs TEXT, decisions TEXT,
  kpi_snapshot TEXT, status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','final')), created_by INTEGER REFERENCES employees(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS isms_records (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT, owner_id INTEGER REFERENCES employees(id),
  measure TEXT, target TEXT, status TEXT NOT NULL DEFAULT 'active', review_date TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS soa_controls (id TEXT PRIMARY KEY, name TEXT NOT NULL, theme TEXT NOT NULL, applicable INTEGER NOT NULL DEFAULT 1, justification TEXT,
  status TEXT NOT NULL DEFAULT 'implemented' CHECK (status IN ('implemented','partial','planned','not_applicable')), kind TEXT NOT NULL, implementation TEXT, location TEXT);
CREATE TABLE IF NOT EXISTS access_reviews (id INTEGER PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed')),
  created_by INTEGER REFERENCES employees(id), created_at TEXT NOT NULL, completed_at TEXT);
CREATE TABLE IF NOT EXISTS access_review_items (id INTEGER PRIMARY KEY, review_id INTEGER NOT NULL REFERENCES access_reviews(id) ON DELETE CASCADE, employee_id INTEGER NOT NULL REFERENCES employees(id),
  role_snapshot TEXT NOT NULL, last_login TEXT, reviewer_id INTEGER REFERENCES employees(id), decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','keep','change','revoke')), note TEXT, decided_at TEXT);
CREATE TABLE IF NOT EXISTS jml_events (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), kind TEXT NOT NULL CHECK (kind IN ('joiner','mover','leaver')),
  detail TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed')), confirmed_by INTEGER REFERENCES employees(id), confirmed_at TEXT);
-- Background verification (BGV). Confidential: the employee and HR only. Personal values live in AES-GCM encrypted blobs; only statuses are plain (for the HR queue).
CREATE TABLE IF NOT EXISTS bgv_records (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL UNIQUE REFERENCES employees(id),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','correction','complete')),
  position TEXT, data_enc TEXT, review_enc TEXT, checks TEXT,
  recommendation TEXT CHECK (recommendation IS NULL OR recommendation IN ('cleared','not_recommended','pending')), verification_date TEXT,
  consent_at TEXT, consent_version TEXT, submitted_at TEXT, correction_note TEXT, correction_count INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT, verified_by INTEGER REFERENCES employees(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bgv_files (id INTEGER PRIMARY KEY, bgv_id INTEGER NOT NULL REFERENCES bgv_records(id) ON DELETE CASCADE, doc_type TEXT NOT NULL, description TEXT,
  file_name TEXT NOT NULL, file_path TEXT NOT NULL, file_sha256 TEXT NOT NULL, uploaded_by INTEGER REFERENCES employees(id), uploaded_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS setup_sheets (task_id INTEGER PRIMARY KEY REFERENCES checklist_tasks(id) ON DELETE CASCADE, data TEXT NOT NULL, updated_by INTEGER REFERENCES employees(id), updated_at TEXT NOT NULL);
-- joining set-up sheets, one per employee and item (email, unmaze, basecamp, dropbox, system), independent of onboarding checklists; setup_sheets above is the old per-task table, now read only by the one-time migration
CREATE TABLE IF NOT EXISTS employee_setup (employee_id INTEGER NOT NULL REFERENCES employees(id), item TEXT NOT NULL CHECK (item IN ('email','unmaze','basecamp','dropbox','system')), status TEXT NOT NULL CHECK (status IN ('pending','done','not_applicable')), done_on TEXT, data TEXT NOT NULL DEFAULT '{}', updated_by INTEGER REFERENCES employees(id), updated_at TEXT NOT NULL, PRIMARY KEY (employee_id, item));
CREATE TABLE IF NOT EXISTS retention_rules (entity TEXT PRIMARY KEY, label TEXT NOT NULL, retain_months INTEGER NOT NULL, action TEXT NOT NULL CHECK (action IN ('delete','anonymise','retain')), basis TEXT, last_run TEXT);

-- Tamper-evident audit log (A.8.15). Append-only: UPDATE/DELETE blocked by triggers; rows chained with HMAC.
CREATE TABLE IF NOT EXISTS audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor_id INTEGER, actor_label TEXT NOT NULL, action TEXT NOT NULL,
  entity TEXT, entity_id TEXT, detail TEXT, ip TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

CREATE INDEX IF NOT EXISTS idx_leave_emp ON leave_requests(employee_id, status);
CREATE INDEX IF NOT EXISTS idx_att_emp ON attendance(employee_id, date);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON checklist_tasks(assignee_id, status);

-- Company workbook ("Employee Database") registers
CREATE TABLE IF NOT EXISTS employee_extra (employee_id INTEGER PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  qualification TEXT, experience TEXT, team TEXT, group_label TEXT, device TEXT, remarks TEXT,
  bgv_date TEXT, bgv_prepared TEXT, bgv_signed TEXT, nda_prepared TEXT, nda_emp_signed TEXT, nda_witness_signed TEXT, nda_scanned TEXT);
CREATE TABLE IF NOT EXISTS employee_docs (employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, doc TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (employee_id, doc));
CREATE TABLE IF NOT EXISTS tool_access (employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, tool TEXT NOT NULL, granted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (employee_id, tool));
CREATE TABLE IF NOT EXISTS clients (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL COLLATE NOCASE, status TEXT NOT NULL DEFAULT 'Existing', team TEXT, url TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS client_staff (id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE, employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
  resource TEXT, assigned INTEGER NOT NULL DEFAULT 0, access_level INTEGER, access_granted INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS ux_client_staff ON client_staff(client_id, COALESCE(employee_id, 0), COALESCE(resource, ''));
-- Client operations (OPS)
CREATE TABLE IF NOT EXISTS ops_fields (kind TEXT NOT NULL, key TEXT NOT NULL, grp TEXT NOT NULL, label TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, key));
CREATE TABLE IF NOT EXISTS ops_client (client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE, doe TEXT, checks TEXT NOT NULL DEFAULT '{}', remarks TEXT);
CREATE TABLE IF NOT EXISTS ops_client_master (client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE, contact_person TEXT, partner TEXT, delivery_head TEXT, project_lead TEXT, accounting_support TEXT, category TEXT, service_type TEXT, fees REAL, msme TEXT, msme_number TEXT, mandate_start TEXT, project_support_1 TEXT, project_support_2 TEXT);
CREATE TABLE IF NOT EXISTS ops_choices (kind TEXT NOT NULL, value TEXT NOT NULL, head TEXT, sort INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, value));
CREATE TABLE IF NOT EXISTS ops_notes (key TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ops_msme (id INTEGER PRIMARY KEY, legal_name TEXT UNIQUE NOT NULL COLLATE NOCASE, msme TEXT, enterprise_type TEXT, udyam_no TEXT, cert_copy TEXT, client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL);
-- Client onboarding checklist and client exit form: one row per item, one sign-off per client and kind
CREATE TABLE IF NOT EXISTS ops_check (client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE, kind TEXT NOT NULL, item TEXT NOT NULL, label TEXT, status TEXT NOT NULL DEFAULT '', comment TEXT, sort INTEGER NOT NULL DEFAULT 0,
  updated_by INTEGER REFERENCES employees(id), updated_at TEXT, PRIMARY KEY (client_id, kind, item));
CREATE TABLE IF NOT EXISTS ops_signoff (client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE, kind TEXT NOT NULL, exit_date TEXT, reason TEXT, signed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL, signed_on TEXT,
  updated_by INTEGER REFERENCES employees(id), updated_at TEXT, PRIMARY KEY (client_id, kind));
CREATE TABLE IF NOT EXISTS ops_exit_removal (id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE, employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE, person TEXT, system TEXT NOT NULL,
  removed_on TEXT NOT NULL, removed_by INTEGER REFERENCES employees(id));
CREATE TABLE IF NOT EXISTS ops_weekly (client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE, week TEXT NOT NULL, metric TEXT NOT NULL, value TEXT NOT NULL,
  updated_by INTEGER REFERENCES employees(id), updated_at TEXT, PRIMARY KEY (client_id, week, metric));
-- the day the weekly meeting for a week was held (one per week, for all clients)
CREATE TABLE IF NOT EXISTS ops_meeting (week TEXT PRIMARY KEY, meeting_date TEXT NOT NULL, updated_by INTEGER REFERENCES employees(id) ON DELETE SET NULL, updated_at TEXT);
-- TEAM weekly meeting: one set of minutes per team per week, with its agenda lines and action items
CREATE TABLE IF NOT EXISTS ops_minutes (id INTEGER PRIMARY KEY, week TEXT NOT NULL, team TEXT NOT NULL, meeting_date TEXT, start_time TEXT, chaired_by TEXT, recorded_by TEXT, present TEXT NOT NULL DEFAULT '[]', absent TEXT, other_matters TEXT, next_meeting TEXT,
  updated_by INTEGER REFERENCES employees(id) ON DELETE SET NULL, updated_at TEXT, UNIQUE (week, team));
CREATE TABLE IF NOT EXISTS ops_minute_items (id INTEGER PRIMARY KEY, minutes_id INTEGER NOT NULL REFERENCES ops_minutes(id) ON DELETE CASCADE, sort INTEGER NOT NULL DEFAULT 0, topic TEXT, discussion TEXT, action TEXT, owner TEXT, due TEXT, status TEXT NOT NULL DEFAULT 'open');
CREATE TABLE IF NOT EXISTS ops_fixed (client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE, metric TEXT NOT NULL, value TEXT NOT NULL,
  updated_by INTEGER REFERENCES employees(id), updated_at TEXT, PRIMARY KEY (client_id, metric));
CREATE TABLE IF NOT EXISTS ops_mfa_person (id INTEGER PRIMARY KEY, person TEXT UNIQUE NOT NULL, employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS ops_mfa (person_id INTEGER NOT NULL REFERENCES ops_mfa_person(id) ON DELETE CASCADE, system TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (person_id, system));
CREATE TABLE IF NOT EXISTS ops_access_col (id INTEGER PRIMARY KEY, system TEXT NOT NULL, person TEXT NOT NULL, employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE, sort INTEGER NOT NULL DEFAULT 0, UNIQUE (system, person));
CREATE TABLE IF NOT EXISTS ops_access_row (id INTEGER PRIMARY KEY, system TEXT NOT NULL, item TEXT NOT NULL, team TEXT, client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL, sort INTEGER NOT NULL DEFAULT 0, UNIQUE (system, item));
CREATE TABLE IF NOT EXISTS ops_access_cell (row_id INTEGER NOT NULL REFERENCES ops_access_row(id) ON DELETE CASCADE, col_id INTEGER NOT NULL REFERENCES ops_access_col(id) ON DELETE CASCADE, value TEXT NOT NULL, given TEXT, PRIMARY KEY (row_id, col_id));
CREATE TABLE IF NOT EXISTS training_feedback (id INTEGER PRIMARY KEY, training_id INTEGER REFERENCES trainings(id) ON DELETE SET NULL, employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  respondent TEXT, submitted_at TEXT, ratings TEXT NOT NULL, comments TEXT);
CREATE TABLE IF NOT EXISTS training_feedback_status (training_id INTEGER NOT NULL REFERENCES trainings(id) ON DELETE CASCADE, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, status TEXT NOT NULL, PRIMARY KEY (training_id, employee_id));
CREATE TABLE IF NOT EXISTS training_plan (id INTEGER PRIMARY KEY, topic TEXT NOT NULL, target_date TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS conduct_records (id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('disciplinary','absconding')), employee_id INTEGER REFERENCES employees(id), name TEXT,
  incident_date TEXT, type TEXT, description TEXT, action TEXT, manager TEXT, status TEXT NOT NULL DEFAULT 'open', remarks TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conduct_reviews (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, review_date TEXT NOT NULL, comments TEXT);
CREATE TABLE IF NOT EXISTS escalation_matrix (id INTEGER PRIMARY KEY, sno INTEGER, issue TEXT NOT NULL, severity TEXT, initial TEXT, level2 TEXT, response TEXT, resolution TEXT, trigger_cond TEXT, channel TEXT, owner TEXT, remarks TEXT);
CREATE TABLE IF NOT EXISTS job_descriptions (role TEXT PRIMARY KEY, sort INTEGER NOT NULL DEFAULT 0, qualification TEXT, experience TEXT, requirements TEXT, salary TEXT, responsibilities TEXT);
CREATE TABLE IF NOT EXISTS hr_registers (id INTEGER PRIMARY KEY, sno INTEGER, name TEXT NOT NULL, sheet_ref TEXT, module_path TEXT, last_updated TEXT, comments TEXT, frequency TEXT, next_due TEXT);
CREATE TABLE IF NOT EXISTS exit_analysis (id INTEGER PRIMARY KEY, review_date TEXT, quarter TEXT, employees TEXT, comments TEXT);

CREATE TABLE IF NOT EXISTS appraisal_params (id INTEGER PRIMARY KEY, designation TEXT NOT NULL, sort INTEGER NOT NULL, parameter TEXT NOT NULL, expectation TEXT, measurement TEXT, active INTEGER NOT NULL DEFAULT 1, UNIQUE (designation, sort));
CREATE TABLE IF NOT EXISTS appraisal_scores (id INTEGER PRIMARY KEY, appraisal_id INTEGER NOT NULL REFERENCES appraisals(id) ON DELETE CASCADE, sort INTEGER NOT NULL, parameter TEXT NOT NULL, expectation TEXT, measurement TEXT,
  self_rating INTEGER CHECK (self_rating BETWEEN 1 AND 4), self_comment TEXT, mgr_rating INTEGER CHECK (mgr_rating BETWEEN 1 AND 4), mgr_comment TEXT, UNIQUE (appraisal_id, sort));
CREATE TABLE IF NOT EXISTS org_chart_versions (id INTEGER PRIMARY KEY, version TEXT NOT NULL UNIQUE, effective_date TEXT NOT NULL, author_id INTEGER, author_name TEXT NOT NULL, approver_id INTEGER, approver_name TEXT NOT NULL,
  change_details TEXT NOT NULL, snapshot TEXT, headcount INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS org_chart_files (id INTEGER PRIMARY KEY, version_id INTEGER NOT NULL REFERENCES org_chart_versions(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK (kind IN ('pptx','image')),
  file_name TEXT NOT NULL, file_mime TEXT NOT NULL, file_path TEXT NOT NULL, file_sha256 TEXT NOT NULL, UNIQUE (version_id, kind));
`;
