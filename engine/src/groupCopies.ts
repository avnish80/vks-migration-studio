import crypto from 'node:crypto';
import type { Config } from './config.js';
import type { Core } from './core.js';
import type { DB } from './db/index.js';
import { getBlob } from './blobs.js';
import { record } from './audit.js';
import { claimUids } from './moved.js';
import { CopyError, createCopy, discardCopy, preflightCopy, requestCopy, type CopyOptions } from './copy.js';
import { JobFailure, type JobHandler, type JobRunner } from './jobs.js';

/*
 * Copy actions for a whole application group: prepare a copy for each of its claims, run the first
 * copy for all of them, and run the final copy for all of them. The final copy is all or nothing:
 * every claim's checks must pass (no Pod still using it) before any final copy starts.
 */

export interface ActionItem { claimId: string; namespace: string; claim: string; outcome: 'created' | 'started' | 'skipped' | 'refused' | 'ready' | 'planned' | 'blocked' | 'restored' | 'failed'; message: string | null }
export type ActionKind = 'sync' | 'prepare' | 'seed' | 'final' | 'pilot-plan' | 'pilot-validate' | 'pilot-deploy' | 'pilot-inspect' | 'pilot-cleanup' | 'velero' | 'cutover-capture' | 'cutover-frozen' | 'cutover-bringup' | 'cutover-check' | 'rehearsal-up' | 'rehearsal-check' | 'rehearsal-ended';
const OPEN_RESTING = ['Ready', 'Seeded', 'SeedFailed', 'FinalFailed'];
const message = (e: unknown) => e instanceof CopyError ? e.message : 'The request failed.';

interface Claim { id: string; namespace: string; name: string; /** Every workload that uses the claim, by resource id, in the group or not. */ consumers: string[]; /** Null when the inventory does not say. */ uid: string | null }
/** The PersistentVolumeClaims used by the group's workloads, from the latest source inventory. */
export async function groupClaims(db: DB, core: Core, group: { id: string; project_id: string }): Promise<Claim[]> {
  const s = await db.selectFrom('snapshots').select('blob_hash').where('project_id', '=', group.project_id).where('side', '=', 'source').orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
  if (!s) return [];
  const members = new Set((await db.selectFrom('group_members').select('resource_id').where('group_id', '=', group.id).execute()).map(m => m.resource_id));
  const mover = core.modules.datamover as { recommend: (raw: unknown, target: unknown, options: unknown) => { rows: { id: string; kind: string; namespace: string; name: string; consumers: string[] }[] } };
  const raw = await getBlob(db, s.blob_hash), uids = claimUids(raw);
  return mover.recommend(raw, null, {}).rows
    .filter(r => r.kind === 'PersistentVolumeClaim' && r.consumers.some(c => members.has(c) || members.has(`${r.namespace}/${c}`)))
    .map(r => ({ id: r.id, namespace: r.namespace, name: r.name, consumers: r.consumers.map(c => c.split('/').length > 2 ? c : `${r.namespace}/${c}`), uid: uids.get(r.id) ?? null }));
}

async function openCopies(db: DB, projectId: string, claims: Claim[]) {
  if (!claims.length) return new Map<string, { id: string; state: string; uid: string | null }>();
  const rows = await db.selectFrom('copies').select(['id', 'claim_id', 'state', 'source_claim_uid']).where('project_id', '=', projectId).where('claim_id', 'in', claims.map(c => c.id)).where('state', 'not in', ['Copied', 'Discarded']).execute();
  return new Map(rows.map(r => [r.claim_id, { id: r.id, state: r.state, uid: r.source_claim_uid }]));
}

export async function saveAction(db: DB, group: { id: string; project_id: string; name: string }, kind: ActionKind, state: 'Running' | 'Done' | 'Refused' | 'Failed', items: ActionItem[], note: string | null, id: string = crypto.randomUUID()) {
  const now = new Date().toISOString();
  const result = JSON.stringify({ items, note });
  const existing = await db.selectFrom('group_actions').select('id').where('id', '=', id).executeTakeFirst();
  if (existing) await db.updateTable('group_actions').set({ state, result, finished_at: state === 'Running' ? null : now }).where('id', '=', id).execute();
  else await db.insertInto('group_actions').values({ id, group_id: group.id, project_id: group.project_id, kind, state, result, created_at: now, finished_at: state === 'Running' ? null : now }).execute();
  if (state !== 'Running') {
    const tally = items.reduce<Record<string, number>>((acc, i) => { acc[i.outcome] = (acc[i.outcome] ?? 0) + 1; return acc; }, {});
    await record(db, kind.startsWith('pilot-') ? `group.pilots.${kind.slice(6)}` : kind.startsWith('cutover-') ? `group.cutover.${kind.slice(8)}` : kind === 'velero' ? 'group.velero.move' : `group.copies.${kind}`, `project/${group.project_id}`, { group: group.id, name: group.name, state, ...tally });
  }
  return id;
}

