// Loads the company's "Employee Database" workbook into the HR app and removes the demo employees (and the records that hang off them).
//   npm run import:employees -- "<path to .xlsx>" [--config data/import-config.json] [--dry-run]
// No personal data lives in this script: names, designations, dates etc. are read from the workbook at run time, and the few person-specific
// rules (aliases between sheets, partner roles, known e-mail addresses) come from the git-ignored config file.
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, all, get, run, tx, db } from '../src/db.ts';
import { config as appConfig } from '../src/config.ts';
import { audit } from '../src/audit.ts';
import { setPassword, generateTempPassword } from '../src/auth.ts';
import { nextEmpCode } from '../src/lib.ts';
import { iso, today, addDays } from '../src/clock.ts';

const args = process.argv.slice(2);
const xlsx = args.find((a) => !a.startsWith('--') && a.toLowerCase().endsWith('.xlsx'));
const cfgPath = args.includes('--config') ? args[args.indexOf('--config') + 1] : 'data/import-config.json';
const DRY = args.includes('--dry-run');
if (!xlsx) { console.error('Usage: npm run import:employees -- "<workbook.xlsx>" [--config file] [--dry-run]'); process.exit(1); }
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
  keepEmail: string; hrOwner: string; aliases: Record<string, string>; clientAliases: Record<string, string>; emails: Record<string, string>;
  split: Record<string, [string, string]>; ignore: string[]; resources: string[];
  partners: Array<{ name: string; first: string; last: string; designation: string; role: 'hr' | 'manager' | 'employee'; reportsTo: string | null; existing?: boolean }>;
  dhReportsTo: string; unassignedReportsTo: string;
};

/* ---------- reading the workbook ---------- */
const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile(xlsx);
type Cell = string | number | boolean | null;
const cellVal = (v: any): Cell => {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') { if ('result' in v) return cellVal(v.result); if ('richText' in v) return v.richText.map((t: any) => t.text).join(''); if ('text' in v) return cellVal(v.text); if ('error' in v) return null; }
  return typeof v === 'string' ? (v.trim() === '' ? null : v.trim()) : v;
};
/** rows[r][c] with 1-based row number r and 0-based column c (column A = 0) */
function sheet(name: string): Cell[][] {
  const ws = wb.getWorksheet(name); const rows: Cell[][] = [];
  if (!ws) { console.warn(`! sheet not found: ${name}`); return rows; }
  ws.eachRow({ includeEmpty: false }, (row, n) => { rows[n] = row.values ? (row.values as any[]).slice(1).map(cellVal) : []; });
  return rows;
}
const str = (v: Cell | undefined) => (v == null ? '' : String(v).trim());
const dt = (v: Cell | undefined) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const warnings: string[] = [];

/* ---------- people ---------- */
interface Person { name: string; first: string; last: string; designation: string; join: string | null; exit: string | null; type: string; qualification?: string | null; experience?: string | null;
  docs: Record<string, string>; remarks: string[]; groupLabel?: string; team?: string | null; role: 'hr' | 'manager' | 'employee'; partner?: boolean; manager?: string | null; id?: number;
  bgv?: Record<string, any>; nda?: Record<string, any>; device?: string | null; }
const people = new Map<string, Person>(); // by key(canonical name)
const normDesig = (d: string) => (/^(sr\.?|senior)\s*associate$/i.test(d.trim()) ? 'Sr. Associate' : d.trim());
const splitName = (name: string): [string, string] => { if (cfg.split[name]) return cfg.split[name]; const i = name.indexOf(' '); return i < 0 ? [name, ''] : [name.slice(0, i), name.slice(i + 1)]; };
const addPerson = (p: Partial<Person> & { name: string }) => { const [f, l] = splitName(p.name); const x: Person = { first: f, last: l, designation: '', join: null, exit: null, type: 'Full-time', docs: {}, remarks: [], role: 'employee', ...p } as Person; people.set(key(p.name), x); return x; };

const empList = sheet('Emp List');
const DOC_COLS: Array<[number, string]> = [[6, 'Aadhar'], [7, 'PAN'], [8, 'UAN'], [9, 'Bank details'], [10, 'Offer letter'], [11, 'Past employer relieving letter'], [12, '10th marksheet'], [13, '12th marksheet'], [14, 'UG certificate'], [15, 'PG certificate'], [16, 'Professional certificate'], [17, 'Increment letter'], [18, 'Signed NDA']];
for (let r = 3; r < empList.length; r++) {
  const row = empList[r]; if (!row || !str(row[0])) continue;
  const name = str(row[0]); const join = dt(row[1]), exit = dt(row[2]);
  const docs: Record<string, string> = {}; for (const [c, label] of DOC_COLS) if (row[c] != null) docs[label] = str(row[c]);
  const prev = people.get(key(name));
  const mine = { name, designation: normDesig(str(row[3])), join, exit, qualification: str(row[4]) || null, experience: str(row[5]) || null, docs };
  if (prev) { // the same person appears twice (left and re-joined): keep the later spell, note the earlier one
    const [later, earlier] = (prev.join ?? '') >= (join ?? '') ? [prev, mine] : [mine, prev];
    const p = addPerson({ ...later, name } as any); p.remarks.push(`Earlier tenure: ${earlier.join ?? '?'} to ${earlier.exit ?? '?'}`); continue;
  }
  addPerson(mine);
}
for (const pt of cfg.partners) { if (!people.has(key(pt.name))) addPerson({ name: pt.name, first: pt.first, last: pt.last, designation: pt.designation, role: pt.role, partner: true }); else Object.assign(people.get(key(pt.name))!, { designation: pt.designation, role: pt.role, partner: true }); const p = people.get(key(pt.name))!; p.first = pt.first; p.last = pt.last; p.partner = true; p.role = pt.role; }

