import { Router } from 'express';
import ExcelJS from 'exceljs';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { can, isHR, isManagerOf } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, fmtDate, opts } from '../views.ts';
import { fullName, activeEmployees } from '../lib.ts';
import { iso } from '../clock.ts';
import { validateUpload } from '../uploads.ts';

export const skillsRouter = Router();
export const LEVELS = ['None', 'Awareness', 'Working', 'Proficient', 'Expert'];
const lvlOpts = (): Array<[number, string]> => LEVELS.map((l, i) => [i, `${i} – ${l}`]);
const eff = (r: Record<string, any> | undefined): number | null | undefined => (r ? (r.level ?? r.self_level) : null);

skillsRouter.get('/skills', needPerm('skills.self'), (req, res) => {
  const u = req.user!;
  const people = can(u, 'skills.assess') ? teamFor(u, '', '').filter((e) => e.id !== u.id) : []; // HR: everyone; a manager: their direct reports
  const wanted = Number(req.query.emp); const pick = Number.isInteger(wanted) && wanted > 0 ? people.find((e) => e.id === wanted) : undefined;
  if (req.query.emp && !pick) return forbidden(req, res, 'cannot view this employee\'s skills');
  const picker = people.length ? html`<div class="card"><form method="get" action="/skills" class="filters">${select('emp', "See a person's skill matrix", people.map((e) => [e.id, `${fullName(e)} · ${e.designation}`] as [number, string]), pick?.id ?? '', { blank: '— myself —' })}${button('Show')}</form>
    <p><a class="btn" href="/skills/matrix">Team matrix</a> <a class="btn" href="/skills/gaps">Gap analysis</a> <a class="btn" href="/skills/export.xlsx">Download Excel</a> ${isHR(u) ? html`<a class="btn" href="/skills/import">Upload Excel</a>` : ''}</p></div>` : html``;
  if (pick) {
    const pr = all('SELECT s.id, s.name, s.category, es.self_level, es.level, es.assessed_at, rr.required_level FROM skills s LEFT JOIN employee_skills es ON es.skill_id = s.id AND es.employee_id = ? LEFT JOIN role_requirements rr ON rr.skill_id = s.id AND rr.designation = ? ORDER BY s.category, s.name', pick.id, pick.designation);
    return res.send(render(req, `Skills: ${fullName(pick)}`, html`${picker}<p class="muted">${pick.designation} · ${pick.department}. Required levels come from the designation. The assessed level (manager or HR) takes precedence over the self rating.</p>
    ${table(['Skill', 'Category', 'Required', 'Self-rated', 'Assessed', 'Effective', 'Gap'], pr.map((r) => { const e = eff(r); const gap = r.required_level != null && (e ?? 0) < r.required_level ? r.required_level - (e ?? 0) : 0;
      return [r.name, r.category, r.required_level ?? '—', r.self_level != null ? `${r.self_level} – ${LEVELS[r.self_level]}` : '—', r.level != null ? `${r.level} – ${LEVELS[r.level]} (${fmtDate(r.assessed_at)})` : '—', e != null ? `${e} – ${LEVELS[e]}` : '—', gap ? html`<span class="badge bad">−${gap}</span>` : r.required_level != null ? html`<span class="badge ok">met</span>` : ''];
    }), { empty: 'No skills in the catalogue yet.' })}
    <p><a class="btn primary" href="/skills/assess/${pick.id}">Assess / edit levels</a> <a class="btn" href="/skills">Back to my skills</a></p>
    <p class="muted small">Scale: ${LEVELS.map((l, i) => `${i} = ${l}`).join(' · ')}</p>`, { classification: 'Confidential' }));
  }
  const rows = all(`SELECT s.id, s.name, s.category, es.self_level, es.level, es.assessed_at, rr.required_level FROM skills s
    LEFT JOIN employee_skills es ON es.skill_id = s.id AND es.employee_id = ? LEFT JOIN role_requirements rr ON rr.skill_id = s.id AND rr.designation = ? ORDER BY s.category, s.name`, u.id, u.designation);
  res.send(render(req, 'My skills', html`${picker}<p class="muted">Rate yourself 0–4. Your manager can record an assessed level, which takes precedence. Required levels come from your designation (<b>${u.designation}</b>).</p>
  ${form(req.sess!.csrf, '/skills/self', html`${table(['Skill', 'Category', 'Required', 'My rating', 'Assessed by manager', 'Gap'], rows.map((r) => { const e = eff(r); const gap = r.required_level != null && (e ?? 0) < r.required_level ? r.required_level - (e ?? 0) : 0;
    return [r.name, r.category, r.required_level ?? '—', select(`level_${r.id}`, '', lvlOpts(), r.self_level ?? '', { blank: '—' }), r.level != null ? `${r.level} – ${LEVELS[r.level]} (${fmtDate(r.assessed_at)})` : '—', gap ? html`<span class="badge bad">−${gap}</span>` : r.required_level != null ? html`<span class="badge ok">ok</span>` : ''];
  }))}${button('Save my ratings', 'primary')}`)}
  <p>${isHR(u) ? html`<a class="btn" href="/skills/admin">Manage skills &amp; role requirements</a>` : ''}</p>
  <p class="muted small">Scale: ${LEVELS.map((l, i) => `${i} = ${l}`).join(' · ')}</p>`));
});
skillsRouter.post('/skills/self', needPerm('skills.self'), (req, res) => {
  const u = req.user!, b = body(req); let n = 0;
  tx(() => { for (const s of all('SELECT id FROM skills')) { const v = b[`level_${s.id}`]; if (v === '' || v === undefined) continue; const lv = I(v); if (lv === null || lv < 0 || lv > 4) continue;
    n += run('INSERT INTO employee_skills (employee_id, skill_id, self_level) VALUES (?,?,?) ON CONFLICT(employee_id, skill_id) DO UPDATE SET self_level = excluded.self_level', u.id, s.id, lv).changes; } });
  audit(req, 'skills.self_rated', 'employee', u.id, { skills: n }); back(req, res, '/skills', 'Saved.');
});

