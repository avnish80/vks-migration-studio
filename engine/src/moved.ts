import type { Core } from './core.js';
import type { DB } from './db/index.js';
import { groupClaims } from './groupCopies.js';

/*
 * Whether a group's data has been moved, and whether the target may still be written to. Both guard
 * data: a volume wrongly taken as moved is cut over without its data, and a copy after a cutover
 * would put old data over what the application has written on the target since.
 */

/** Each claim's UID in an inventory, by resource id. A claim deleted and made again under its name has another. */
export function claimUids(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of (raw as { items?: { kind?: string; metadata?: { name?: string; namespace?: string; uid?: unknown } }[] } | null)?.items ?? []) {
    if (r?.kind === 'PersistentVolumeClaim' && r.metadata?.name && typeof r.metadata.uid === 'string') out.set(`${r.metadata.namespace || 'default'}/PersistentVolumeClaim/${r.metadata.name}`, r.metadata.uid);
  }
  return out;
}

/**
 * The time before which a finished copy no longer counts for a group: when its last cutover was closed.
 * After a rollback, or after giving up, the application runs and writes on the source again. The
 * cutover that completed last is the one the copies belong to, so it does not outdate them itself.
 */
export async function copiesCountFrom(db: DB, groupId: string): Promise<string | null> {
  const rows = await db.selectFrom('cutovers').select(['state', 'closed_at']).where('group_id', '=', groupId).orderBy('created_at', 'desc').limit(50).execute();
  if (rows[0]?.state === 'Completed') rows.shift();
  return rows.find(r => r.closed_at)?.closed_at ?? null;
}

/** The claims whose data is on the target: a finished copy of this very claim, made late enough. */
export async function movedClaims(db: DB, projectId: string, claims: { id: string; uid?: string | null }[], from: string | null): Promise<Set<string>> {
  const out = new Set<string>();
  if (!claims.length) return out;
  const copies = await db.selectFrom('copies').select(['id', 'claim_id', 'source_claim_uid', 'created_at']).where('project_id', '=', projectId).where('claim_id', 'in', claims.map(c => c.id)).where('state', '=', 'Copied').execute();
  if (!copies.length) return out;
  const finished = new Map<string, string>();
  for (const a of await db.selectFrom('copy_attempts').select(['copy_id', 'finished_at']).where('copy_id', 'in', copies.map(c => c.id)).where('phase', '=', 'final').where('status', '=', 'Passed').execute()) {
    if (a.finished_at && a.finished_at > (finished.get(a.copy_id) ?? '')) finished.set(a.copy_id, a.finished_at);
  }
  const uid = new Map(claims.map(c => [c.id, c.uid ?? null]));
  for (const c of copies) {
    const now = uid.get(c.claim_id);
    // An inventory imported without UIDs cannot tell; everything the engine collects has them.
    if (now && c.source_claim_uid && now !== c.source_claim_uid) continue;
    if (from && (finished.get(c.id) ?? c.created_at) < from) continue;   // a Velero move is recorded when it finished
    out.add(c.claim_id);
  }
  return out;
}

/** Why nothing may be copied to the target for this group any more, or null. */
export async function targetInUse(db: DB, groupId: string): Promise<string | null> {
  // One that was given up before it touched the target changes nothing: what counts is the one before it.
  const cut = await db.selectFrom('cutovers').select(['state', 'facts']).where('group_id', '=', groupId).where('state', '!=', 'Abandoned').orderBy('created_at', 'desc').limit(1).executeTakeFirst();
  if (cut?.state === 'Completed') return 'The group was cut over: the target holds data of its own, and a copy would put old data over it. To move it once more from the beginning, start the group over on its Cutover stage.';
  if (cut?.state !== 'Open') return null;
  // A restore that did not complete may have started Pods all the same.
  try { const f = JSON.parse(cut.facts) as { bringup?: unknown; restores?: unknown[] }; return f.bringup || f.restores?.length ? 'The application was brought up on the target: a copy would put old data over what it writes there.' : null; }
  catch { return 'The cutover could not be read.'; }
}

/** The same for one claim, through the group whose workloads use it. */
export async function claimTargetInUse(db: DB, core: Core, projectId: string, claimId: string): Promise<string | null> {
  for (const g of await db.selectFrom('groups').select(['id', 'project_id']).where('project_id', '=', projectId).execute()) {
    const reason = await targetInUse(db, g.id);
    if (reason && (await groupClaims(db, core, g)).some(c => c.id === claimId)) return reason;
  }
  return null;
}