/** Match a name used in any sheet to a person. */
const aliasMap = new Map(Object.entries(cfg.aliases).map(([a, c]) => [key(a), key(c)]));
const unresolved = new Set<string>();
function resolve(raw: string, quiet = false): Person | null {
  let k = key(raw.includes('@') ? raw.split('@')[0] : raw); if (!k) return null;
  if (cfg.resources.map(key).includes(k)) return null;
  if (aliasMap.has(k)) k = aliasMap.get(k)!;
  if (people.has(k)) return people.get(k)!;
  const hits = [...people.entries()].filter(([ck]) => ck.startsWith(k) || k.startsWith(ck));
  if (hits.length === 1) return hits[0][1];
  if (!quiet && !cfg.ignore.map(key).includes(k)) unresolved.add(raw);
  return null;
}

/* induction sheet: employment nature, device, and people missing from the Emp List */
const induction = sheet('Emp Induction Checklist');
const recruit = sheet('Recruitment Tracker');
const recruitHeader = recruit[2] ?? [], recruitRole = recruit[3] ?? [];
for (let r = 3; r < induction.length; r++) {
  const row = induction[r]; if (!row || !str(row[1])) continue; const name = str(row[1]);
  let p = resolve(name, true);
  if (!p) { // not in the Emp List: build the record from the induction sheet (designation from the recruitment tracker header)
    const col = recruitHeader.findIndex((h, i) => i >= 3 && h && key(str(h)) === key(name));
    p = addPerson({ name, designation: col >= 0 ? str(recruitRole[col]) : 'Consultant', join: dt(row[3]) });
    const sp = cfg.split[name]; if (sp) { p.first = sp[0]; p.last = sp[1]; }
    warnings.push(`${name}: not in the Emp List; created from the induction sheet`);
  }
  p.type = /part/i.test(str(row[2])) ? 'Part-time' : 'Full-time'; if (!p.join) p.join = dt(row[3]); p.device = str(row[9]) || null;
}

/* exit tracker: last working days (fills missing exit dates; extra rows are earlier spells) */
const exitRows: Array<{ p: Person; lwd: string | null; prep: string | null; signed: string | null; interview: string | null }> = [];
const exitSheet = sheet('Exit Checklist status');
for (let r = 3; r < exitSheet.length; r++) {
  const row = exitSheet[r]; if (!row || !str(row[1])) continue; const p = resolve(str(row[1]));
  if (!p) continue; const lwd = dt(row[2]);
  exitRows.push({ p, lwd, prep: str(row[3]) || null, signed: str(row[4]) || null, interview: str(row[5]) || null });
  if (lwd && !p.exit && p.join && lwd > p.join) p.exit = lwd;
  else if (lwd && p.exit && lwd !== p.exit && p.exit) { if (lwd < (p.join ?? '')) p.remarks.push(`Earlier tenure ended ${lwd}`); else warnings.push(`${p.name}: exit date ${p.exit} in Emp List vs ${lwd} in Exit tracker (Emp List used)`); }
}

/* BGV and NDA */
for (const [sheetName, fields, kind] of [['BGV Check status', [2, 3, 4], 'bgv'], ['NDA Status', [1, 2, 3, 4, 5], 'nda']] as const) {
  const rows = sheet(sheetName); const nameCol = kind === 'bgv' ? 1 : 0;
  for (let r = 3; r < rows.length; r++) { const row = rows[r]; if (!row || !str(row[nameCol])) continue; const p = resolve(str(row[nameCol])); if (!p) continue;
    if (kind === 'bgv') p.bgv = { date: dt(row[2]), prepared: str(row[3]) || null, signed: str(row[4]) || null };
    else { const cur = p.nda ?? {}; p.nda = { prepared: str(row[2]) || cur.prepared || null, emp: str(row[3]) || cur.emp || null, witness: str(row[4]) || cur.witness || null, scanned: str(row[5]) || cur.scanned || null }; } }
  void fields;
}