skillsRouter.get('/skills/assess/:eid', needPerm('skills.assess'), (req, res) => {
  const u = req.user!, eid = idParam(req, 'eid'); const e = get('SELECT * FROM employees WHERE id = ?', eid); if (!e) return notFound(req, res);
  if (eid === u.id || !(isManagerOf(u, eid) || isHR(u))) return forbidden(req, res, 'cannot assess this employee');
  const rows = all('SELECT s.id, s.name, es.self_level, es.level, rr.required_level FROM skills s LEFT JOIN employee_skills es ON es.skill_id = s.id AND es.employee_id = ? LEFT JOIN role_requirements rr ON rr.skill_id = s.id AND rr.designation = ? ORDER BY s.category, s.name', eid, e.designation);
  res.send(render(req, `Assess skills: ${fullName(e)}`, html`<p class="muted">${e.designation}. You cannot assess your own skills (segregation of duties).</p>${form(req.sess!.csrf, `/skills/assess/${eid}`, html`${table(['Skill', 'Required', 'Self-rated', 'Assessed level'], rows.map((r) => [r.name, r.required_level ?? '—', r.self_level ?? '—', select(`level_${r.id}`, '', lvlOpts(), r.level ?? '', { blank: 'not assessed' })]))}${button('Save assessment', 'primary')}`)}`));
});
skillsRouter.post('/skills/assess/:eid', needPerm('skills.assess'), (req, res) => {
  const u = req.user!, eid = idParam(req, 'eid'), b = body(req); const e = get('SELECT * FROM employees WHERE id = ?', eid); if (!e) return notFound(req, res);
  if (eid === u.id || !(isManagerOf(u, eid) || isHR(u))) return forbidden(req, res, 'cannot assess this employee');
  let n = 0;
  tx(() => { for (const s of all('SELECT id FROM skills')) { const v = b[`level_${s.id}`]; if (v === undefined) continue;
    if (v === '') { run('UPDATE employee_skills SET level = NULL, assessed_by = NULL, assessed_at = NULL WHERE employee_id = ? AND skill_id = ?', eid, s.id); continue; }
    const lv = I(v); if (lv === null || lv < 0 || lv > 4) continue;
    n += run('INSERT INTO employee_skills (employee_id, skill_id, level, assessed_by, assessed_at) VALUES (?,?,?,?,?) ON CONFLICT(employee_id, skill_id) DO UPDATE SET level = excluded.level, assessed_by = excluded.assessed_by, assessed_at = excluded.assessed_at', eid, s.id, lv, u.id, iso()).changes; } });
  audit(req, 'skills.assessed', 'employee', eid, { skills: n }); back(req, res, '/skills/matrix', 'Assessment saved.');
});

