import { Router } from 'express';
import { all, get, run, tx } from '../db.ts';
import { audit } from '../audit.ts';
import { can, isHR, isManagerOf } from '../rbac.ts';
import { needPerm, render, back, notFound, forbidden, S, I, B, oneOf, body, idParam } from '../http.ts';
import { html, table, form, input, select, textarea, button, statusBadge, checkbox, fmtDate, opts } from '../views.ts';
import { fullName, empOptions, activeEmployees, startChecklist, cancelChecklist, maybeCompleteCase, hrUsers, doneDateLabel, doneDateError, checklistStart } from '../lib.ts';
import { today, isDate, iso } from '../clock.ts';
import { bgvStatusOf } from './bgv.ts';
import { setupKindOf, setupSummary, setupProgress, setupCells, sheetsCard, employeePicker, pickedEmployee, syncSheetFromTask, SETUP } from './setupsheets.ts';

export const onboardingRouter = Router();
const OWNERS = ['HR', 'IT', 'Manager', 'Employee', 'Facilities', 'Finance'] as const;
const CATEGORIES = ['Documents', 'Access', 'Equipment', 'Induction', 'Training', 'Compliance', 'Exit'] as const;

const caseProgress = (id: number) => { const r = get<{ t: number; d: number }>("SELECT COUNT(*) t, SUM(CASE WHEN status != 'pending' THEN 1 ELSE 0 END) d FROM checklist_tasks WHERE case_id = ?", id)!; return { total: r.t, done: r.d ?? 0, pct: r.t ? Math.round(((r.d ?? 0) / r.t) * 100) : 0 }; };
/** On the "BGV report" task: status and link for HR and the employee only (never the manager); HR may confirm the task done once the BGV is complete. */
function bgvLink(t: any, c: any, u: any, csrf: string) {
  if (t.category !== 'Compliance' || !/^bgv/i.test(t.title) || c.kind !== 'onboarding' || !(isHR(u) || c.employee_id === u.id)) return '';
  const s = bgvStatusOf(c.employee_id);
  const offer = isHR(u) && s.status === 'complete' && t.status === 'pending' && c.status === 'open'
    ? form(csrf, `/bgv/${c.employee_id}/mark-task`, html`<input type="hidden" name="task_id" value="${t.id}"><label>Date completed <input type="date" name="done_on" value="${today()}" required></label> ${button('Mark this task done', 'ok')}`) : '';
  return html`<small>Background verification: <b>${s.label}</b> · <a href="/bgv/${c.employee_id}">${isHR(u) ? 'Open BGV' : 'Open my form'}</a></small>${offer}`;
}
const overdue = (t: any) => t.status === 'pending' && t.due_date < today();

