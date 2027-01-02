import type { Config } from './config.js';
import type { Core } from './core.js';
import type { DB } from './db/index.js';
import { record } from './audit.js';
import { CopyError, dataContext, NODE_NAME, projectClusters, requestCopy, type CopyOptions } from './copy.js';
import { groupClaims, prepareItems, saveAction } from './groupCopies.js';
import type { JobRunner } from './jobs.js';
import { canI, listContexts } from './kube.js';
import { targetInUse } from './moved.js';

/*
 * Keep in sync: while the application runs on the source, the direct copy of a group's volumes is
 * repeated on a schedule, so that the final copy at the switch only sends the last changes.
 *
 * Each pass is an ordinary first copy (see copy.ts) with one difference: in a target claim the Studio
 * created, files that are gone from the source are removed, or the target would fill up with every
 * file the application ever replaced. Nothing is changed on the source.
 *
 * A pass is never started once the application has been checked as stopped, while another action of
 * the group runs, or after the group was cut over: from then on the target may hold data of its own.
 */

export const DEFAULT_INTERVAL = 15;
/** After this many failed passes in a row a volume waits for a person instead of trying again. */
export const MAX_FAILURES = 5;
const RESTING = ['Ready', 'Seeded', 'SeedFailed', 'FinalFailed'];
const MIN_GAP_MS = 60_000;

type Group = { id: string; project_id: string; name: string };
interface Pass { copy_id: string; status: string; started_at: string; finished_at: string | null; receipt: string | null }
/** One finished pass, as it is listed: how long the copy itself took, how much rsync went through, and where its Pods ran. */
export interface PassRecord { startedAt: string; status: string; seconds: number | null; bytes: number | null; sourceNode: string | null; targetNode: string | null }
export interface PassState { /** The target holds the source as it was at this time, or later. */ asOf: string | null; seconds: number | null; /** The longest of the last passes that worked: what a final copy is planned with. */ typicalSeconds: number | null; failures: number; nextAt: number | null; stuck: boolean; /** Finished passes, newest first. */ passes: PassRecord[] }

/** How many finished passes are listed, and how many of the ones that worked the planning figure looks at. */
const LISTED = 5, PLANNED_FROM = 3;

function passRecord(p: Pass): PassRecord {
  let r: { seconds?: unknown; copySeconds?: unknown; bytes?: unknown; nodes?: { source?: unknown; target?: unknown } } = {};
  try { r = p.receipt ? JSON.parse(p.receipt) as typeof r : {}; } catch { r = {}; }
  const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null, text = (v: unknown) => typeof v === 'string' && v ? v : null;
  return { startedAt: p.started_at, status: p.status, seconds: number(r.seconds), bytes: number(r.bytes), sourceNode: text(r.nodes?.source), targetNode: text(r.nodes?.target) };
}

/** Where one volume stands, from its passes (newest first), and when the next one is due. */
export function passState(passes: Pass[], intervalMinutes: number, resumedAt: string): PassState {
  const good = passes.find(p => p.status === 'Passed');
  let seconds: number | null = null;
  try { const s = good?.receipt ? (JSON.parse(good.receipt) as { seconds?: unknown }).seconds : null; seconds = typeof s === 'number' ? s : null; } catch { seconds = null; }
  // What failed before the sync was last started or resumed no longer counts.
  const recent = passes.filter(p => p.started_at >= resumedAt && p.status !== 'Running');
  const firstGood = recent.findIndex(p => p.status === 'Passed'), failures = firstGood < 0 ? recent.length : firstGood;
  const stuck = failures >= MAX_FAILURES, last = recent[0];
  // From start to start, but always with a gap: a pass that takes longer than the interval does not run without a pause.
  const wait = intervalMinutes * 60_000 * 2 ** Math.min(failures, 3);
  const nextAt = stuck ? null : !last ? Date.parse(resumedAt) : Math.max(Date.parse(last.started_at) + wait, Date.parse(last.finished_at ?? last.started_at) + MIN_GAP_MS);
  const done = passes.filter(p => p.status !== 'Running').map(passRecord);
  const worked = done.filter(p => p.status === 'Passed' && p.seconds !== null).slice(0, PLANNED_FROM).map(p => p.seconds!);
  return { asOf: good?.started_at ?? null, seconds, typicalSeconds: worked.length ? Math.max(...worked) : null, failures, nextAt, stuck, passes: done.slice(0, LISTED) };
}