function teamFor(u: any, dept: string, desig: string) {
  let list = isHR(u) ? activeEmployees() : all("SELECT * FROM employees WHERE manager_id = ? AND status != 'left' ORDER BY first_name", u.id);
  if (dept) list = list.filter((e) => e.department === dept); if (desig) list = list.filter((e) => e.designation === desig); return list;
}
skillsRouter.get('/skills/matrix', needPerm('skills.assess'), (req, res) => {
  const u = req.user!; const dept = S(req.query.dept, 80), desig = S(req.query.designation, 80);
  const team = teamFor(u, dept, desig); const skills = all('SELECT * FROM skills ORDER BY category, name');
  const es = all('SELECT * FROM employee_skills'); const reqs = all('SELECT * FROM role_requirements');
  const all2 = isHR(u) ? activeEmployees() : teamFor(u, '', '');
  const depts = [...new Set(all2.map((e) => e.department))].map((d) => [d, d] as [string, string]), desigs = [...new Set(all2.map((e) => e.designation))].map((d) => [d, d] as [string, string]);
  res.send(render(req, 'Skill matrix', html`<form method="get" class="filters">${select('dept', 'Team / department', depts, dept, { blank: 'All' })}${select('designation', 'Role', desigs, desig, { blank: 'All' })}${button('Filter')}</form>
  <p class="muted small">Cell = effective level (assessed, else self-rated). <span class="lvl gap">red</span> = below the required level for the person's role. Click a name to assess.</p>
  <div class="tablewrap"><table class="matrix"><thead><tr><th>Employee</th><th>Role</th>${skills.map((s) => html`<th class="rot" title="${s.category}">${s.name}</th>`)}</tr></thead><tbody>
  ${team.map((e) => html`<tr><td>${isManagerOf(u, e.id) || (isHR(u) && e.id !== u.id) ? html`<a href="/skills/assess/${e.id}">${fullName(e)}</a>` : fullName(e)}</td><td>${e.designation}</td>
  ${skills.map((s) => { const r = es.find((x) => x.employee_id === e.id && x.skill_id === s.id); const lv = eff(r); const rq = reqs.find((x) => x.designation === e.designation && x.skill_id === s.id)?.required_level;
    const gap = rq != null && (lv ?? 0) < rq; return html`<td class="lvl l${lv ?? 'x'} ${gap ? 'gap' : ''}" title="required: ${rq ?? '—'}">${lv ?? ''}</td>`; })}</tr>`)}</tbody></table></div>`, { wide: true, classification: 'Confidential' }));
});
skillsRouter.get('/skills/gaps', needPerm('skills.assess'), (req, res) => {
  const u = req.user!; const by = req.query.by === 'team' ? 'team' : 'role';
  const team = teamFor(u, '', ''); const skills = all('SELECT * FROM skills ORDER BY category, name'); const es = all('SELECT * FROM employee_skills'); const reqs = all('SELECT * FROM role_requirements');
  const groups = new Map<string, any[]>(); for (const e of team) { const k = by === 'role' ? e.designation : e.department; (groups.get(k) ?? groups.set(k, []).get(k)!).push(e); }
  const rows: unknown[][] = [];
  for (const [g, members] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) for (const s of skills) {
    const lvls = members.map((e) => eff(es.find((x) => x.employee_id === e.id && x.skill_id === s.id)) ?? 0);
    const required = by === 'role' ? reqs.find((x) => x.designation === g && x.skill_id === s.id)?.required_level : Math.max(0, ...members.map((e) => reqs.find((x) => x.designation === e.designation && x.skill_id === s.id)?.required_level ?? 0)) || undefined;
    if (required === undefined && lvls.every((l) => l === 0)) continue;
    const avg = lvls.reduce((a, b) => a + b, 0) / lvls.length; const below = required ? members.filter((e, i) => lvls[i] < (by === 'role' ? required : (reqs.find((x) => x.designation === e.designation && x.skill_id === s.id)?.required_level ?? 0))).length : 0;
    rows.push([g, s.name, members.length, required ?? '—', avg.toFixed(1), required ? html`<span class="badge ${below ? 'bad' : 'ok'}">${below} of ${members.length} below</span>` : '', required && avg < required ? html`<b class="overdue">gap ${(required - avg).toFixed(1)}</b>` : '']);
  }
  res.send(render(req, 'Skill gap analysis', html`<p><a class="btn ${by === 'role' ? 'primary' : ''}" href="/skills/gaps?by=role">By role</a> <a class="btn ${by === 'team' ? 'primary' : ''}" href="/skills/gaps?by=team">By team</a> <a class="btn" href="/skills/matrix">Matrix</a></p>
  ${table([by === 'role' ? 'Role' : 'Team', 'Skill', 'People', 'Required', 'Average', 'Below required', 'Group gap'], rows, { empty: 'No data yet. Record skill ratings and role requirements.' })}
  <p class="muted small">Use gaps to plan training (see <a href="/training">Training</a>); training completions can then be reflected in updated assessments.</p>`, { classification: 'Confidential' }));
});

