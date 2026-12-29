// Server-side HTML with automatic output escaping (OWASP A03 / A.8.28 secure coding).
export class Raw { constructor(readonly s: string) {} toString() { return this.s; } }
export const raw = (s: string) => new Raw(s);
export function esc(v: unknown): string {
  if (v instanceof Raw) return v.s;
  if (v === null || v === undefined || v === false) return '';
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
export function html(strings: TemplateStringsArray, ...vals: unknown[]): Raw {
  let out = strings[0];
  vals.forEach((v, i) => { out += (Array.isArray(v) ? v.map(esc).join('') : esc(v)) + strings[i + 1]; });
  return new Raw(out);
}

export const CLASSIFICATIONS = ['Public', 'Internal', 'Confidential', 'Restricted'] as const;

export function badge(text: string, kind = '') { return html`<span class="badge ${kind}">${text}</span>`; }
export const statusBadge = (s: string) => {
  const m: Record<string, string> = { approved: 'ok', done: 'ok', completed: 'ok', published: 'ok', active: 'ok', closed: 'ok', verified: 'ok', complete: 'ok', attended: 'ok', implemented: 'ok', keep: 'ok', final: 'ok',
    pending: 'warn', open: 'warn', in_progress: 'warn', planned: 'warn', notice: 'warn', draft: 'warn', partial: 'warn', investigating: 'warn', reported: 'warn', treating: 'warn', invited: 'warn', change: 'warn',
    rejected: 'bad', cancelled: 'muted', left: 'muted', failed: 'bad', revoke: 'bad', absent: 'bad', retired: 'muted', skipped: 'muted', not_applicable: 'muted' };
  return badge(s.replace(/_/g, ' '), m[s] ?? '');
};
export const classBadge = (c: string) => html`<span class="badge cls cls-${c.toLowerCase()}" title="Data classification">${c}</span>`;

export function table(headers: unknown[], rows: unknown[][], opts: { empty?: string; cls?: string } = {}): Raw {
  if (!rows.length) return html`<p class="muted">${opts.empty ?? 'Nothing to show.'}</p>`;
  return html`<div class="tablewrap"><table class="${opts.cls ?? ''}"><thead><tr>${headers.map((h) => html`<th>${h}</th>`)}</tr></thead>
  <tbody>${rows.map((r) => html`<tr>${r.map((c) => html`<td>${c}</td>`)}</tr>`)}</tbody></table></div>`;
}

export function form(csrf: string, action: string, inner: unknown, opts: { multipart?: boolean; cls?: string; confirm?: string } = {}): Raw {
  return html`<form method="post" action="${action}" class="${opts.cls ?? ''}" ${opts.multipart ? raw('enctype="multipart/form-data"') : ''} ${opts.confirm ? raw(`data-confirm="${esc(opts.confirm)}"`) : ''}>
  <input type="hidden" name="_csrf" value="${csrf}">${inner}</form>`;
}
export const button = (label: string, cls = '') => html`<button type="submit" class="btn ${cls}">${label}</button>`;
export function input(name: string, label: string, value: unknown = '', o: { type?: string; required?: boolean; attrs?: string; hint?: string } = {}): Raw {
  return html`<label class="f"><span>${label}${o.required ? raw(' <b class="req">*</b>') : ''}</span>
  <input name="${name}" type="${o.type ?? 'text'}" value="${value ?? ''}" ${o.required ? raw('required') : ''} ${raw(o.attrs ?? '')}>${o.hint ? html`<small class="muted">${o.hint}</small>` : ''}</label>`;
}
export function textarea(name: string, label: string, value: unknown = '', o: { required?: boolean; rows?: number } = {}): Raw {
  return html`<label class="f"><span>${label}${o.required ? raw(' <b class="req">*</b>') : ''}</span><textarea name="${name}" rows="${o.rows ?? 3}" ${o.required ? raw('required') : ''}>${value ?? ''}</textarea></label>`;
}
export function select(name: string, label: string, options: Array<[string | number, string]>, value: unknown = '', o: { required?: boolean; blank?: string } = {}): Raw {
  return html`<label class="f"><span>${label}${o.required ? raw(' <b class="req">*</b>') : ''}</span><select name="${name}" ${o.required ? raw('required') : ''}>
  ${o.blank !== undefined ? html`<option value="">${o.blank}</option>` : ''}${options.map(([v, t]) => html`<option value="${v}" ${String(v) === String(value ?? '') ? raw('selected') : ''}>${t}</option>`)}</select></label>`;
}
export function checkbox(name: string, label: string, checked = false): Raw {
  return html`<label class="chk"><input type="checkbox" name="${name}" value="1" ${checked ? raw('checked') : ''}> ${label}</label>`;
}
export const opts = (xs: readonly string[]): Array<[string, string]> => xs.map((x) => [x, x]);
export const fmtDate = (d?: string | null) => {
  if (!d) return '—';
  const [y, m, dd] = d.slice(0, 10).split('-');
  return `${dd} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]} ${y}`;
};
export const fmtTs = (d?: string | null) => (d ? d.slice(0, 16).replace('T', ' ') + ' UTC' : '—');
export const nl2br = (s: unknown) => raw(esc(s).replace(/\n/g, '<br>'));