/* ---------- clients, teams ---------- */
interface Client { name: string; status: string; team: string | null; url: string | null; note?: string }
const clients = new Map<string, Client>();
const caMap = new Map(Object.entries(cfg.clientAliases).map(([a, c]) => [key(a), key(c)]));
function clientFor(raw: string, create: Partial<Client> | null): Client | null {
  let k = key(raw); if (caMap.has(k)) k = caMap.get(k)!;
  if (clients.has(k)) return clients.get(k)!;
  const hits = [...clients.entries()].filter(([ck]) => k.length >= 4 && (ck.includes(k) || k.includes(ck)));
  if (hits.length === 1) return hits[0][1];
  if (!create) return null;
  const c: Client = { name: raw, status: 'Existing', team: null, url: null, ...create }; clients.set(k, c); return c;
}
const staffing: Array<{ client: Client; person: Person | null; resource: string | null; assigned?: boolean; level?: number | null; granted?: boolean }> = [];
// recruitment tracker: who is on which client
for (let r = 4; r < recruit.length; r++) {
  const row = recruit[r]; if (!row || !str(row[2])) continue;
  const c = clientFor(str(row[2]), { name: str(row[2]), status: str(row[1]) || 'Existing' })!; c.status = str(row[1]) || c.status;
  for (let col = 3; col < recruitHeader.length; col++) if (str(row[col]).toUpperCase() === 'X') {
    const label = str(recruitHeader[col]); const p = resolve(label);
    staffing.push({ client: c, person: p, resource: p ? null : label, assigned: true });
  }
}
// system access (current sheet): team per client, access level per person
const sysNew = sheet('System access - new'); const sysHead = sysNew[2] ?? [];
for (let r = 3; r < sysNew.length; r++) {
  const row = sysNew[r]; if (!row || !str(row[1])) continue;
  const c = clientFor(str(row[1]), { name: str(row[1]), status: 'Existing' })!; c.team = str(row[3]) || c.team; c.url = str(row[2]) || c.url;
  for (let col = 4; col < sysHead.length; col++) { const m = /level\s*(\d)/i.exec(str(row[col])); if (!m) continue; const p = resolve(str(sysHead[col]));
    if (p) staffing.push({ client: c, person: p, resource: null, level: Number(m[1]), granted: true }); }
}
// hidden "System Access" sheet: tool access per person, and older per-client access
const sysOld = sheet('System Access'); const oldHead = sysOld[4] ?? [];
const tools: Array<{ p: Person; tool: string; granted: boolean }> = [];
let inClients = false;
for (let r = 5; r < sysOld.length; r++) {
  const row = sysOld[r]; if (!row) continue; const label = str(row[1]); if (!label) continue;
  if (/unmaze/i.test(label) && row.slice(2).every((v) => v == null)) { inClients = true; continue; }
  for (let col = 2; col < oldHead.length; col++) { const p = resolve(str(oldHead[col])); if (!p) continue; const v = row[col];
    if (!inClients) { if (v != null) tools.push({ p, tool: label, granted: v === true }); }
    else if (v === true && !/^urban habitats$/i.test(label)) { const c = clientFor(label, { name: label, status: 'Not tracked' })!; staffing.push({ client: c, person: p, resource: null, granted: true }); }
    else if (v === true) tools.push({ p, tool: 'Unmaze Application', granted: true }); }
}
for (let r = 3; r < induction.length; r++) { const row = induction[r]; if (!row || !str(row[1])) continue; const p = resolve(str(row[1]), true); if (!p) continue;
  for (const [col, tool] of [[5, 'Email'], [6, 'Unmaze Application'], [7, 'Basecamp'], [8, 'Dropbox']] as const) if (row[col] != null) tools.push({ p, tool, granted: /^yes$/i.test(str(row[col])) }); }

// teams: skill-matrix department when it is a team; otherwise the team of the clients a person is assigned to; Delivery Heads lead the team of their clients
const skillSheet = sheet('Skill matrix'); const SKILL_HEAD = skillSheet[8] ?? [];
const clientTeamKnown = (c: Client) => c.team;
const votes = (p: Person) => { const v: Record<string, number> = {}; for (const s of staffing) if (s.person === p && s.assigned && s.client.team) v[s.client.team] = (v[s.client.team] ?? 0) + 1; return v; };
const top = (v: Record<string, number>) => Object.entries(v).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
for (let r = 9; r < skillSheet.length; r++) { const row = skillSheet[r]; if (!row || !str(row[0])) continue; const p = resolve(str(row[0])); if (!p) continue; p.groupLabel = str(row[2]) || undefined; if (/^(venus|falcon)$/i.test(str(row[2]))) p.team = str(row[2]); }
const isDH = (p: Person) => /delivery head/i.test(p.designation);
for (const p of people.values()) if (isDH(p) && !p.team) p.team = top(votes(p));
for (const c of clients.values()) if (!clientTeamKnown(c)) { const dhs = new Set<string>(staffing.filter((s) => s.client === c && s.person && isDH(s.person) && s.person.team).map((s) => s.person!.team as string)); if (dhs.size === 1) c.team = [...dhs][0]; }
for (const p of people.values()) if (!p.team && !p.partner && !p.exit) p.team = top(votes(p));