skillsRouter.get('/skills/admin', needPerm('skills.admin'), (req, res) => {
  const skills = all('SELECT * FROM skills ORDER BY category, name'); const reqs = all('SELECT rr.*, s.name sname FROM role_requirements rr JOIN skills s ON s.id = rr.skill_id ORDER BY designation, s.name');
  const desigs = [...new Set(all('SELECT DISTINCT designation d FROM employees').map((r) => r.d))].map((d) => [d, d] as [string, string]);
  res.send(render(req, 'Skills catalogue & role requirements', html`<div class="card"><h2>Skills</h2>${table(['Skill', 'Category', 'Description'], skills.map((s) => [s.name, s.category, s.description ?? '']))}
  ${form(req.sess!.csrf, '/skills/admin/skill', html`<div class="grid2">${input('name', 'Skill name', '', { required: true })}${input('category', 'Category', 'Technical', { required: true })}</div>${input('description', 'Description')}${button('Add skill', 'primary')}`)}</div>
  <div class="card"><h2>Required levels by role</h2>${table(['Role (designation)', 'Skill', 'Required level', ''], reqs.map((r) => [r.designation, r.sname, `${r.required_level} – ${LEVELS[r.required_level]}`, form(req.sess!.csrf, `/skills/admin/req/${r.id}/delete`, button('Remove'), { cls: 'inline' })]), { empty: 'No requirements defined.' })}
  ${form(req.sess!.csrf, '/skills/admin/req', html`<div class="grid2">${input('designation', 'Designation', '', { required: true, attrs: `list="desigs"` })}<datalist id="desigs">${desigs.map(([d]) => html`<option value="${d}">`)}</datalist>${select('skill_id', 'Skill', skills.map((s) => [s.id, s.name] as [number, string]), '', { required: true })}${select('required_level', 'Required level', lvlOpts(), 2, { required: true })}</div>${button('Save requirement', 'primary')}`)}</div>`));
});
skillsRouter.post('/skills/admin/skill', needPerm('skills.admin'), (req, res) => {
  const b = body(req); const name = S(b.name, 80), cat = S(b.category, 60); if (!name || !cat || get('SELECT 1 FROM skills WHERE name = ?', name)) return back(req, res, '/skills/admin', 'Unique name and category required.', 'err');
  const r = run('INSERT INTO skills (name, category, description) VALUES (?,?,?)', name, cat, S(b.description, 200)); audit(req, 'skills.skill_added', 'skill', r.id, { name }); back(req, res, '/skills/admin', 'Skill added.');
});
skillsRouter.post('/skills/admin/req', needPerm('skills.admin'), (req, res) => {
  const b = body(req); const d = S(b.designation, 80), sid = I(b.skill_id), lv = I(b.required_level);
  if (!d || !sid || lv === null || lv < 0 || lv > 4 || !get('SELECT 1 FROM skills WHERE id = ?', sid)) return back(req, res, '/skills/admin', 'Invalid requirement.', 'err');
  run('INSERT INTO role_requirements (designation, skill_id, required_level) VALUES (?,?,?) ON CONFLICT(designation, skill_id) DO UPDATE SET required_level = excluded.required_level', d, sid, lv);
  audit(req, 'skills.requirement_set', 'skill', sid, { designation: d, level: lv }); back(req, res, '/skills/admin', 'Saved.');
});
skillsRouter.post('/skills/admin/req/:id/delete', needPerm('skills.admin'), (req, res) => { run('DELETE FROM role_requirements WHERE id = ?', idParam(req)); audit(req, 'skills.requirement_removed', 'role_requirement', idParam(req)); back(req, res, '/skills/admin', 'Removed.'); });