/** Why a group's volumes must not be synced right now, or null. */
async function held(db: DB, groupId: string): Promise<string | null> {
  const g = await db.selectFrom('groups').select('archived_at').where('id', '=', groupId).executeTakeFirst();
  if (g?.archived_at) return 'The group is archived.';
  const cut = await db.selectFrom('cutovers').select(['state', 'facts']).where('group_id', '=', groupId).orderBy('created_at', 'desc').limit(1).executeTakeFirst();
  const used = await targetInUse(db, groupId);
  if (used) return used;
  if (cut?.state === 'Open') {
    let f: { frozen?: unknown } = {};
    try { f = JSON.parse(cut.facts) as typeof f; } catch { return 'The cutover could not be read.'; }
    if (f.frozen) return 'The application is stopped on the source: the final copy comes next.';
  }
  if (await db.selectFrom('group_actions').select('id').where('group_id', '=', groupId).where('state', '=', 'Running').executeTakeFirst()) return 'Another action of this group is running.';
  return null;
}

const row = (db: DB, groupId: string) => db.selectFrom('group_syncs').selectAll().where('group_id', '=', groupId).executeTakeFirst();

/** Prepares what is missing and begins keeping the group's direct-copy volumes in sync. */
export async function startSync(db: DB, core: Core, config: Config, group: Group, intervalMinutes: number, options: CopyOptions): Promise<void> {
  if (await row(db, group.id)) throw new CopyError(409, 'This group is already kept in sync.');
  const reason = await held(db, group.id);
  if (reason) throw new CopyError(409, reason);
  const claims = await groupClaims(db, core, group);
  if (!claims.length) throw new CopyError(409, 'This group has no volumes to keep in sync.');
  const decided = new Set<string>();
  for (const d of await db.selectFrom('storage_decisions').select(['claim_id', 'decision']).where('project_id', '=', group.project_id).where('claim_id', 'in', claims.map(c => c.id)).execute()) {
    try { if ((JSON.parse(d.decision) as { strategy?: string }).strategy === 'Rsync volume copy') decided.add(d.claim_id); } catch { /* unreadable: not decided */ }
  }
  const mine = claims.filter(c => decided.has(c.id));
  if (!mine.length) throw new CopyError(409, 'No volume of this group is decided as a direct copy. Decide the method for the group first.');
  // Said before anything is prepared: every missing login at once, not one per failed pass.
  const clusters = await projectClusters(db, group.project_id), contexts = new Set((await listContexts(config)).map(c => c.name));
  const namespaces = [...new Set(mine.map(c => c.namespace))].sort();
  const command = loginCommand(clusters.source.context, clusters.target.context, namespaces, !!options.relaxPodSecurity);
  const missing = namespaces.flatMap(ns => (['source', 'target'] as const).filter(side => !contexts.has(dataContext(clusters[side].context, ns))).map(side => `${ns} (${side})`));
  if (missing.length) throw new CopyError(409, `The engine has no data login for ${missing.join(', ')}. Nothing was started. Create and add them with the command below, then start again.`, command);
  // What a login may do is asked now, not found out by a pass that fails later.
  const lacking: string[] = [];
  for (const ns of namespaces) for (const side of ['source', 'target'] as const) {
    const context = dataContext(clusters[side].context, ns);
    try {
      // The copy tool starts a Job on the source and a Deployment on the target; the logins create no Pods themselves.
      if (!await canI(config, context, ['create', side === 'source' ? 'jobs.batch' : 'deployments.apps', '-n', ns])) lacking.push(`${ns} (${side}): may not run the copy`);
      else if (options.relaxPodSecurity && !await canI(config, context, ['patch', `namespace/${ns}`])) lacking.push(`${ns} (${side}): may not relax Pod Security`);
    } catch { lacking.push(`${ns} (${side}): the login did not answer`); }
  }
  // A login whose namespace was deleted answers the same way as one that lacks a right, so both are said.
  if (lacking.length) throw new CopyError(409, `The data logins are not ready: ${lacking.join('; ')}. Nothing was started. A login answers like this when it lacks a right, and also when its namespace is gone or was created again since. Run the command below: it renews the logins and their rights. If it says a namespace is missing on the target, add --create-target-namespaces.`, command);
  const items = await prepareItems(db, core, group, options);
  const open = await db.selectFrom('copies').select('claim_id').where('project_id', '=', group.project_id).where('claim_id', 'in', mine.map(c => c.id)).where('state', 'not in', ['Copied', 'Discarded']).execute();
  if (!open.length) throw new CopyError(409, items.find(i => i.outcome !== 'created' && i.message)?.message ?? 'No volume of this group can be copied.');
  const now = new Date().toISOString();
  await db.insertInto('group_syncs').values({ group_id: group.id, project_id: group.project_id, state: 'On', interval_minutes: intervalMinutes, claims: JSON.stringify(open.map(o => o.claim_id)), note: null, resumed_at: now, created_at: now, updated_at: now }).execute();
  await saveAction(db, group, 'sync', 'Done', items.filter(i => decided.has(i.claimId)), `Kept in sync, a pass every ${intervalMinutes} minutes.`);
}