onboardingRouter.get('/onboarding', needPerm('tasks.own'), (req, res) => {
  const u = req.user!; const picked = pickedEmployee(u, req.query.employee);
  const mine = all(`SELECT t.*, c.kind, c.employee_id cemp, e.first_name, e.last_name FROM checklist_tasks t JOIN checklist_cases c ON c.id = t.case_id JOIN employees e ON e.id = c.employee_id
    WHERE t.assignee_id = ? AND t.status = 'pending' AND c.status = 'open' ORDER BY t.due_date`, u.id);
  const cases = all(`SELECT c.*, e.first_name, e.last_name, e.department FROM checklist_cases c JOIN employees e ON e.id = c.employee_id
    WHERE ${isHR(u) ? '1=1' : 'e.manager_id = ?'}${picked ? ' AND c.employee_id = ' + picked : ''} ORDER BY (c.status = 'open') DESC, c.created_at DESC LIMIT 50`, ...(isHR(u) ? [] : [u.id]));
  res.send(render(req, 'Onboarding & tasks', html`
  ${employeePicker(u, picked)}
  ${sheetsCard(u)}
  <div class="card"><h2>My tasks (${mine.length})</h2>${table(['Task', 'Concerns', 'Process', 'Due', ''], mine.map((t) => [html`<a href="/onboarding/cases/${t.case_id}">${t.title}</a>`, t.cemp === u.id ? 'me' : fullName(t), t.kind, html`<span class="${overdue(t) ? 'overdue' : ''}">${fmtDate(t.due_date)}${overdue(t) ? ' · overdue' : ''}</span>`,
    form(req.sess!.csrf, `/onboarding/tasks/${t.id}/complete`, button('Mark done', 'ok'), { cls: 'inline' })]), { empty: 'No open tasks assigned to you.' })}</div>
  ${can(u, 'team.view') ? html`<div class="card"><h2>${isHR(u) ? 'All checklists' : 'My team\'s checklists'}</h2>${table(['Employee', 'Process', 'Anchor date', 'Progress', ...SETUP.map((d) => d.label), 'Status'], cases.map((c) => { const p = caseProgress(c.id); return [html`<a href="/onboarding/cases/${c.id}">${fullName(c)}</a>`, c.kind, fmtDate(c.anchor_date), html`<progress max="100" value="${p.pct}"></progress> ${p.done}/${p.total}`, ...setupCells(c, u), statusBadge(c.status)]; }), { empty: 'No checklists.' })}</div>` : ''}
  ${isHR(u) ? html`<div class="card"><h2>Start a checklist</h2>${form(req.sess!.csrf, '/onboarding/cases', html`<div class="grid2">${select('employee_id', 'Employee', empOptions(), '', { required: true })}
    ${select('template_id', 'Template', all('SELECT id, name, kind FROM checklist_templates WHERE active = 1 ORDER BY kind, name').map((t) => [t.id, `${t.name} (${t.kind})`] as [number, string]), '', { required: true })}${input('anchor_date', 'Anchor date (join / last working day)', today(), { type: 'date', required: true })}</div>${button('Start', 'primary')}`)}
  <p><a class="btn" href="/onboarding/templates">Manage templates</a></p></div>` : ''}`));
});

onboardingRouter.post('/onboarding/cases', needPerm('onboarding.manage'), (req, res) => {
  const b = body(req); const eid = I(b.employee_id), tid = I(b.template_id), anchor = S(b.anchor_date, 10);
  if (!eid || !tid || !isDate(anchor) || !get('SELECT 1 FROM employees WHERE id = ?', eid) || !get('SELECT 1 FROM checklist_templates WHERE id = ? AND active = 1', tid)) return back(req, res, '/onboarding', 'Choose an employee, template and valid date.', 'err');
  const id = startChecklist(eid, tid, anchor, { id: req.user!.id, label: req.user!.email, ip: req.ip }, req.user!.id);
  back(req, res, `/onboarding/cases/${id}`, 'Checklist started.');
});