/* ---------- Excel download / upload ---------- */
const safeCell = (v: unknown) => { const t = v == null ? '' : String(v); return /^[=+\-@\t\r]/.test(t) ? "'" + t : t; }; // a cell can never start a spreadsheet formula
const ASSESSED = 'Assessed levels';
const cellText = (v: unknown): string => { if (v == null) return ''; const o = v as any; return (typeof v === 'object' ? (o.richText ? o.richText.map((r: any) => r.text).join('') : String(o.result ?? o.text ?? '')) : String(v)).trim(); };
const HEAD = { font: { bold: true, color: { argb: 'FFFFFFFF' } }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF115E4D' } } } as const;

/** The matrix as Excel: the first sheet holds the assessed levels (this is what an upload reads); self ratings and required levels are on their own sheets for reference. HR: everyone; a manager: their direct reports. */
skillsRouter.get('/skills/export.xlsx', needPerm('skills.assess'), async (req, res) => {
  const u = req.user!; const team = teamFor(u, '', '').filter((e) => e.id !== u.id); const skills = all<any>('SELECT * FROM skills ORDER BY category, name');
  const es = all<any>('SELECT * FROM employee_skills'); const reqs = all<any>('SELECT * FROM role_requirements');
  const wb = new ExcelJS.Workbook();
  const sheet = (name: string, lead: string[], cellFor: (e: any, s: any) => unknown, rowsFor: any[], validate = false) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', xSplit: lead.length, ySplit: 1 }] });
    ws.columns = [...lead.map((h, i) => ({ header: h, width: [14, 26, 26][i] ?? 20 })), ...skills.map((s) => ({ header: safeCell(s.name), width: 16 }))];
    ws.getRow(1).font = HEAD.font; ws.getRow(1).fill = HEAD.fill; ws.getRow(1).alignment = { wrapText: true, vertical: 'middle' }; ws.getRow(1).height = 32;
    for (const e of rowsFor) { const row = ws.addRow([lead[0] === 'Employee code' ? e.code : safeCell(e.designation), ...(lead.length > 1 ? [safeCell(fullName(e)), safeCell(e.designation)] : []), ...skills.map((s) => cellFor(e, s) ?? null)]); void row; }
    if (validate) for (let r = 2; r <= rowsFor.length + 1; r++) for (let c = lead.length + 1; c <= lead.length + skills.length; c++)
      ws.getCell(r, c).dataValidation = { type: 'whole', operator: 'between', formulae: [0, 4], allowBlank: true, showErrorMessage: true, errorTitle: 'Level 0 to 4', error: 'Enter a whole number from 0 to 4, or leave blank.' };
    return ws;
  };
  sheet(ASSESSED, ['Employee code', 'Name', 'Designation'], (e, s) => es.find((x) => x.employee_id === e.id && x.skill_id === s.id)?.level, team, true);
  sheet('Self-rated (reference)', ['Employee code', 'Name', 'Designation'], (e, s) => es.find((x) => x.employee_id === e.id && x.skill_id === s.id)?.self_level, team);
  const designations = [...new Set(team.map((e) => e.designation))].sort(); const rq = wb.addWorksheet('Required (reference)'); rq.columns = [{ header: 'Designation', width: 28 }, ...skills.map((s) => ({ header: safeCell(s.name), width: 16 }))];
  rq.getRow(1).font = HEAD.font; rq.getRow(1).fill = HEAD.fill; for (const d of designations) rq.addRow([safeCell(d), ...skills.map((s) => reqs.find((x) => x.designation === d && x.skill_id === s.id)?.required_level ?? null)]);
  const about = wb.addWorksheet('About'); about.columns = [{ width: 22 }, { width: 90 }];
  about.addRows([['Classification', 'Confidential: skill ratings of named employees. Share only with people who need them and delete the copy when done.'], ['Scope', isHR(u) ? 'Everyone currently employed, except you.' : 'Your direct reports.'], ['Exported', iso()],
    ['Scale', LEVELS.map((l, i) => `${i} = ${l}`).join(' · ')], ['Assessed levels sheet', 'The assessed level recorded by a manager or HR. This is the sheet an upload reads: keep the employee code in column A and the skill names in row 1 unchanged. A blank cell means "leave as it is".'],
    ['Reference sheets', 'Self-rated and Required (by designation) are for information only; uploads ignore them.'], ['Uploading', isHR(u) ? 'HR can upload this file again under Skills ▸ Upload Excel; you see a preview before anything is saved.' : 'Only HR can upload. Send your edited file to HR.']]);
  about.getColumn(1).font = { bold: true };
  audit(req, 'skills.exported', 'employee', null, { rows: team.length, skills: skills.length, scope: isHR(u) ? 'all' : 'team' });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="skill-matrix-${new Date().toISOString().slice(0, 10)}.xlsx"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).send(Buffer.from(await wb.xlsx.writeBuffer()));
});