/** The one command that creates the data logins of a group on both clusters and adds them to the engine's kubeconfig. */
export function loginCommand(source: string, target: string, namespaces: string[], allowPodSecurity: boolean): string {
  return `scripts/group-logins.sh ${source} ${target} ${namespaces.join(',')}${allowPodSecurity ? ' --allow-pod-security' : ''}`;
}

/** Pause, resume (which is also "sync now" and clears earlier failures), change the interval, or stop. */
export async function changeSync(db: DB, group: Group, what: 'pause' | 'resume' | 'stop', intervalMinutes?: number): Promise<void> {
  const s = await row(db, group.id);
  if (!s) throw new CopyError(409, 'This group is not kept in sync.');
  const now = new Date().toISOString();
  if (what === 'stop') await db.deleteFrom('group_syncs').where('group_id', '=', group.id).execute();
  else if (what === 'pause') await db.updateTable('group_syncs').set({ state: 'Paused', note: null, updated_at: now }).where('group_id', '=', group.id).execute();
  else {
    const reason = await held(db, group.id);
    if (reason) throw new CopyError(409, reason);
    await db.updateTable('group_syncs').set({ state: 'On', note: null, resumed_at: now, updated_at: now, ...(intervalMinutes ? { interval_minutes: intervalMinutes } : {}) }).where('group_id', '=', group.id).execute();
  }
  await record(db, `group.sync.${what}`, `project/${group.project_id}`, { group: group.id, name: group.name, ...(intervalMinutes ? { intervalMinutes } : {}) });
}

async function passesOf(db: DB, copyIds: string[]): Promise<Map<string, Pass[]>> {
  const out = new Map<string, Pass[]>();
  if (!copyIds.length) return out;
  for (const p of await db.selectFrom('copy_attempts').select(['copy_id', 'status', 'started_at', 'finished_at', 'receipt']).where('copy_id', 'in', copyIds).where('phase', '=', 'seed').orderBy('n', 'desc').execute()) out.set(p.copy_id, [...(out.get(p.copy_id) ?? []), p]);
  return out;
}