/* reporting lines and roles */
const byName = (n: string) => people.get(key(n));
for (const p of people.values()) {
  if (p.partner) { p.manager = cfg.partners.find((x) => key(x.name) === key(p.name))?.reportsTo ?? null; continue; }
  if (p.exit) { p.manager = null; continue; }
  const lead = p.team ? [...people.values()].find((x) => isDH(x) && x.team === p.team && !x.exit && x !== p) : undefined;
  p.manager = isDH(p) ? cfg.dhReportsTo : lead ? lead.name : cfg.unassignedReportsTo;
}
for (const p of people.values()) if (!p.partner && !p.exit) { const hasReports = [...people.values()].some((x) => x.manager === p.name && !x.exit); p.role = hasReports ? 'manager' : 'employee'; }
const dept = (p: Person) => p.partner ? 'Partners' : p.exit && !p.team ? 'Not recorded' : p.team ?? (/engineer|developer|software/i.test(p.designation) ? 'IT' : 'Unassigned');

/* ---------- write ---------- */
const trainingSheet = sheet('Training Tracker'); const fbStatus = sheet('Emp training feedback tracker'); const forms = sheet('Form Responses 1');
const perf = sheet('Perf Assessment Tracker'); const jd = sheet('Job Description'); const esc = sheet('IT Escalation Matrix');
const master = sheet('Master Checklist'); const exAn = sheet('Exit Interview Analysis'); const disc = sheet('Disciplinary tracker'); const absc = sheet('List of absconding emp');
const counts: Record<string, number> = {};

