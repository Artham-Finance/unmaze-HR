import type { Request } from 'express';
import { all, get, run, tx } from './db.ts';
import { hmac } from './crypto.ts';
import { iso } from './clock.ts';

export interface Actor { id: number | null; label: string; ip?: string | null }
const GENESIS = '0'.repeat(64);

export const actorOf = (req: Request): Actor => ({
  id: req.user?.id ?? null,
  label: req.user ? `${req.user.first_name} ${req.user.last_name} <${req.user.email}>` : 'anonymous',
  ip: req.ip ?? null,
});
export const SYSTEM: Actor = { id: null, label: 'system', ip: null };

function canonical(r: { prev: string; ts: string; actor_id: number | null; actor_label: string; action: string; entity: string | null; entity_id: string | null; detail: string | null; ip: string | null }) {
  return JSON.stringify([r.prev, r.ts, r.actor_id, r.actor_label, r.action, r.entity, r.entity_id, r.detail, r.ip]);
}

/** Append one event. Detail must never contain PII values or secrets — field names only. */
export function audit(actor: Actor | Request, action: string, entity?: string, entityId?: string | number | null, detail?: unknown) {
  const a: Actor = 'label' in actor ? (actor as Actor) : actorOf(actor as Request);
  const d = detail === undefined ? null : typeof detail === 'string' ? detail : JSON.stringify(detail);
  tx(() => {
    const last = get<{ hash: string }>('SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1');
    const prev = last?.hash ?? GENESIS;
    const ts = iso();
    const row = { prev, ts, actor_id: a.id, actor_label: a.label, action, entity: entity ?? null, entity_id: entityId === undefined || entityId === null ? null : String(entityId), detail: d, ip: a.ip ?? null };
    run('INSERT INTO audit_log (ts, actor_id, actor_label, action, entity, entity_id, detail, ip, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ts, row.actor_id, row.actor_label, action, row.entity, row.entity_id, d, row.ip, prev, hmac(canonical(row)));
  });
}

/** Re-computes the whole chain. Any edit, insertion or deletion is detected. */
export function verifyAuditChain(): { ok: boolean; count: number; brokenAt?: number; head: string; reason?: string } {
  const rows = all('SELECT * FROM audit_log ORDER BY seq ASC');
  let prev = GENESIS;
  for (const r of rows) {
    if (r.prev_hash !== prev) return { ok: false, count: rows.length, brokenAt: r.seq, head: prev, reason: 'previous-hash link broken (row removed or reordered)' };
    const h = hmac(canonical({ prev: r.prev_hash, ts: r.ts, actor_id: r.actor_id, actor_label: r.actor_label, action: r.action, entity: r.entity, entity_id: r.entity_id, detail: r.detail, ip: r.ip }));
    if (h !== r.hash) return { ok: false, count: rows.length, brokenAt: r.seq, head: prev, reason: 'row content does not match its hash (row modified)' };
    prev = r.hash;
  }
  return { ok: true, count: rows.length, head: prev };
}

/** Field-level change record. PII fields log only that they changed, never the values. */
export function changes(before: Record<string, any>, after: Record<string, any>, pii: string[] = []) {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(after)) {
    if (String(before[k] ?? '') !== String(after[k] ?? '')) out[k] = pii.includes(k) ? 'changed (value not logged)' : [before[k] ?? null, after[k] ?? null];
  }
  return out;
}