const claimsOf = (s: { claims: string }) => JSON.parse(s.claims) as string[];
const copiesOf = (db: DB, projectId: string, claims: string[]) => db.selectFrom('copies').select(['id', 'claim_id', 'state', 'detail', 'created_at', 'options']).where('project_id', '=', projectId).where('claim_id', 'in', claims).where('state', '!=', 'Discarded').orderBy('created_at').execute();

/**
 * Starts the passes that are due, the longest overdue first. Returns how many were started.
 *
 * Passes leave one of the engine's copy slots free (unless it only has one), so that a final copy,
 * which an application is stopped for, never waits behind them.
 */
export async function syncTick(db: DB, config: Config, copyJobs: JobRunner, now = Date.now()): Promise<number> {
  const syncs = await db.selectFrom('group_syncs').selectAll().where('state', '=', 'On').execute();
  if (!syncs.length) return 0;
  const active = await db.selectFrom('copies').select('state').where('state', 'in', ['Seeding', 'Finalizing', 'Verifying']).execute();
  let slots = Math.min(Math.max(1, config.copyParallel - 1) - active.filter(a => a.state === 'Seeding').length, config.copyParallel - active.length);
  const due: { sync: typeof syncs[number]; copyId: string; at: number }[] = [];
  if (slots <= 0) return 0;
  for (const s of syncs) {
    if (await held(db, s.group_id)) continue;
    const open = (await copiesOf(db, s.project_id, claimsOf(s))).filter(c => RESTING.includes(c.state));
    const passes = await passesOf(db, open.map(c => c.id));
    for (const c of open) { const at = passState(passes.get(c.id) ?? [], s.interval_minutes, s.resumed_at).nextAt; if (at !== null && at <= now) due.push({ sync: s, copyId: c.id, at }); }
  }
  let started = 0;
  const paused = new Set<string>();
  for (const d of due.sort((a, b) => a.at - b.at)) {
    if (slots <= 0) break;
    if (paused.has(d.sync.group_id)) continue;
    try {
      const { attemptId, projectId } = await requestCopy(db, config, d.copyId, 'seed', {}, { sync: true });
      await copyJobs.enqueue('copy', { copyId: d.copyId, attemptId, sync: true }, projectId);
      started++; slots--;
    } catch (e) {
      if (!(e instanceof CopyError)) throw e;
      // Someone started this copy by hand a moment ago: nothing is wrong. Anything else needs a person, so the sync waits and says why.
      const c = await db.selectFrom('copies').select('state').where('id', '=', d.copyId).executeTakeFirst();
      if (!c || !RESTING.includes(c.state)) continue;
      paused.add(d.sync.group_id);
      await db.updateTable('group_syncs').set({ state: 'Paused', note: e.message, updated_at: new Date().toISOString() }).where('group_id', '=', d.sync.group_id).execute();
      await record(db, 'group.sync.paused', `project/${d.sync.project_id}`, { group: d.sync.group_id, reason: e.message });
    }
  }
  return started;
}

/**
 * Whether a running pass is slow: it has run long enough to tell (two minutes) and its average so far
 * is under half the average of the last pass that worked. Returns both speeds, or null.
 */
export function slowPass(startedAt: string, bytes: number | undefined, passes: PassRecord[], now = Date.now()): { bytesPerSecond: number; usualBytesPerSecond: number } | null {
  const last = passes.find(p => p.status === 'Passed' && p.bytes && p.seconds);
  const elapsed = (now - Date.parse(startedAt)) / 1000;
  if (!last || bytes === undefined || !(elapsed >= 120)) return null;
  const usual = last.bytes! / last.seconds!, rate = bytes / elapsed;
  return rate < usual / 2 ? { bytesPerSecond: Math.round(rate), usualBytesPerSecond: Math.round(usual) } : null;
}