openDb();
// backup first (the file stays inside the git-ignored data folder)
if (!DRY) { const bdir = path.join(path.dirname(appConfig.dbFile), 'backups'); fs.mkdirSync(bdir, { recursive: true }); const f = path.join(bdir, `hr-before-import-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); fs.copyFileSync(appConfig.dbFile, f); console.log('Backup written:', f); }

try {
  tx(() => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    const keep = get<{ id: number }>('SELECT id FROM employees WHERE email = ? COLLATE NOCASE', cfg.keepEmail); if (!keep) throw new Error(`Keep-account ${cfg.keepEmail} not found`);
    const oldIds = all<{ id: number }>('SELECT id FROM employees WHERE id != ?', keep.id).map((r) => r.id);
    const actor = { id: keep.id, label: `import-employee-database script`, ip: null as string | null };

    // 1. employees
    const used = new Set(all<{ email: string }>('SELECT email FROM employees').map((r) => r.email.toLowerCase()));
    const emailFor = (p: Person) => { const known = Object.entries(cfg.emails).find(([n]) => key(n) === key(p.name))?.[1]; let e = (known ?? `${key(p.first)}${p.last ? '.' + key(p.last) : ''}@pending.invalid`).toLowerCase(); let i = 2; while (used.has(e)) e = e.replace(/(\.\w+)?@/, (m) => `${i++}${m}`); used.add(e); return e; };
    for (const p of people.values()) {
      const ex = cfg.partners.find((x) => key(x.name) === key(p.name) && x.existing);
      if (ex) { // the app account that already exists (kept)
        run('UPDATE employees SET first_name=?, last_name=?, designation=?, department=?, role=?, employment_type=? WHERE id=?', p.first, p.last, p.designation, dept(p), p.role, 'Full-time', keep.id); p.id = keep.id; continue; }
      const left = !!p.exit;
      const r = run(`INSERT INTO employees (code, first_name, last_name, email, designation, department, location, employment_type, join_date, role, status, last_working_day, left_at, must_change_pw, is_active, created_at)
        VALUES (?,?,?,?,?,?,'Chennai',?,?,?,?,?,?,1,?,?)`, nextEmpCode(), p.first, p.last, emailFor(p), p.designation || 'Not recorded', dept(p), p.type, p.join ?? today(), p.role, left ? 'left' : 'active', p.exit, p.exit, left ? 0 : 1, iso());
      p.id = r.id; if (!p.join) p.remarks.push('Joining date not in the workbook; set to the import date. Please correct.');
      setPassword(r.id, generateTempPassword() + generateTempPassword(), true); // unknown to everyone: HR issues a temporary password when the real e-mail is known
    }
    for (const p of people.values()) { const m = p.manager ? byName(p.manager)?.id ?? null : null; run('UPDATE employees SET manager_id = ? WHERE id = ?', m, p.id!); if (p.exit) run('UPDATE employees SET manager_id = NULL WHERE id = ?', p.id!); }
    counts.employees = people.size;

    // 2. remove the demo employees and what hangs off them
    const aparna = byName(cfg.hrOwner)!.id!;
    const IN = `(${oldIds.join(',') || 'NULL'})`;
    const REASSIGN: Record<string, string[]> = { documents: ['owner_id'], document_versions: ['created_by', 'approved_by'], risks: ['owner_id', 'accepted_by'], incidents: ['owner_id', 'reported_by'], corrective_actions: ['owner_id', 'verified_by'], audits: ['auditor_id'], management_reviews: ['created_by'], isms_records: ['owner_id'] };
    const second = new Set(['approved_by', 'accepted_by', 'verified_by', 'auditor_id']);
    const tables = all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    for (const { name } of tables) {
      if (name === 'employees') continue;
      const fks = all<any>(`PRAGMA foreign_key_list(${name})`).filter((f) => f.table === 'employees').map((f) => f.from as string);
      if (name === 'password_history' || name === 'recovery_codes') fks.push('employee_id');
      if (!fks.length) continue;
      if (REASSIGN[name]) for (const c of fks) run(`UPDATE ${name} SET ${c} = ? WHERE ${c} IN ${IN}`, second.has(c) ? aparna : keep.id);
      else run(`DELETE FROM ${name} WHERE ${fks.map((c) => `${c} IN ${IN}`).join(' OR ')}`);
    }
    run('DELETE FROM appraisal_cycles'); run('DELETE FROM trainings'); run('DELETE FROM role_requirements'); run('DELETE FROM skills'); run('DELETE FROM access_reviews');
    run(`UPDATE employees SET manager_id = NULL WHERE manager_id IN ${IN}`);
    run(`DELETE FROM employees WHERE id IN ${IN}`);
    counts.demo_employees_removed = oldIds.length;

    // 3. leave entitlements for the current year
    const Y = Number(today().slice(0, 4));
    for (const p of people.values()) if (!p.exit) for (const t of all('SELECT * FROM leave_types WHERE requires_balance = 1')) run('INSERT OR IGNORE INTO leave_entitlements (employee_id, leave_type_id, year, days, note) VALUES (?,?,?,?,?)', p.id!, t.id, Y, t.annual_days, 'annual grant (import)');

    // 4. employee file: extras, documents, BGV/NDA, tool access
    let docRows = 0;
    for (const p of people.values()) {
      run(`INSERT INTO employee_extra (employee_id, qualification, experience, team, group_label, device, remarks, bgv_date, bgv_prepared, bgv_signed, nda_prepared, nda_emp_signed, nda_witness_signed, nda_scanned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        p.id!, p.qualification ?? null, p.experience ?? null, p.team ?? null, p.groupLabel ?? null, p.device ?? null, p.remarks.join('\n') || null, p.bgv?.date ?? null, p.bgv?.prepared ?? null, p.bgv?.signed ?? null, p.nda?.prepared ?? null, p.nda?.emp ?? null, p.nda?.witness ?? null, p.nda?.scanned ?? null);
      for (const [doc, status] of Object.entries(p.docs)) { run('INSERT INTO employee_docs (employee_id, doc, status) VALUES (?,?,?)', p.id!, doc, status); docRows++; }
    }
    for (const t of tools) run('INSERT INTO tool_access (employee_id, tool, granted) VALUES (?,?,?) ON CONFLICT(employee_id, tool) DO UPDATE SET granted = excluded.granted', t.p.id!, t.tool, t.granted);
    counts.documents_checklist_rows = docRows; counts.tool_access = tools.length;

    // 5. clients and staffing
    for (const c of clients.values()) { const r = run('INSERT INTO clients (name, status, team, url, note) VALUES (?,?,?,?,?)', c.name, c.status, c.team, c.url, c.note ?? null); (c as any).id = r.id; }
    for (const s of staffing) {
      const cid = (s.client as any).id as number; const eid = s.person?.id ?? null; const res = s.person ? null : s.resource;
      const ex = get('SELECT id FROM client_staff WHERE client_id = ? AND COALESCE(employee_id,0) = COALESCE(?,0) AND COALESCE(resource,\'\') = COALESCE(?,\'\')', cid, eid, res);
      if (ex) run('UPDATE client_staff SET assigned = MAX(assigned, ?), access_level = COALESCE(?, access_level), access_granted = MAX(access_granted, ?) WHERE id = ?', s.assigned ? 1 : 0, s.level ?? null, s.granted ? 1 : 0, ex.id);
      else run('INSERT INTO client_staff (client_id, employee_id, resource, assigned, access_level, access_granted) VALUES (?,?,?,?,?,?)', cid, eid, res, s.assigned ? 1 : 0, s.level ?? null, s.granted ? 1 : 0);
    }
    counts.clients = clients.size; counts.client_staff = all('SELECT id FROM client_staff').length;

    // 6. onboarding (induction) and exit checklists
    const tplOn = run("INSERT INTO checklist_templates (name, kind, description, active) VALUES ('Employee induction (company checklist)', 'onboarding', 'Imported from the Emp Induction Checklist sheet', 1)").id;
    const tplOff = run("INSERT INTO checklist_templates (name, kind, description, active) VALUES ('Employee exit (company checklist)', 'offboarding', 'Imported from the Exit Checklist sheet', 1)").id;
    const INDUCT: Array<[string, string, number]> = [['BGV report', 'Compliance', 4], ['Email access', 'Access', 5], ['Unmaze app access', 'Access', 6], ['Basecamp access', 'Access', 7], ['Dropbox access', 'Access', 8], ['System (company / BYOD)', 'Equipment', 9]];
    INDUCT.forEach(([t, cat], i) => run("INSERT INTO template_tasks (template_id, title, owner_role, category, due_offset_days, required, sort) VALUES (?,?,'HR',?,0,1,?)", tplOn, t, cat, i));
    ['Exit form preparation', 'Signed exit form', 'Exit interview'].forEach((t, i) => run("INSERT INTO template_tasks (template_id, title, owner_role, category, due_offset_days, required, sort) VALUES (?,?,'HR','Exit',0,1,?)", tplOff, t, i));
    const newCase = (p: Person, tpl: number, kind: string, anchor: string, tasks: Array<[string, string, string, boolean, string | null]>) => {
      const done = tasks.every((t) => t[3]);
      const c = run('INSERT INTO checklist_cases (employee_id, template_id, kind, anchor_date, status, started_by, created_at, completed_at) VALUES (?,?,?,?,?,?,?,?)', p.id!, tpl, kind, anchor, done ? 'complete' : 'open', aparna, `${anchor}T09:00:00.000Z`, done ? `${anchor}T09:00:00.000Z` : null);
      tasks.forEach(([title, cat, , isDone, note], i) => run('INSERT INTO checklist_tasks (case_id, title, category, owner_role, assignee_id, due_date, required, status, completed_by, completed_at, note, sort) VALUES (?,?,?,?,?,?,1,?,?,?,?,?)', c.id, title, cat, 'HR', aparna, anchor, isDone ? 'done' : 'pending', isDone ? aparna : null, isDone ? `${anchor}T09:00:00.000Z` : null, note, i));
    };
    let onCases = 0;
    for (let r = 3; r < induction.length; r++) { const row = induction[r]; if (!row || !str(row[1])) continue; const p = resolve(str(row[1]), true); if (!p) continue; const anchor = dt(row[3]) ?? p.join ?? today();
      newCase(p, tplOn, 'onboarding', anchor, INDUCT.map(([t, cat, col]) => [t, cat, 'HR', col === 9 ? !!row[col] : /^(completed|yes)$/i.test(str(row[col])), col === 9 ? str(row[col]) || null : null])); onCases++; }
    let offCases = 0;
    for (const x of exitRows) { if (!x.lwd) continue; newCase(x.p, tplOff, 'offboarding', x.lwd, [['Exit form preparation', 'Exit', 'HR', /done/i.test(x.prep ?? ''), null], ['Signed exit form', 'Exit', 'HR', /done/i.test(x.signed ?? ''), null], ['Exit interview', 'Exit', 'HR', /done/i.test(x.interview ?? ''), null]]); offCases++; }
    counts.onboarding_cases = onCases; counts.offboarding_cases = offCases;
    const an = exAn; let nAn = 0; for (let r = 4; r < an.length; r++) { const row = an[r]; if (!row || !dt(row[0])) continue; run('INSERT INTO exit_analysis (review_date, quarter, employees, comments) VALUES (?,?,?,?)', dt(row[0]), str(row[1]) || null, str(row[2]) || null, str(row[3]) || null); nAn++; }
    counts.exit_analysis = nAn;

    // 7. appraisals (performance tracker)
    const cyc = run("INSERT INTO appraisal_cycles (name, period_start, period_end, status, created_by, created_at) VALUES ('FY 2025-26', '2025-04-01', '2026-03-31', 'closed', ?, ?)", aparna, iso()).id;
    run("INSERT INTO appraisal_cycles (name, period_start, period_end, status, created_by, created_at) VALUES ('FY 2026-27', '2026-04-01', '2027-03-31', 'draft', ?, ?)", aparna, iso());
    let nPerf = 0;
    for (let r = 3; r < perf.length; r++) { const row = perf[r]; if (!row || !str(row[0])) continue; const p = resolve(str(row[0])); if (!p || !/completed/i.test(str(row[1]))) continue;
      run('INSERT INTO appraisals (cycle_id, employee_id, manager_id, department, designation, calibration_note, calibrated_by, calibrated_at) VALUES (?,?,?,?,?,?,?,?)', cyc, p.id!, p.manager ? byName(p.manager)?.id ?? null : null, dept(p), p.designation, 'Marked "Completed" in the Perf Assessment Tracker; rating and comments were not recorded in the workbook.', aparna, '2026-03-31'); nPerf++; }
    counts.appraisals = nPerf;

    // 8. skill matrix
    const skillNames = SKILL_HEAD.slice(4).map(str).filter(Boolean); const skillIds: number[] = [];
    for (const s of skillNames) skillIds.push(run("INSERT INTO skills (name, category, description) VALUES (?, 'Core finance', 'Imported from the Skill matrix sheet (Proficient / Non-proficient)')", s).id);
    let nSk = 0;
    for (let r = 9; r < skillSheet.length; r++) { const row = skillSheet[r]; if (!row || !str(row[0])) continue; const p = resolve(str(row[0])); if (!p) continue;
      skillIds.forEach((sid, i) => { const v = str(row[4 + i]).toUpperCase(); if (v !== 'Y' && v !== 'N') return; run('INSERT INTO employee_skills (employee_id, skill_id, level, assessed_by, assessed_at) VALUES (?,?,?,?,?)', p.id!, sid, v === 'Y' ? 3 : 1, aparna, '2026-03-31'); nSk++; }); }
    counts.employee_skills = nSk;

    // 9. training: sessions, attendance, scores, feedback status, plan, responses
    const tHead = trainingSheet[2] ?? []; const sessionByDate = new Map<string, number>(); let nTr = 0, nPlan = 0;
    for (let r = 3; r < trainingSheet.length && r < 27; r++) {
      const row = trainingSheet[r]; if (!row || !str(row[1])) continue; const date = dt(row[0]); const title = str(row[1]);
      if (!date || date > '2026-12-31' || !row.slice(2).some((v) => v != null)) { run('INSERT INTO training_plan (topic, target_date, note) VALUES (?,?,?)', title, date, null); nPlan++; continue; }
      const trainers: string[] = []; const att: Array<[Person, string]> = [];
      for (let c = 2; c < tHead.length; c++) { const v = row[c]; const p = resolve(str(tHead[c])); if (!p || v == null) continue;
        if (v === 'Trainer') trainers.push(p.first); else if (v === true) att.push([p, 'attended']); else if (v === 'Absent') att.push([p, 'absent']); }
      const sec = /information security/i.test(title);
      const t = run("INSERT INTO trainings (title, category, trainer, trainer_type, mode, session_date, duration_hours, mandatory, status, created_by, created_at) VALUES (?,?,?,'Internal','In person',?,1,?,?,?,?)", title, sec ? 'Security Awareness' : 'Technical / Finance', trainers.join(', ') || 'Internal', date, sec ? 1 : 0, date <= today() ? 'completed' : 'planned', aparna, iso()).id;
      sessionByDate.set(date, t); nTr++;
      for (const [p, a] of att) run('INSERT OR IGNORE INTO training_attendees (training_id, employee_id, attendance, completion, completed_on) VALUES (?,?,?,?,?)', t, p.id!, a, a === 'attended' ? 'completed' : 'pending', a === 'attended' ? date : null);
    }
    counts.training_sessions = nTr; counts.training_plan = nPlan;
    // assessment scores (second table of the Training Tracker)
    const scoreHeadRow = trainingSheet.findIndex((r, i) => i > 27 && r && str(r[0]) === 'Training Date'); let nSc = 0;
    if (scoreHeadRow > 0) { const sh = trainingSheet[scoreHeadRow]; for (let r = scoreHeadRow + 1; r < trainingSheet.length; r++) { const row = trainingSheet[r]; const d = dt(row?.[0]); const tid = d ? sessionByDate.get(d) : undefined; if (!row || !tid) continue;
      for (let c = 2; c < sh.length; c++) { if (typeof row[c] !== 'number') continue; const p = resolve(str(sh[c])); if (p) nSc += run('UPDATE training_attendees SET score = ? WHERE training_id = ? AND employee_id = ?', row[c] as number, tid, p.id!).changes; } } }
    counts.training_scores = nSc;
    // feedback tracker status
    const fh = fbStatus.findIndex((r) => r && str(r[0]) === 'Training Date'); let nFs = 0;
    if (fh >= 0) for (let r = fh + 1; r < fbStatus.length; r++) { const row = fbStatus[r]; if (!row || !str(row[1])) continue; const dates = ((str(row[0]).match(/\d{4}-\d{2}-\d{2}/g) ?? []) as string[]).concat(/&/.test(str(row[0])) ? ['2026-10-30', '2026-11-23'] : []);
      const tids = [...new Set(dates.map((d) => sessionByDate.get(d)).filter((x): x is number => !!x))]; if (!tids.length && str(row[0])) { const t = [...sessionByDate.entries()].find(([d]) => d === dt(row[0])); if (t) tids.push(t[1]); }
      for (let c = 2; c < fbStatus[fh].length; c++) { const st = str(row[c]); if (!st) continue; const p = resolve(str(fbStatus[fh][c])); if (!p) continue; for (const tid of tids) nFs += run('INSERT OR REPLACE INTO training_feedback_status (training_id, employee_id, status) VALUES (?,?,?)', tid, p.id!, st).changes; } }
    counts.feedback_status = nFs;
    // form responses: blocks separated by header rows that start with "Timestamp"
    let nFb = 0; let head: Cell[] | null = null;
    for (let r = 1; r < forms.length; r++) { const row = forms[r]; if (!row) continue;
      if (str(row[0]) === 'Timestamp') { head = row; continue; } if (!head || !dt(row[0])) continue;
      const nameCol = head.findIndex((h) => /^(employee )?name$/i.test(str(h))); const ratings: Record<string, number> = {}; const texts: string[] = [];
      head.forEach((h, c) => { if (c === 0 || c === nameCol || /email/i.test(str(h))) return; const v = row[c]; if (typeof v === 'number') ratings[str(h).replace(/\s+/g, ' ').replace(/\s*Rating - 1.*$/i, '').trim()] = v; else if (typeof v === 'string' && v !== str(h) && !/^\d+$/.test(v)) texts.push(v); });
      if (!Object.keys(ratings).length) continue;
      const ts = dt(row[0])!; const cand = [...sessionByDate.entries()].filter(([d]) => d <= ts).sort((a, b) => b[0].localeCompare(a[0]))[0]; const p = resolve(str(row[nameCol]), true);
      run('INSERT INTO training_feedback (training_id, employee_id, respondent, submitted_at, ratings, comments) VALUES (?,?,?,?,?,?)', cand?.[1] ?? null, p?.id ?? null, p ? null : str(row[nameCol]).replace(/\S+@\S+/g, '(email)'), ts, JSON.stringify(ratings), texts.join(' | ') || null); nFb++; }
    counts.feedback_responses = nFb;

    // 10. conduct logs, escalation matrix, job descriptions, HR registers
    const logs = (rows: Cell[][], kind: string) => { const h = rows.findIndex((x) => x && str(x[0]) === 'Review date'); let c = 0; if (h > 0) for (let r = h + 1; r < rows.length; r++) { const d = dt(rows[r]?.[0]); if (d) { run('INSERT INTO conduct_reviews (kind, review_date, comments) VALUES (?,?,?)', kind, d, str(rows[r][1]) || null); c++; } } return c; };
    counts.conduct_reviews = logs(disc, 'disciplinary') + logs(absc, 'absconding');
    let nEs = 0; for (let r = 2; r < esc.length; r++) { const x = esc[r]; if (!x || !str(x[1])) continue; run('INSERT INTO escalation_matrix (sno, issue, severity, initial, level2, response, resolution, trigger_cond, channel, owner, remarks) VALUES (?,?,?,?,?,?,?,?,?,?,?)', Number(x[0]) || null, str(x[1]), str(x[2]), str(x[3]), str(x[4]), str(x[5]), str(x[6]), str(x[7]), str(x[8]), str(x[9]), str(x[10]) || null); nEs++; }
    counts.escalation_matrix = nEs;
    const roles = (jd[1] ?? []).slice(1).map(str); let nJd = 0;
    const jdRow = (label: RegExp) => jd.find((x) => x && label.test(str(x[0]))) ?? [];
    const respStart = jd.findIndex((x) => x && /job responsibilities/i.test(str(x[0])));
    roles.forEach((role, i) => { if (!role) return; const c = i + 1; const resp = jd.slice(respStart + 1).map((x) => str(x?.[c])).filter(Boolean).join('\n\n');
      run('INSERT INTO job_descriptions (role, sort, qualification, experience, requirements, salary, responsibilities) VALUES (?,?,?,?,?,?,?)', role, i, str(jdRow(/qualification/i)[c]) || null, str(jdRow(/exp/i)[c]) || null, str(jdRow(/key requirements/i)[c]) || null, str(jdRow(/salary/i)[c]) || null, resp || null); nJd++; });
    counts.job_descriptions = nJd;
    const PATHS: Array<[RegExp, string]> = [[/emp list/i, '/directory'], [/bgv|nda/i, '/compliance'], [/induction/i, '/onboarding'], [/recruit/i, '/clients'], [/exit/i, '/exits'], [/system access/i, '/clients'], [/perf/i, '/appraisals'], [/feedback/i, '/training/feedback'], [/training tracker|assessment/i, '/training'], [/skill/i, '/skills'], [/disciplin|abscond/i, '/conduct']];
    let nReg = 0; for (let r = 3; r < master.length; r++) { const x = master[r]; if (!x || !str(x[1])) continue; run('INSERT INTO hr_registers (sno, name, sheet_ref, module_path, last_updated, comments, frequency, next_due) VALUES (?,?,?,?,?,?,?,?)', Number(x[0]) || null, str(x[1]), str(x[2]) || null, PATHS.find(([re]) => re.test(str(x[1])))?.[1] ?? null, dt(x[3]), str(x[4]) || null, str(x[5]) || null, dt(x[6]) ?? (str(x[6]) || null)); nReg++; }
    counts.hr_registers = nReg;

    audit(actor, 'import.employee_database', 'employee', null, counts as any);
    const bad = all<any>('PRAGMA foreign_key_check'); if (bad.length) throw new Error('Foreign-key problems after import: ' + JSON.stringify(bad.slice(0, 3)));
    if (DRY) throw new Error('__DRY_RUN__');
  });
  console.log('Import complete:', counts);
} catch (e: any) {
  if (e?.message === '__DRY_RUN__') console.log('DRY RUN (nothing written). Would load:', counts); else { console.error('Import failed, nothing changed:', e?.message ?? e); process.exitCode = 1; }
}
if (unresolved.size) console.log('Names not matched to an employee (check aliases in the config):', [...unresolved].join('; '));
if (warnings.length) console.log('Notes:\n - ' + warnings.join('\n - '));
console.log('Team / role summary:'); const summ: Record<string, number> = {}; for (const p of people.values()) { const k = `${dept(p)} / ${p.exit ? 'left' : p.role}`; summ[k] = (summ[k] ?? 0) + 1; } console.log(summ);
if (DRY) console.table([...people.values()].map((p) => ({ name: p.name, designation: p.designation, dept: dept(p), role: p.role, reportsTo: p.manager ?? '', join: p.join, exit: p.exit ?? '', type: p.type })));