onboardingRouter.get('/onboarding/cases/:id', needPerm('tasks.own'), (req, res) => {
  const u = req.user!; const id = idParam(req);
  const c = get('SELECT c.*, e.first_name, e.last_name, e.manager_id, e.designation FROM checklist_cases c JOIN employees e ON e.id = c.employee_id WHERE c.id = ?', id);
  if (!c) return notFound(req, res);
  const tasks = all('SELECT t.*, a.first_name af, a.last_name al FROM checklist_tasks t LEFT JOIN employees a ON a.id = t.assignee_id WHERE t.case_id = ? ORDER BY t.sort, t.id', id);
  const involved = isHR(u) || c.employee_id === u.id || c.manager_id === u.id || tasks.some((t) => t.assignee_id === u.id);
  if (!involved) return forbidden(req, res, 'checklist not visible');
  const p = caseProgress(id);
  const rowOf = (t: any, group: boolean): any[] => {
    const mayAct = t.status === 'pending' && c.status === 'open' && (isHR(u) || t.assignee_id === u.id);
    const def = setupKindOf(t, c as any); const link = def && (def.key !== 'bgv' || isHR(u) || c.employee_id === u.id);
    const title = html`${link ? html`<a href="/onboarding/tasks/${t.id}/sheet"><b>${t.title}</b></a>` : html`<b>${t.title}</b>`}${t.description ? html`<br><small class="muted">${t.description}</small>` : ''}${t.note ? html`<br><small>Note: ${t.note}</small>` : ''}${t.required ? '' : html` <span class="badge muted">optional</span>`}`;
    const summary = group ? (def!.key === 'bgv' ? (link ? bgvLink(t, c, u, req.sess!.csrf) : html`<small class="muted">Not shown to managers</small>`) : html`${setupSummary(t, c as any)}`) : t.category;
    return [title, summary, t.owner_role, t.af ? `${t.af} ${t.al}` : '—',
      html`<span class="${overdue(t) ? 'overdue' : ''}">${fmtDate(t.due_date)}</span>`, statusBadge(t.status),
      t.status === 'done' ? (t.done_on ? fmtDate(t.done_on) : html`<span class="muted">not recorded</span>`) : '—',
      html`${mayAct ? html`${form(req.sess!.csrf, `/onboarding/tasks/${t.id}/complete`, html`<input name="note" placeholder="Note (optional)" maxlength="200">${isHR(u) ? html`<label class="inl"><span>${doneDateLabel(t.category)}</span><input type="date" name="done_on" value="${today()}" min="${checklistStart(c as any)}" max="${today()}" required></label>` : ''}${button('Done', 'ok')}`, { cls: 'inline' })}
      ${isHR(u) ? html`${form(req.sess!.csrf, `/onboarding/tasks/${t.id}/skip`, html`<input name="note" placeholder="Reason to skip" maxlength="200" required>${button('Skip')}`, { cls: 'inline' })}
      ${form(req.sess!.csrf, `/onboarding/tasks/${t.id}/assign`, html`${select('assignee_id', '', empOptions(activeEmployees()), t.assignee_id ?? '')}${button('Reassign')}`, { cls: 'inline' })}` : ''}` : ''}${isHR(u) ? editBox(req, t, c) : ''}`];
  };
  const grouped = tasks.filter((t: any) => setupKindOf(t, c as any)); const rest = tasks.filter((t: any) => !setupKindOf(t, c as any)); const gp = setupProgress(id);
  res.send(render(req, `${c.kind === 'offboarding' ? 'Offboarding' : 'Onboarding'}: ${fullName(c)}`, html`
  <div class="card"><p>${c.designation} · anchor date ${fmtDate(c.anchor_date)} · ${statusBadge(c.status)}</p><p><progress max="100" value="${p.pct}"></progress> ${p.pct}% (${p.done}/${p.total} tasks)</p>
  <p><a href="/directory/${c.employee_id}">Employee profile</a></p>
  ${isHR(u) && c.status === 'open' ? html`${form(req.sess!.csrf, `/onboarding/cases/${id}/cancel`, html`<div class="grid2">${input('reason', 'Reason for cancelling (required)', '', { required: true, attrs: 'maxlength="200"' })}</div>${button('Cancel this checklist')}`, { confirm: `Cancel this ${c.kind === 'offboarding' ? 'exit' : 'onboarding'} checklist? The employee's status is not changed; the checklist is kept as cancelled.` })}<p class="muted small">Use this if the checklist was started by mistake. It does not change ${c.first_name}'s employment status.</p>` : ''}</div>
  ${c.status === 'cancelled' ? html`<div class="card notice"><b>This checklist is cancelled.</b> ${isHR(u) ? 'HR can still correct its tasks with Edit; every change is recorded in the audit log.' : 'Its tasks are no longer actionable.'}</div>` : ''}${c.status === 'complete' && isHR(u) ? html`<p class="muted small">This checklist is complete. Reopening a task with Edit reopens the checklist.</p>` : ''}
  ${grouped.length ? html`<div class="card"><h2>Joining set-up (${gp.done}/${gp.total} done)</h2><p class="muted small">Click an item to open its input sheet. The summary shows what was recorded there.</p>
  ${table(['Item', 'Summary', 'Owner', 'Assignee', 'Due', 'Status', 'Date completed / access given', ''], grouped.map((t) => rowOf(t, true)))}</div>` : ''}
  <h2>${grouped.length ? 'Other tasks' : 'Tasks'}</h2>
  ${table(['Task', 'Category', 'Owner', 'Assignee', 'Due', 'Status', 'Date completed / access given', ''], rest.map((t) => rowOf(t, false)))}`));
});

onboardingRouter.post('/onboarding/cases/:id/cancel', needPerm('onboarding.manage'), (req, res) => {
  const id = idParam(req); if (!get('SELECT 1 FROM checklist_cases WHERE id = ?', id)) return notFound(req, res);
  const err = cancelChecklist(id, S(body(req).reason, 200), req); if (err) return back(req, res, `/onboarding/cases/${id}`, err, 'err');
  back(req, res, '/onboarding', 'Checklist cancelled.');
});

/** HR's Edit box: change status in any direction, the note / skip reason, the date the work was done, and the assignee. Shown on every row whatever the task or checklist state. */
function editBox(req: any, t: any, c: any) {
  return html`<details class="editbox"><summary>Edit</summary>${form(req.sess!.csrf, `/onboarding/tasks/${t.id}/edit`, html`
    ${select('status', 'Status', [['pending', 'Pending'], ['done', 'Done'], ['skipped', 'Skipped']] as Array<[string, string]>, t.status)}
    <label class="inl"><span>Note / skip reason</span><input name="note" value="${t.note ?? ''}" maxlength="200"></label>
    <label class="inl"><span>${doneDateLabel(t.category)}</span><input type="date" name="done_on" value="${t.done_on ?? ''}" min="${checklistStart(c)}" max="${today()}"></label>
    ${select('assignee_id', 'Assignee', empOptions(activeEmployees()), t.assignee_id ?? '', { blank: '— keep —' })}
    ${button('Save', 'primary')}`, { cls: 'inline' })}<p class="muted small">Reopening (Pending) clears the date; the old date stays in the audit log. Skipped needs a reason.</p></details>`;
}
// HR may change any task whatever its status and whatever the checklist's state (active, complete or cancelled); every edit is audited with old and new values
onboardingRouter.post('/onboarding/tasks/:id/edit', needPerm('onboarding.manage'), (req, res) => {
  const id = idParam(req); const t = get<any>('SELECT * FROM checklist_tasks WHERE id = ?', id); if (!t) return notFound(req, res);
  const c = get<any>('SELECT * FROM checklist_cases WHERE id = ?', t.case_id)!; const page = `/onboarding/cases/${c.id}`; const b = body(req);
  const status = oneOf(b.status, ['pending', 'done', 'skipped'] as const) ?? t.status; const note = S(b.note, 200); const doneRaw = S(b.done_on, 10);
  let assignee = t.assignee_id as number | null; const a = I(b.assignee_id);
  if (a !== null && a !== t.assignee_id) { if (!get("SELECT 1 FROM employees WHERE id = ? AND status != 'left'", a)) return back(req, res, page, 'Invalid assignee.', 'err'); assignee = a; }
  if (status === 'skipped' && !note) return back(req, res, page, 'A reason is required when a task is skipped.', 'err');
  let done_on: string | null = t.done_on ?? null, by = t.completed_by ?? null, at = t.completed_at ?? null;
  if (status === 'done') { if (doneRaw) { const e = doneDateError(c, doneRaw); if (e) return back(req, res, page, e, 'err'); done_on = doneRaw; } else if (t.status !== 'done') done_on = today(); }
  if (status !== t.status) { if (status === 'pending') { done_on = null; by = null; at = null; } else { by = req.user!.id; at = iso(); if (status === 'skipped') done_on = null; } }
  const was: Record<string, unknown> = { status: t.status, note: t.note ?? '', done_on: t.done_on ?? null, assignee_id: t.assignee_id ?? null };
  const now: Record<string, unknown> = { status, note, done_on, assignee_id: assignee };
  const changes: Record<string, { old: unknown; new: unknown }> = {}; for (const k of Object.keys(was)) if (was[k] !== now[k]) changes[k] = { old: was[k], new: now[k] };
  if (!Object.keys(changes).length) return back(req, res, page, 'Nothing was changed.');
  tx(() => {
    run('UPDATE checklist_tasks SET status = ?, note = ?, done_on = ?, completed_by = ?, completed_at = ?, assignee_id = ? WHERE id = ?', status, note || null, done_on, by, at, assignee, id);
    // a finished checklist reopens when a required task is reopened, and completes when the last one is closed; a cancelled one stays cancelled
    let caseChange: { old: string; new: string } | null = null;
    if (c.status !== 'cancelled') { const pend = get<{ n: number }>("SELECT COUNT(*) n FROM checklist_tasks WHERE case_id = ? AND required = 1 AND status = 'pending'", c.id)!.n;
      if (pend > 0 && c.status === 'complete') { run("UPDATE checklist_cases SET status = 'open', completed_at = NULL WHERE id = ?", c.id); caseChange = { old: 'complete', new: 'open' }; }
      else if (pend === 0 && c.status === 'open') { run("UPDATE checklist_cases SET status = 'complete', completed_at = ? WHERE id = ?", iso(), c.id); caseChange = { old: 'open', new: 'complete' }; } }
    syncSheetFromTask(id, req);
    audit(req, 'checklist.task_edited', 'checklist_task', id, { case: c.id, title: t.title, checklist_status: c.status, changes, ...(caseChange ? { checklist_now: caseChange } : {}) });
  });
  back(req, res, page, 'Task updated.');
});

function taskAct(req: any, res: any, fn: (t: any, c: any) => string | null, action: string) {
  const id = idParam(req), u = req.user!; const t = get('SELECT * FROM checklist_tasks WHERE id = ?', id);
  if (!t) return notFound(req, res);
  const c = get('SELECT * FROM checklist_cases WHERE id = ?', t.case_id)!;
  if (!(isHR(u) || t.assignee_id === u.id)) return forbidden(req, res, 'not the task owner');
  if (t.status !== 'pending' || c.status !== 'open') return back(req, res, `/onboarding/cases/${c.id}`, 'This task is no longer open.', 'err');
  const err = fn(t, c);
  if (err) return back(req, res, `/onboarding/cases/${c.id}`, err, 'err');
  audit(req, action, 'checklist_task', id, { case: c.id, title: t.title, ...((req as any)._extra ?? {}) });
  maybeCompleteCase(c.id); syncSheetFromTask(id, req); // the person's set-up sheet follows the task
  back(req, res, `/onboarding/cases/${c.id}`, 'Task updated.');
}
onboardingRouter.post('/onboarding/tasks/:id/complete', needPerm('tasks.own'), (req, res) =>
  taskAct(req, res, (t, c) => {
    // HR may record the real date the work was done (back-dated); anyone else's click is dated today
    let on = today(); if (isHR(req.user!)) { const raw = S(body(req).done_on, 10); if (raw) { const e = doneDateError(c, raw); if (e) return e; on = raw; } }
    run("UPDATE checklist_tasks SET status = 'done', completed_by = ?, completed_at = ?, done_on = ?, note = COALESCE(?, note) WHERE id = ?", req.user!.id, iso(), on, S(body(req).note, 200) || null, t.id);
    (req as any)._extra = { done_on: on }; return null;
  }, 'checklist.task_done'));
// HR edits the date of a completed task later (also for tasks completed before the date was recorded); old and new value are audited
onboardingRouter.post('/onboarding/tasks/:id/done-date', needPerm('onboarding.manage'), (req, res) => {
  const id = idParam(req); const t = get<any>('SELECT * FROM checklist_tasks WHERE id = ?', id); if (!t) return notFound(req, res);
  const c = get<any>('SELECT * FROM checklist_cases WHERE id = ?', t.case_id)!; const back_ = `/onboarding/cases/${c.id}`;
  if (t.status !== 'done') return back(req, res, back_, 'Only a completed task has a completion date.', 'err');
  const d = S(body(req).done_on, 10); const e = doneDateError(c, d); if (e) return back(req, res, back_, e, 'err');
  if (d === t.done_on) return back(req, res, back_, 'The date is unchanged.');
  run('UPDATE checklist_tasks SET done_on = ? WHERE id = ?', d, id); syncSheetFromTask(id, req);
  audit(req, 'checklist.task_date_changed', 'checklist_task', id, { case: c.id, title: t.title, old: t.done_on ?? null, new: d });
  back(req, res, back_, 'Date saved.');
});
onboardingRouter.post('/onboarding/tasks/:id/skip', needPerm('onboarding.manage'), (req, res) =>
  taskAct(req, res, (t) => { const n = S(body(req).note, 200); if (!n) return 'A reason is required to skip a task.'; run("UPDATE checklist_tasks SET status = 'skipped', completed_by = ?, completed_at = ?, note = ? WHERE id = ?", req.user!.id, iso(), n, t.id); return null; }, 'checklist.task_skipped'));
onboardingRouter.post('/onboarding/tasks/:id/assign', needPerm('onboarding.manage'), (req, res) =>
  taskAct(req, res, (t) => { const a = I(body(req).assignee_id); if (!a || !get("SELECT 1 FROM employees WHERE id = ? AND status != 'left'", a)) return 'Invalid assignee.'; run('UPDATE checklist_tasks SET assignee_id = ? WHERE id = ?', a, t.id); return null; }, 'checklist.task_reassigned'));
// reassign must not close the case check: harmless because maybeCompleteCase only closes when no required task is pending.

/* ---------- templates ---------- */
onboardingRouter.get('/onboarding/templates', needPerm('onboarding.manage'), (req, res) => {
  const t = all('SELECT t.*, (SELECT COUNT(*) FROM template_tasks WHERE template_id = t.id) n FROM checklist_templates t ORDER BY kind, name');
  res.send(render(req, 'Checklist templates', html`${table(['Template', 'Type', 'Tasks', 'Active', ''], t.map((x) => [html`<a href="/onboarding/templates/${x.id}">${x.name}</a>`, x.kind, x.n, x.active ? 'Yes' : 'No', form(req.sess!.csrf, `/onboarding/templates/${x.id}/toggle`, button(x.active ? 'Deactivate' : 'Activate'), { cls: 'inline' })]))}
  <div class="card"><h2>New template</h2>${form(req.sess!.csrf, '/onboarding/templates', html`<div class="grid2">${input('name', 'Name', '', { required: true })}${select('kind', 'Type', opts(['onboarding', 'offboarding']), 'onboarding')}</div>${textarea('description', 'Description', '', { rows: 2 })}${button('Create', 'primary')}`)}</div>`));
});
onboardingRouter.post('/onboarding/templates', needPerm('onboarding.manage'), (req, res) => {
  const b = body(req); const name = S(b.name, 80), kind = oneOf(b.kind, ['onboarding', 'offboarding'] as const);
  if (!name || !kind) return back(req, res, '/onboarding/templates', 'Name and type required.', 'err');
  const r = run('INSERT INTO checklist_templates (name, kind, description) VALUES (?,?,?)', name, kind, S(b.description, 300)); audit(req, 'template.created', 'checklist_template', r.id, { name });
  back(req, res, `/onboarding/templates/${r.id}`, 'Template created.');
});
onboardingRouter.post('/onboarding/templates/:id/toggle', needPerm('onboarding.manage'), (req, res) => {
  const id = idParam(req); const t = get('SELECT * FROM checklist_templates WHERE id = ?', id); if (!t) return notFound(req, res);
  run('UPDATE checklist_templates SET active = ? WHERE id = ?', t.active ? 0 : 1, id); audit(req, 'template.toggled', 'checklist_template', id, { active: !t.active }); back(req, res, '/onboarding/templates', 'Updated.');
});
onboardingRouter.get('/onboarding/templates/:id', needPerm('onboarding.manage'), (req, res) => {
  const id = idParam(req); const t = get('SELECT * FROM checklist_templates WHERE id = ?', id); if (!t) return notFound(req, res);
  const tasks = all('SELECT * FROM template_tasks WHERE template_id = ? ORDER BY sort, id', id);
  res.send(render(req, `Template: ${t.name}`, html`<p class="muted">${t.kind} · ${t.description ?? ''}. Due offsets are in days relative to the ${t.kind === 'onboarding' ? 'join date' : 'last working day'} (negative = before).</p>
  ${table(['#', 'Task', 'Category', 'Owner', 'Due offset', 'Required', ''], tasks.map((x, i) => [i + 1, html`<b>${x.title}</b><br><small class="muted">${x.description ?? ''}</small>`, x.category, x.owner_role, x.due_offset_days, x.required ? 'Yes' : 'No',
    form(req.sess!.csrf, `/onboarding/templates/${id}/tasks/${x.id}/delete`, button('Remove'), { cls: 'inline', confirm: 'Remove this task from the template?' })]))}
  <div class="card"><h2>Add task</h2>${form(req.sess!.csrf, `/onboarding/templates/${id}/tasks`, html`<div class="grid2">${input('title', 'Title', '', { required: true })}${select('category', 'Category', opts(CATEGORIES), 'Documents')}${select('owner_role', 'Owner', opts(OWNERS), 'HR')}${input('due_offset_days', 'Due offset (days)', '0', { type: 'number' })}</div>${textarea('description', 'Description', '', { rows: 2 })}${checkbox('required', 'Required for completion', true)} ${button('Add', 'primary')}`)}</div>`));
});
onboardingRouter.post('/onboarding/templates/:id/tasks', needPerm('onboarding.manage'), (req, res) => {
  const id = idParam(req), b = body(req); if (!get('SELECT 1 FROM checklist_templates WHERE id = ?', id)) return notFound(req, res);
  const title = S(b.title, 120), cat = oneOf(b.category, CATEGORIES), owner = oneOf(b.owner_role, OWNERS), off = I(b.due_offset_days) ?? 0;
  if (!title || !cat || !owner) return back(req, res, `/onboarding/templates/${id}`, 'Title, category and owner are required.', 'err');
  const sort = get<{ n: number }>('SELECT COALESCE(MAX(sort),0)+1 n FROM template_tasks WHERE template_id = ?', id)!.n;
  const r = run('INSERT INTO template_tasks (template_id, title, description, owner_role, category, due_offset_days, required, sort) VALUES (?,?,?,?,?,?,?,?)', id, title, S(b.description, 300), owner, cat, off, B(b.required), sort);
  audit(req, 'template.task_added', 'template_task', r.id, { template: id, title }); back(req, res, `/onboarding/templates/${id}`, 'Task added.');
});
onboardingRouter.post('/onboarding/templates/:id/tasks/:tid/delete', needPerm('onboarding.manage'), (req, res) => {
  const id = idParam(req), tid = idParam(req, 'tid'); run('DELETE FROM template_tasks WHERE id = ? AND template_id = ?', tid, id);
  audit(req, 'template.task_removed', 'template_task', tid, { template: id }); back(req, res, `/onboarding/templates/${id}`, 'Task removed.');
});
void isManagerOf; void hrUsers; void checkbox;