type Group = { id: string; project_id: string; name: string };

/** A copy record for every claim of the group that has a direct-copy decision and no open copy yet. */
export async function prepareGroupCopies(db: DB, core: Core, group: Group, options: CopyOptions): Promise<{ id: string; items: ActionItem[] }> {
  const items = await prepareItems(db, core, group, options);
  return { id: await saveAction(db, group, 'prepare', 'Done', items, items.length ? null : 'This group has no volumes.'), items };
}

/** The work of prepareGroupCopies without its entry in the group's activity, for an action that includes it. */
export async function prepareItems(db: DB, core: Core, group: Group, options: CopyOptions): Promise<ActionItem[]> {
  const claims = await groupClaims(db, core, group), open = await openCopies(db, group.project_id, claims), items: ActionItem[] = [];
  for (const c of claims) {
    const base = { claimId: c.id, namespace: c.namespace, claim: c.name };
    const has = open.get(c.id);
    // A copy of a claim that was deleted and made again under the same name can never run: it gives way to a new one.
    const replaced = !!has?.uid && !!c.uid && has.uid !== c.uid && OPEN_RESTING.includes(has.state);
    if (has && !replaced) { items.push({ ...base, outcome: 'skipped', message: 'Already has a copy.' }); continue; }
    try { if (has) await discardCopy(db, has.id); await createCopy(db, core, group.project_id, c.id, options); items.push({ ...base, outcome: 'created', message: replaced ? 'The claim was made again on the source since the earlier copy.' : null }); }
    catch (e) { if (!(e instanceof CopyError)) throw e; items.push({ ...base, outcome: 'skipped', message: e.message }); }
  }
  return items;
}

/** Starts the first copy (application running) for every prepared copy of the group that is at rest. */
export async function seedGroupCopies(db: DB, core: Core, config: Config, jobs: JobRunner, group: Group): Promise<{ id: string; items: ActionItem[] }> {
  const claims = await groupClaims(db, core, group), open = await openCopies(db, group.project_id, claims), items: ActionItem[] = [];
  for (const c of claims) {
    const base = { claimId: c.id, namespace: c.namespace, claim: c.name }, copy = open.get(c.id);
    if (!copy) { items.push({ ...base, outcome: 'skipped', message: 'No copy prepared.' }); continue; }
    if (!OPEN_RESTING.includes(copy.state)) { items.push({ ...base, outcome: 'skipped', message: `Already ${copy.state === 'Seeding' ? 'copying' : 'running its final copy'}.` }); continue; }
    try {
      const { attemptId, projectId } = await requestCopy(db, config, copy.id, 'seed', {});
      await jobs.enqueue('copy', { copyId: copy.id, attemptId }, projectId);
      items.push({ ...base, outcome: 'started', message: null });
    } catch (e) { if (!(e instanceof CopyError)) throw e; items.push({ ...base, outcome: 'refused', message: message(e) }); }
  }
  return { id: await saveAction(db, group, 'seed', 'Done', items, null), items };
}

/** Queues the group's final copy: the checks run as a job, and copies start only if every claim passes. */
export async function requestGroupFinal(db: DB, jobs: JobRunner, group: Group, body: { confirmGroup?: string; writersStopped?: boolean }): Promise<string> {
  if (body.confirmGroup !== group.name) throw new CopyError(400, `Type the group name (${group.name}) to confirm the final copy.`);
  if (body.writersStopped !== true) throw new CopyError(400, 'Confirm that every application of the group is stopped on the source and will not be started there again.');
  const running = await db.selectFrom('group_actions').select('id').where('group_id', '=', group.id).where('state', '=', 'Running').executeTakeFirst();
  if (running) throw new CopyError(409, 'An action for this group is still running.');
  const id = await saveAction(db, group, 'final', 'Running', [], 'Checking every claim of the group.');
  await jobs.enqueue('group-final', { actionId: id, groupId: group.id }, group.project_id);
  return id;
}