/** The target nodes the copies of a group keep off, from their options. */
function avoided(copies: { options: string }[]): string[] {
  const out = new Set<string>();
  for (const c of copies) { try { for (const n of (JSON.parse(c.options) as CopyOptions).avoidTargetNodes ?? []) out.add(n); } catch { /* unreadable options: nothing avoided */ } }
  return [...out].sort();
}

/**
 * Names the target nodes the receiving copy Pod of this group's volumes must keep off, from the next
 * pass on. A pass that is running stays where it is. An empty list lifts it.
 */
export async function setPlacement(db: DB, group: Group, nodes: string[]): Promise<string[]> {
  const list = [...new Set(nodes.map(n => n.trim()).filter(Boolean))].sort();
  if (list.length > 20 || list.some(n => !NODE_NAME.test(n))) throw new CopyError(400, 'Give up to 20 node names, as kubectl get nodes shows them.');
  const s = await row(db, group.id);
  if (!s) throw new CopyError(409, 'This group is not kept in sync.');
  const copies = (await copiesOf(db, s.project_id, claimsOf(s))).filter(c => c.state !== 'Copied');
  const now = new Date().toISOString();
  for (const c of copies) {
    let options: CopyOptions;
    try { options = JSON.parse(c.options) as CopyOptions; } catch { continue; }
    const { avoidTargetNodes: _before, ...rest } = options;
    await db.updateTable('copies').set({ options: JSON.stringify(list.length ? { ...rest, avoidTargetNodes: list } : rest), updated_at: now }).where('id', '=', c.id).execute();
  }
  await record(db, 'group.sync.placement', `project/${group.project_id}`, { group: group.id, name: group.name, avoidTargetNodes: list });
  return list;
}

/** Runs syncTick on a timer, one at a time. Returns what stops it. */
export function startSyncLoop(db: DB, config: Config, copyJobs: JobRunner, everyMs = 10_000): () => Promise<void> {
  let current: Promise<unknown> = Promise.resolve(), busy = false, stopped = false;
  const timer = setInterval(() => {
    if (busy || stopped) return;
    busy = true;
    current = syncTick(db, config, copyJobs).catch(e => console.error('Keeping volumes in sync failed', e)).finally(() => { busy = false; });
  }, everyMs);
  return async () => { stopped = true; clearInterval(timer); await current; };
}

/** The sync as the group views show it, or null when the group is not kept in sync. */
export async function syncView(db: DB, groupId: string) {
  const s = await row(db, groupId);
  if (!s) return null;
  const claims = claimsOf(s), copies = new Map((await copiesOf(db, s.project_id, claims)).map(c => [c.claim_id, c]));
  const passes = await passesOf(db, [...copies.values()].map(c => c.id));
  const volumes = claims.map(claimId => {
    const c = copies.get(claimId), p = c ? passState(passes.get(c.id) ?? [], s.interval_minutes, s.resumed_at) : null;
    return { claimId, copy: c?.state ?? null, running: c?.state === 'Seeding', asOf: p?.asOf ?? null, seconds: p?.seconds ?? null, typicalSeconds: p?.typicalSeconds ?? null, passes: p?.passes ?? [], failures: p?.failures ?? 0, stuck: p?.stuck ?? false,
      nextAt: p?.nextAt && c && RESTING.includes(c.state) ? new Date(p.nextAt).toISOString() : null, problem: p?.failures ? c?.detail ?? null : null };
  });
  const waiting = volumes.filter(v => v.copy !== 'Copied');
  // The group is only as fresh as its oldest volume; until every volume has had a pass there is no such time.
  const asOf = waiting.length && waiting.every(v => v.asOf) ? waiting.map(v => v.asOf!).sort()[0]! : null;
  return { state: s.state as 'On' | 'Paused', intervalMinutes: s.interval_minutes, note: s.note, held: waiting.length ? await held(db, groupId) : 'Every volume has had its final copy.', asOf, volumes, avoidTargetNodes: avoided([...copies.values()] as { options: string }[]) };
}