type Change = { eid: number; sid: number; level: number };
type Checked = { changes: Array<Change & { name: string; skill: string; was: number | null }>; problems: string[]; ignoredColumns: string[]; people: number; unchanged: number };
async function readMatrix(buf: Buffer): Promise<{ rows: Array<{ code: string; cells: Map<string, string> }>; headers: string[]; problem?: string }> {
  const wb = new ExcelJS.Workbook(); try { await wb.xlsx.load(buf as any); } catch { return { rows: [], headers: [], problem: 'That file could not be read as an Excel workbook.' }; }
  const ws = wb.getWorksheet(ASSESSED) ?? wb.worksheets.find((w) => w.state === 'visible'); if (!ws) return { rows: [], headers: [], problem: 'The workbook has no sheets.' };
  const head = ws.getRow(1); const headers: string[] = []; head.eachCell({ includeEmpty: false }, (c, i) => { headers[i] = cellText(c.value).replace(/^'/, ''); });
  if (!/^employee code/i.test(headers[1] ?? '')) return { rows: [], headers: [], problem: 'Column A must be "Employee code" (use the file you downloaded from this page).' };
  if (ws.rowCount > 1000 || headers.length > 120) return { rows: [], headers: [], problem: 'The sheet is too large (up to 1,000 people and 100 skills).' };
  const rows: Array<{ code: string; cells: Map<string, string> }> = [];
  for (let r = 2; r <= ws.rowCount; r++) { const row = ws.getRow(r); const code = cellText(row.getCell(1).value); if (!code) continue; const cells = new Map<string, string>(); for (let c = 4; c < headers.length; c++) if (headers[c]) cells.set(headers[c], cellText(row.getCell(c).value)); rows.push({ code, cells }); }
  return { rows, headers };
}
function checkMatrix(u: any, rows: Array<{ code: string; cells: Map<string, string> }>, headers: string[]): Checked {
  const skills = all<any>('SELECT id, name FROM skills'); const byName = new Map(skills.map((s) => [s.name.trim().toLowerCase(), s]));
  const known = headers.slice(4).filter(Boolean); const ignoredColumns = known.filter((h) => !byName.has(h.trim().toLowerCase()));
  const out: Checked = { changes: [], problems: [], ignoredColumns, people: 0, unchanged: 0 }; const seen = new Set<string>();
  for (const r of rows) {
    const e = get<any>("SELECT * FROM employees WHERE lower(code) = lower(?) AND status != 'left' AND is_active = 1", r.code);
    if (!e) { out.problems.push(`Employee code ${r.code}: not a current employee. Row skipped.`); continue; }
    if (seen.has(e.code)) { out.problems.push(`${e.code} appears twice. The second row was skipped.`); continue; } seen.add(e.code);
    if (e.id === u.id) { out.problems.push(`${fullName(e)}: you cannot assess your own skills (segregation of duties). Row skipped.`); continue; }
    let any = false;
    for (const [h, raw] of r.cells) { const s = byName.get(h.trim().toLowerCase()); if (!s || raw === '') continue;
      const m = /^([0-4])(?:\.0+)?(?:\s*[–-].*)?$/.exec(raw); if (!m) { out.problems.push(`${fullName(e)} · ${s.name}: "${raw.slice(0, 20)}" is not a level from 0 to 4. Cell skipped.`); continue; }
      const level = Number(m[1]); const cur = get<any>('SELECT level FROM employee_skills WHERE employee_id = ? AND skill_id = ?', e.id, s.id);
      if (cur?.level === level) { out.unchanged++; continue; } out.changes.push({ eid: e.id, sid: s.id, level, name: fullName(e), skill: s.name, was: cur?.level ?? null }); any = true; }
    if (any) out.people++;
  }
  return out;
}
const MAX_CHANGES = 6000;
skillsRouter.get('/skills/import', needPerm('skills.admin'), (req, res) => {
  res.send(render(req, 'Upload skill levels from Excel', html`<div class="card"><ol><li><a class="btn" href="/skills/export.xlsx">Download the Excel</a> (everyone's current assessed levels).</li>
  <li>Fill in or change the levels (0–4) on the <b>Assessed levels</b> sheet. Leave a cell blank to keep it as it is. Do not change column A or the skill names in row 1.</li><li>Upload it here. You see a preview first; nothing is saved until you confirm.</li></ol>
  ${form(req.sess!.csrf, '/skills/import/preview', html`<label class="f"><span>Excel file (.xlsx) <b class="req">*</b></span><input type="file" name="file" accept=".xlsx" required></label>${button('Preview', 'primary')}`, { multipart: true })}
  <p class="muted small">Uploaded levels are recorded as assessed levels by you (they take precedence over self ratings). You cannot upload levels for yourself. Every upload is logged with counts only.</p><p><a href="/skills">← Back to skills</a></p></div>`, { classification: 'Confidential' }));
});
skillsRouter.post('/skills/import/preview', needPerm('skills.admin'), async (req, res) => {
  const f = (req as any).file as Express.Multer.File | undefined; const bad = f ? validateUpload(f) : 'Choose an Excel file.';
  if (bad || !f || !f.originalname.toLowerCase().endsWith('.xlsx')) return back(req, res, '/skills/import', bad ?? 'Please upload an .xlsx file.', 'err');
  const m = await readMatrix(f.buffer); if (m.problem) return back(req, res, '/skills/import', m.problem, 'err');
  const c = checkMatrix(req.user!, m.rows, m.headers); const tooMany = c.changes.length > MAX_CHANGES;
  audit(req, 'skills.import_previewed', 'employee', 0, { rows: m.rows.length, changes: c.changes.length, problems: c.problems.length });
  const byPerson = new Map<string, typeof c.changes>(); for (const ch of c.changes) (byPerson.get(ch.name) ?? byPerson.set(ch.name, []).get(ch.name)!).push(ch);
  res.send(render(req, 'Preview: skill levels', html`<div class="card"><p><b>${c.changes.length}</b> level(s) to change for <b>${c.people}</b> people; ${c.unchanged} already match. Nothing has been saved yet.</p>
  ${c.ignoredColumns.length ? html`<p class="muted small">Columns ignored (no such skill in the catalogue): ${c.ignoredColumns.join(', ')}</p>` : ''}
  ${c.problems.length ? html`<div class="card"><h2>Skipped (${c.problems.length})</h2><ul>${c.problems.slice(0, 60).map((p) => html`<li>${p}</li>`)}</ul>${c.problems.length > 60 ? html`<p class="muted small">…and ${c.problems.length - 60} more.</p>` : ''}</div>` : ''}
  ${table(['Employee', 'Changes (skill: was → new)'], [...byPerson].map(([n, list]) => [n, list.map((x) => `${x.skill}: ${x.was ?? '—'} → ${x.level}`).join('; ')]), { empty: 'No changes found in this file.' })}
  ${tooMany ? html`<p class="bad">Too many changes in one upload (more than ${MAX_CHANGES}). Split the file and upload in parts.</p>` : c.changes.length ? form(req.sess!.csrf, '/skills/import/apply', html`<input type="hidden" name="changes" value="${JSON.stringify(c.changes.map((x) => [x.eid, x.sid, x.level]))}">${button(`Save ${c.changes.length} level(s)`, 'primary')}`, { confirm: `Record ${c.changes.length} assessed skill level(s) for ${c.people} people?` }) : ''}
  <p><a href="/skills/import">← Upload a different file</a></p></div>`, { classification: 'Confidential' }));
});
skillsRouter.post('/skills/import/apply', needPerm('skills.admin'), (req, res) => {
  const u = req.user!; let list: unknown[] = []; try { list = JSON.parse(S(body(req).changes, 200000)); if (!Array.isArray(list) || list.length > MAX_CHANGES) throw 0; } catch { return back(req, res, '/skills/import', 'The upload could not be read. Please upload the file again.', 'err'); }
  let n = 0, skipped = 0; const people = new Set<number>(); const now = iso();
  tx(() => { for (const x of list) { // everything is checked again here: the form is not trusted
    const [eid, sid, level] = Array.isArray(x) ? x.map(Number) : [NaN, NaN, NaN];
    if (![eid, sid, level].every(Number.isInteger) || level < 0 || level > 4 || eid === u.id || !get("SELECT 1 FROM employees WHERE id = ? AND status != 'left' AND is_active = 1", eid) || !get('SELECT 1 FROM skills WHERE id = ?', sid)) { skipped++; continue; }
    n += run('INSERT INTO employee_skills (employee_id, skill_id, level, assessed_by, assessed_at) VALUES (?,?,?,?,?) ON CONFLICT(employee_id, skill_id) DO UPDATE SET level = excluded.level, assessed_by = excluded.assessed_by, assessed_at = excluded.assessed_at', eid, sid, level, u.id, now).changes; people.add(eid); } });
  audit(req, 'skills.imported', 'employee', 0, { levels: n, people: people.size, skipped });
  back(req, res, '/skills/matrix', `Saved ${n} level(s) for ${people.size} people${skipped ? `; ${skipped} skipped` : ''}.`);
});
void textarea; void opts;