export function groupFinalHandler(db: DB, core: Core, config: Config, runner: () => JobRunner): JobHandler {
  return {
    retryable: false,
    async run({ payload, progress }) {
      const { actionId, groupId } = payload as { actionId: string; groupId: string };
      const group = await db.selectFrom('groups').select(['id', 'project_id', 'name']).where('id', '=', groupId).executeTakeFirst();
      if (!group) throw new JobFailure('The group no longer exists.');
      const claims = await groupClaims(db, core, group), open = await openCopies(db, group.project_id, claims), items: ActionItem[] = [];
      const ready: { claim: Claim; copyId: string }[] = [];
      let refused = false;
      for (const c of claims) {
        const base = { claimId: c.id, namespace: c.namespace, claim: c.name }, copy = open.get(c.id);
        // Claims without a prepared copy use another method, or are not planned yet: they are listed, not copied.
        if (!copy) { items.push({ ...base, outcome: 'skipped', message: 'No copy prepared for this claim.' }); continue; }
        if (!OPEN_RESTING.includes(copy.state)) { refused = true; items.push({ ...base, outcome: 'refused', message: 'A copy of this claim is still running. Wait until it has finished, then run the final copy again.' }); continue; }
        await progress(`Checking ${c.namespace}/${c.name}`);
        const check = await preflightCopy(db, config, copy.id, 'final');
        if (check.ok) { ready.push({ claim: c, copyId: copy.id }); items.push({ ...base, outcome: 'ready', message: null }); }
        else { refused = true; items.push({ ...base, outcome: 'refused', message: check.reason }); }
      }
      if (refused || !ready.length) {
        await saveAction(db, group, 'final', 'Refused', items, ready.length || refused ? 'Nothing was started: every claim must pass its checks first.' : 'This group has no prepared copies.', actionId);
        return { started: 0 };
      }
      let started = 0;
      for (const r of ready) {
        const item = items.find(i => i.claimId === r.claim.id)!;
        try {
          const { attemptId, projectId } = await requestCopy(db, config, r.copyId, 'final', { confirmTarget: `${r.claim.namespace}/${r.claim.name}`, writersStopped: true });
          await runner().enqueue('copy', { copyId: r.copyId, attemptId }, projectId);
          item.outcome = 'started'; started++;
        } catch (e) { if (!(e instanceof CopyError)) throw e; item.outcome = 'refused'; item.message = e.message; }
      }
      await saveAction(db, group, 'final', 'Done', items, started === ready.length ? null : 'Some final copies could not be started; see each claim.', actionId);
      return { started };
    },
  };
}

/** After a restart: a group action that was still checking is closed; copies it already started keep their own state. */
export async function recoverGroupActions(db: DB): Promise<void> {
  const now = new Date().toISOString();
  await db.updateTable('jobs').set({ state: 'Failed', error: 'The engine stopped during the group action.', lease_owner: null, lease_until: null, updated_at: now }).where('type', 'in', ['group-final', 'group-velero', 'group-cutover', 'group-rehearsal']).where('state', '=', 'Running').execute();
  const queued = new Set((await db.selectFrom('jobs').select('payload').where('type', 'in', ['group-final', 'group-velero', 'group-cutover', 'group-rehearsal']).where('state', '=', 'Queued').execute()).map(j => (JSON.parse(j.payload) as { actionId: string }).actionId));
  for (const a of await db.selectFrom('group_actions').select(['id', 'kind']).where('state', '=', 'Running').execute()) {
    if (queued.has(a.id)) continue;
    const velero = a.kind === 'velero' || a.kind.startsWith('cutover-') || a.kind.startsWith('rehearsal-');
    await db.updateTable('group_actions').set({ state: velero ? 'Failed' : 'Refused', result: JSON.stringify({ items: [], note: velero ? 'The engine stopped during the move. Its backup or restore may still be running in Velero: look at "velero backup get" on the source and "velero restore get" on the target before moving again.' : 'The engine stopped while the group was being checked. Look at each copy, then run the action again.' }), finished_at: now }).where('id', '=', a.id).execute();
  }
}

/** The most recent actions of each group, newest first, without their per-claim detail. */
export async function recentActions(db: DB, projectId: string, perGroup = 8) {
  const rows = await db.selectFrom('group_actions').selectAll().where('project_id', '=', projectId).orderBy('created_at', 'desc').limit(500).execute();
  const recent = new Map<string, { id: string; kind: string; state: string; at: string; note: string | null; times: number }[]>();
  const full = new Set<string>();
  for (const r of rows) {
    const list = recent.get(r.group_id) ?? [];
    if (full.has(r.group_id)) continue;
    let note: string | null = null;
    try { note = (JSON.parse(r.result) as { note?: string | null }).note ?? null; } catch { /* an unreadable result has no note */ }
    // The same check pressed several times with the same outcome is one line, with how often.
    const before = list[list.length - 1];
    if (before && before.kind === r.kind && before.state === r.state && before.note === note && (r.state === 'Done' || r.state === 'Failed' || r.state === 'Refused')) { before.times++; continue; }
    if (list.length >= perGroup) { full.add(r.group_id); continue; }
    list.push({ id: r.id, kind: r.kind, state: r.state, at: r.created_at, note, times: 1 });
    recent.set(r.group_id, list);
  }
  return recent;
}

export async function lastActions(db: DB, projectId: string) {
  const rows = await db.selectFrom('group_actions').selectAll().where('project_id', '=', projectId).orderBy('created_at', 'desc').limit(500).execute();
  const latest = new Map<string, { id: string; kind: string; state: string; at: string; finishedAt: string | null; items: ActionItem[]; note: string | null }>();
  for (const r of rows) {
    if (latest.has(r.group_id)) continue;
    const result = JSON.parse(r.result) as { items: ActionItem[]; note: string | null };
    latest.set(r.group_id, { id: r.id, kind: r.kind, state: r.state, at: r.created_at, finishedAt: r.finished_at, items: result.items, note: result.note });
  }
  return latest;
}
