import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { record } from './audit.js';
import type { Config } from './config.js';
import type { Core } from './core.js';
import type { DB } from './db/index.js';
import { getBlob } from './blobs.js';
import { CopyError, runPython } from './copy.js';
import { groupClaims, saveAction, type ActionKind } from './groupCopies.js';
import { veleroContext, veleroLogins } from './groupVelero.js';
import { JobFailure, type JobHandler, type JobRunner } from './jobs.js';
import { isGone, latestSourceSnapshot } from './inventory.js';
import { copiesCountFrom, movedClaims } from './moved.js';
import { CLOSED } from './pilot.js';
import { effectivePlatform } from './platform.js';

/*
 * Cutover of an application group: the real move, after pilots and data preparation.
 *
 *   capture   while the application runs, one Velero backup of the namespaces' objects (no volume data)
 *   frozen    the operator stops the application on the source; the engine only verifies it
 *   data      the group's final copy or Velero volume move (the existing group actions)
 *   bringup   one Velero restore of the captured objects on the target, or the operator's own
 *             deployment (GitOps, by hand), which the engine does not do but then checks
 *   check     every workload ready on the target, every claim Bound; where traffic can now go
 *   complete  the operator switched traffic and says so
 *
 * The engine never stops, scales or deletes anything on the source, and never switches traffic. When
 * Velero brings the target up, the group must cover its whole namespaces: Velero works by namespace.
 * When you deploy the target yourself it may be part of them; then only its own Pods, workloads and
 * claims are looked at, and no claim may be shared with a workload outside the group.
 */

export type CutoverSource = 'velero' | 'gitops' | 'manual';
export type CutoverStep = 'capture' | 'frozen' | 'bringup' | 'check';
const KINDS = ['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob'];
/** How long a passed "application is stopped" check counts before the target may be brought up. */
const FROZEN_FRESH_MS = 30 * 60 * 1000;
type Group = { id: string; project_id: string; name: string };
interface Address { namespace: string; kind: string; name: string; hosts: string[]; addresses: string[]; ports: number[]; internal?: string; monitoring?: boolean }
interface Facts {
  captures?: number; bringups?: number;
  /** Every restore that was created on the target, completed or not: what a rollback has to undo. */
  restores?: string[];
  capture?: { at: string; base: string; backup: string; items: number | null; replicas: { namespace: string; kind: string; name: string; replicas: number }[] };
  /** claims: the UID each claim had on the source when it was checked, by resource id. */
  frozen?: { at: string; claims?: Record<string, string> };
  bringup?: { at: string; restore: string | null; warnings: number };
  check?: { at: string; workloads: number; claims: number; addresses: Address[] };
}
interface Row { id: string; group_id: string; project_id: string; source: string; state: string; facts: string; created_at: string; updated_at: string; closed_at: string | null }

export async function clusters(db: DB, projectId: string) {
  const p = await db.selectFrom('projects').select(['source_cluster_id', 'target_cluster_id']).where('id', '=', projectId).executeTakeFirst();
  if (!p?.source_cluster_id || !p.target_cluster_id) throw new CopyError(409, 'Choose the project\'s source and target clusters first.');
  const rows = await db.selectFrom('clusters').select(['id', 'context_name', 'observed_uid']).where('id', 'in', [p.source_cluster_id, p.target_cluster_id]).where('retired_at', 'is', null).execute();
  const source = rows.find(r => r.id === p.source_cluster_id), target = rows.find(r => r.id === p.target_cluster_id);
  if (!source?.observed_uid || !target?.observed_uid) throw new CopyError(409, 'Check both clusters on the Clusters page first: their identity is not known yet.');
  return { source: { context: source.context_name, uid: source.observed_uid }, target: { context: target.context_name, uid: target.observed_uid } };
}

/** The group's namespaces, workloads and claims, and whether it is only part of its namespaces (refused when Velero brings the target up). */
export async function scope(db: DB, core: Core, group: Group, source: CutoverSource) {
  const members = (await db.selectFrom('group_members').select('resource_id').where('group_id', '=', group.id).execute()).map(m => m.resource_id);
  if (!members.length) throw new CopyError(409, 'This group has no workloads.');
  const workloads = members.map(m => { const [namespace, kind, ...name] = m.split('/'); return { namespace: namespace ?? '', kind: kind ?? '', name: name.join('/') }; });
  const other = workloads.filter(w => !KINDS.includes(w.kind));
  if (other.length) throw new CopyError(409, `A cutover covers Deployments, StatefulSets, DaemonSets and CronJobs. Not covered: ${other.slice(0, 3).map(w => `${w.namespace}/${w.kind}/${w.name}`).join(', ')}.`);
  const namespaces = [...new Set(workloads.map(w => w.namespace))].sort();
  const latest = await latestSourceSnapshot(db, group.project_id);
  // Workloads that are no longer on the source are kept as a record only: they neither belong to the namespace nor can they be moved.
  const all = (await db.selectFrom('workloads').select(['resource_id', 'namespace', 'platform', 'platform_override', 'state', 'snapshot_id']).where('project_id', '=', group.project_id).where('namespace', 'in', namespaces).execute()).filter(w => !isGone(w, latest));
  const inGroup = new Set(members);
  const outside = all.filter(w => effectivePlatform(w.platform, w.platform_override) === null && !inGroup.has(w.resource_id)).map(w => w.resource_id).sort();
  if (outside.length && source === 'velero') throw new CopyError(409, `Velero restores whole namespaces, and ${namespaces.join(', ')} ${namespaces.length > 1 ? 'have' : 'has'} workloads that are not in this group: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ` and ${outside.length - 5} more` : ''}. Add them to the group, or begin the cutover with GitOps or your own deployment: then a part of a namespace can be cut over.`);
  const absent = members.filter(m => !all.some(w => w.resource_id === m));
  if (absent.length) throw new CopyError(409, `These workloads of the group are not in the latest source inventory: ${absent.slice(0, 5).join(', ')}. Collect the source again and review the group.`);
  const claims = await groupClaims(db, core, group);
  const shared = claims.flatMap(c => c.consumers.filter(u => !inGroup.has(u) && KINDS.includes(u.split('/')[1] ?? '')).map(u => `${c.namespace}/${c.name} (${u})`));
  if (shared.length) throw new CopyError(409, `These claims are also used by workloads outside this group: ${shared.slice(0, 3).join(', ')}. A volume moves with everything that uses it: add those workloads to the group first.`);
  return { namespaces, workloads, claims, partial: outside.length > 0 };
}

export interface Manager { by: 'operator' | 'flux' | 'argocd'; kind: string; name: string; namespace: string | null }
/** What else manages the group's workloads on the source, from the latest inventory. */
export async function groupManagers(db: DB, core: Core, group: { id: string; project_id: string }): Promise<Record<string, Manager>> {
  const s = await db.selectFrom('snapshots').select('blob_hash').where('project_id', '=', group.project_id).where('side', '=', 'source').orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
  if (!s) return {};
  const members = (await db.selectFrom('group_members').select('resource_id').where('group_id', '=', group.id).execute()).map(m => m.resource_id);
  return (core.modules.groups as { managers: (raw: unknown, members: string[]) => Record<string, Manager> }).managers(await getBlob(db, s.blob_hash), members);
}

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/**
 * The commands that stop the group on the source, for the operator to run. A workload that something
 * else manages is put back when it is only scaled, so its manager is dealt with first: a Flux
 * HelmRelease is suspended, and what an operator runs is listed after everything else, so that an
 * operator that is itself in the group is already stopped.
 */
export function stopCommands(context: string, members: string[], managed: Record<string, Manager>, namespaces: string[], partial = false): string[] {
  const parts = members.map(id => { const [ns = '', kind = '', ...name] = id.split('/'); return { id, ns, kind, name: name.join('/') }; }).filter(w => w.kind === 'Deployment' || w.kind === 'StatefulSet');
  if (!parts.length) return [];
  const scale = (w: { ns: string; kind: string; name: string }) => `kubectl --context ${context} -n ${w.ns} scale ${w.kind.toLowerCase()}/${w.name} --replicas=0`;
  const out: string[] = [];
  const releases = new Map<string, { namespace: string; name: string }>(), apps = new Set<string>();
  for (const w of parts) { const m = managed[w.id]; if (m?.by === 'flux' && m.namespace) releases.set(`${m.namespace}/${m.name}`, { namespace: m.namespace, name: m.name }); if (m?.by === 'argocd') apps.add(m.name); }
  for (const r of [...releases.values()].sort((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`))) {
    out.push(`# Flux installs part of this group from HelmRelease ${r.namespace}/${r.name} and undoes a manual change: suspend it first`);
    if (SAFE.test(r.namespace) && SAFE.test(r.name)) out.push(`kubectl --context ${context} -n ${r.namespace} patch helmrelease ${r.name} --type merge -p '{"spec":{"suspend":true}}'`);
  }
  for (const a of [...apps].sort()) out.push(`# Argo CD application ${a} syncs part of this group: turn its automated sync off first, or it undoes a manual change`);
  const owned = parts.filter(w => managed[w.id]?.by === 'operator');
  out.push(...parts.filter(w => managed[w.id]?.by !== 'operator').map(scale));
  const owners = [...new Set(owned.map(w => `${managed[w.id]!.kind}/${managed[w.id]!.name}`))].sort();
  if (owned.length) out.push(`# ${owners.join(', ')}: an operator runs the workloads below and starts them again while it runs. Stop that operator first (it is stopped above if it is in this group), then:`, ...owned.map(scale));
  out.push(...namespaces.map(ns => `kubectl --context ${context} -n ${ns} get pods   # repeat until ${partial ? 'the Pods of these workloads are gone' : 'none is left; finished Job Pods may stay'}`));
  return out;
}

const open = (db: DB, groupId: string) => db.selectFrom('cutovers').selectAll().where('group_id', '=', groupId).where('state', '=', 'Open').executeTakeFirst() as Promise<Row | undefined>;
const facts = (row: Row): Facts => JSON.parse(row.facts) as Facts;
async function saveFacts(db: DB, row: Row, f: Facts) { await db.updateTable('cutovers').set({ facts: JSON.stringify(f), updated_at: new Date().toISOString() }).where('id', '=', row.id).execute(); }

async function dataMoved(db: DB, group: Group, claims: { id: string; uid?: string | null }[], f: Facts) {
  if (!claims.length) return { needed: false, done: true, moved: 0 };
  // What the stopped check saw on the cluster counts before the inventory, which may be older.
  const moved = (await movedClaims(db, group.project_id, claims.map(c => ({ id: c.id, uid: f.frozen?.claims?.[c.id] ?? c.uid ?? null })), await copiesCountFrom(db, group.id))).size;
  return { needed: true, done: moved === claims.length, moved };
}

/** Begins a cutover for the group. One can be open per group. */
export async function startCutover(db: DB, core: Core, group: Group, source: CutoverSource): Promise<string> {
  if (await open(db, group.id)) throw new CopyError(409, 'This group already has a cutover in progress.');
  await scope(db, core, group, source);
  await clusters(db, group.project_id);
  // A pilot left on the target has the same names as the objects the cutover brings up there.
  const members = (await db.selectFrom('group_members').select('resource_id').where('group_id', '=', group.id).execute()).map(m => m.resource_id);
  const piloted = members.length ? await db.selectFrom('runs').innerJoin('workloads', 'workloads.id', 'runs.workload_id').select(['workloads.resource_id as resource', 'runs.state as state'])
    .where('workloads.project_id', '=', group.project_id).where('workloads.resource_id', 'in', members).where('runs.state', 'not in', [...CLOSED, 'Validating', 'Validated']).execute() : [];
  if (piloted.length) throw new CopyError(409, `A pilot of ${piloted.slice(0, 5).map(p => `${p.resource} (${p.state === 'CleanupPending' || p.state === 'Cleaning' ? 'clean-up still finishing' : 'not cleaned up'})`).join(', ')} is still on the target. Clean the pilot up and wait until it is gone; the cutover brings up objects with the same names.`);
  const id = crypto.randomUUID(), now = new Date().toISOString();
  await db.insertInto('cutovers').values({ id, group_id: group.id, project_id: group.project_id, source, state: 'Open', facts: '{}', created_at: now, updated_at: now, closed_at: null }).execute();
  await record(db, 'group.cutover.started', `project/${group.project_id}`, { group: group.id, name: group.name, cutover: id, source });
  return id;
}

/** What may be done next, and why not when it may not. */
function gate(step: CutoverStep | 'deployed' | 'complete', source: CutoverSource, f: Facts, data: { done: boolean; needed: boolean }): string | null {
  const velero = source === 'velero';
  const fresh = f.frozen && Date.now() - Date.parse(f.frozen.at) <= FROZEN_FRESH_MS;
  if (step === 'capture') return !velero ? 'Objects are only captured when the target is brought up with Velero.' : f.bringup ? 'The target has already been brought up.' : null;
  if (step === 'frozen') return velero && !f.capture ? 'Capture the objects first, while the application still runs.' : null;
  if (step === 'bringup' || step === 'deployed') {
    if (step === 'bringup' && !velero) return 'With this cutover you deploy the application on the target yourself.';
    if (step === 'deployed' && velero) return 'With this cutover the engine brings the target up.';
    if (velero && !f.capture) return 'Capture the objects first.';
    if (!f.frozen) return 'Stop the application on the source and check that it is stopped first.';
    if (!data.done) return 'Move the group\'s volumes first (final copy or Velero move).';
    if (!fresh) return 'The check that the application is stopped is more than 30 minutes old. Check again first.';
    return null;
  }
  if (step === 'check') return f.bringup ? null : velero ? 'Bring the target up first.' : 'Deploy the application on the target and say so first.';
  return !f.check || !f.bringup || f.check.at < f.bringup.at ? 'Check the target after it was brought up first.' : null;
}

const TITLES = { capture: 'Capture the objects', frozen: 'Application stopped on the source', data: 'Volumes moved', bringup: 'Bring up on the target', check: 'Target ready', complete: 'Traffic switched' } as const;
type StepKey = keyof typeof TITLES;

/** The cutover as the group views show it. */
export async function cutoverView(db: DB, core: Core, group: Group) {
  const row = await open(db, group.id) ?? await db.selectFrom('cutovers').selectAll().where('group_id', '=', group.id).orderBy('created_at', 'desc').limit(1).executeTakeFirst() as Row | undefined;
  if (!row) return null;
  const f = facts(row), source = row.source as CutoverSource, isOpen = row.state === 'Open';
  let claims: { id: string; uid: string | null }[] = [], namespaces: string[] = [], partial = false, scopeProblem: string | null = null;
  try { const s = await scope(db, core, group, source); claims = s.claims; namespaces = s.namespaces; partial = s.partial; } catch (e) { scopeProblem = e instanceof CopyError ? e.message : 'The group could not be read.'; }
  const data = await dataMoved(db, group, claims, f);
  const step = (key: StepKey, done: boolean, blocked: string | null, detail: string | null, at?: string) => ({ key: key as StepKey, title: TITLES[key] as string, status: done ? 'done' : !isOpen ? 'blocked' : blocked ? 'blocked' : 'ready', blocked: done || !isOpen ? null : blocked, detail, at: at ?? null });
  const steps = [
    ...(source === 'velero' ? [step('capture', !!f.capture, gate('capture', source, f, data), f.capture ? `Backup ${f.capture.backup}${f.capture.items != null ? `, ${f.capture.items} objects` : ''}` : 'One Velero backup of the namespaces\' objects, without volume data, taken while the application runs.', f.capture?.at)] : []),
    step('frozen', !!f.frozen, gate('frozen', source, f, data), f.frozen ? (partial ? 'None of the group\'s Pods ran on the source.' : 'No Pod ran in the group\'s namespaces on the source.') : partial ? 'You stop the group\'s workloads on the source; the engine checks that none of their Pods runs and that nothing uses the group\'s claims. Other workloads in the namespace may keep running.' : 'You stop the application on the source; the engine checks that no Pod runs there.', f.frozen?.at),
    { key: 'data' as StepKey, title: TITLES.data as string, status: !data.needed ? 'not-needed' : data.done ? 'done' : 'blocked', blocked: data.done ? null : 'Stop the application and check that it is stopped; then the volumes are moved from here.', detail: data.needed ? `${data.moved} of ${claims.length} volumes moved` : 'This group has no volumes.', at: null },
    step('bringup', !!f.bringup, gate(source === 'velero' ? 'bringup' : 'deployed', source, f, data), f.bringup ? (f.bringup.restore ? `Restore ${f.bringup.restore}${f.bringup.warnings ? `, ${f.bringup.warnings} warnings` : ''}` : 'You deployed the application on the target.') : source === 'velero' ? 'One Velero restore of the captured objects. Nothing that exists on the target is overwritten.' : source === 'gitops' ? 'You sync the application to the target with your GitOps tool, then say so here.' : 'You deploy the application on the target, then say so here.', f.bringup?.at),
    step('check', !!f.check && !!f.bringup && f.check.at >= f.bringup.at, gate('check', source, f, data), f.check ? `${f.check.workloads} workload${f.check.workloads === 1 ? '' : 's'} ready${f.check.claims ? `, ${f.check.claims} claim${f.check.claims === 1 ? '' : 's'} Bound` : ''}` : 'Every workload ready on the target and every claim Bound.', f.check?.at),
    step('complete', row.state === 'Completed', gate('complete', source, f, data), row.state === 'Completed' ? 'You switched traffic to the target.' : 'You point DNS or the load balancer at the target, then say so here. The engine does not switch traffic.', row.state === 'Completed' ? row.closed_at ?? undefined : undefined),
  ];
  let managed: Record<string, Manager> = {};
  try { managed = await groupManagers(db, core, group); } catch { managed = {}; }
  let rollback: string[] = [];
  // Stopping the source is the operator's step: these are the commands for it, never run by the engine.
  // An operator-managed workload must be stopped through its operator, which would scale it back up.
  let stop: string[] = [];
  if (isOpen && !f.frozen) {
    try {
      const c = await clusters(db, group.project_id);
      const members = (await db.selectFrom('group_members').select('resource_id').where('group_id', '=', group.id).orderBy('resource_id').execute()).map(m => m.resource_id);
      stop = stopCommands(c.source.context, members, managed, namespaces, partial);
    } catch { stop = []; }
  }
  const restores = f.restores ?? [];
  if (f.bringup || restores.length) {
    try {
      const c = await clusters(db, group.project_id);
      rollback = [
        ...namespaces.flatMap(ns => restores.map(r => `kubectl --context ${c.target.context} -n ${ns} delete deployments,statefulsets,daemonsets,cronjobs -l velero.io/restore-name=${r}`)),
        ...(restores.length ? [] : namespaces.map(ns => `# on the target (${c.target.context}), stop what you deployed in ${ns}`)),
        ...(f.capture?.replicas ?? []).filter(w => w.replicas > 0).map(w => `kubectl --context ${c.source.context} -n ${w.namespace} scale ${w.kind.toLowerCase()}/${w.name} --replicas=${w.replicas}`),
      ];
    } catch { rollback = []; }
  }
  return { id: row.id, state: row.state, source, startedAt: row.created_at, closedAt: row.closed_at, problem: isOpen ? scopeProblem : null, steps, addresses: f.check?.addresses ?? [], rollback, stop, partial,
    managed: Object.entries(managed).map(([resource, m]) => ({ resource, ...m })).sort((a, b) => a.resource.localeCompare(b.resource)),
    next: isOpen ? steps.find(s => s.status === 'ready')?.key ?? null : null };
}

async function busy(db: DB, groupId: string) {
  if (await db.selectFrom('group_actions').select('id').where('group_id', '=', groupId).where('state', '=', 'Running').executeTakeFirst()) throw new CopyError(409, 'An action for this group is still running.');
}

/** Queues one step that needs a cluster, after its preconditions have been checked. */
export async function requestCutoverStep(db: DB, core: Core, config: Config, jobs: JobRunner, group: Group, step: CutoverStep): Promise<string> {
  const row = await open(db, group.id);
  if (!row) throw new CopyError(409, 'Begin a cutover for this group first.');
  await busy(db, group.id);
  const s = await scope(db, core, group, row.source as CutoverSource);
  const blocked = gate(step, row.source as CutoverSource, facts(row), await dataMoved(db, group, s.claims, facts(row)));
  if (blocked) throw new CopyError(409, blocked);
  await clusters(db, group.project_id);
  const missing = (await veleroLogins(db, config, group.project_id)).filter(l => !l.present);
  if (missing.length) throw new CopyError(409, `The engine reads and uses both clusters for a cutover through the Velero login, which is not in its kubeconfig. Create with: ${missing.map(l => l.command).join(' and ')}`);
  const id = await saveAction(db, group, `cutover-${step}`, 'Running', [], 'Queued.');
  await jobs.enqueue('group-cutover', { actionId: id, groupId: group.id, cutoverId: row.id, step }, group.project_id);
  return id;
}

/**
 * Starts a group over after a completed cutover, to move it once more from the beginning (a test
 * run to repeat, or an application that was taken back to the source). The completed cutover stays
 * on record as started over; from then on the group counts as not moved: its earlier copies are out
 * of date, and it can be synced, rehearsed and cut over again. Nothing changes on a cluster: that the
 * application no longer runs on the target is the operator's word, as with a rollback.
 */
export async function startOver(db: DB, group: Group, body: { confirmGroup?: string; targetRemoved?: boolean }) {
  const row = await db.selectFrom('cutovers').selectAll().where('group_id', '=', group.id).orderBy('created_at', 'desc').limit(1).executeTakeFirst();
  if (!row || row.state !== 'Completed') throw new CopyError(409, 'Only a group whose last cutover was completed can be started over.');
  await busy(db, group.id);
  if (body.confirmGroup !== group.name) throw new CopyError(400, `Type the group name (${group.name}) to confirm.`);
  if (body.targetRemoved !== true) throw new CopyError(400, 'Confirm that the application no longer runs on the target and runs on the source again.');
  const now = new Date().toISOString();
  await db.transaction().execute(async trx => {
    await trx.updateTable('cutovers').set({ state: 'StartedOver', updated_at: now }).where('id', '=', row.id).where('state', '=', 'Completed').execute();
    // A sync left from before the cutover would begin to copy by itself the moment the target is free again.
    await trx.deleteFrom('group_syncs').where('group_id', '=', group.id).execute();
  });
  await record(db, 'group.cutover.started-over', `project/${group.project_id}`, { group: group.id, name: group.name, cutover: row.id });
}

/** The operator's own steps: they deployed the target themselves, switched traffic, rolled back, or gave up before bringing up. */
export async function confirmCutover(db: DB, core: Core, group: Group, what: 'deployed' | 'complete' | 'rollback' | 'abandon', body: { confirmGroup?: string; trafficSwitched?: boolean; sourceRestarted?: boolean }) {
  const row = await open(db, group.id);
  if (!row) throw new CopyError(409, 'This group has no cutover in progress.');
  await busy(db, group.id);
  if (body.confirmGroup !== group.name) throw new CopyError(400, `Type the group name (${group.name}) to confirm.`);
  const f = facts(row), now = new Date().toISOString(), source = row.source as CutoverSource;
  const close = async (state: string) => { await db.updateTable('cutovers').set({ state, closed_at: now, updated_at: now }).where('id', '=', row.id).execute(); await record(db, `group.cutover.${state === 'Completed' ? 'completed' : state === 'RolledBack' ? 'rolled-back' : 'abandoned'}`, `project/${group.project_id}`, { group: group.id, name: group.name, cutover: row.id }); };
  if (what === 'deployed' || what === 'complete') {
    const s = await scope(db, core, group, source);
    const blocked = gate(what, source, f, await dataMoved(db, group, s.claims, f));
    if (blocked) throw new CopyError(409, blocked);
  }
  if (what === 'deployed') { f.bringup = { at: now, restore: null, warnings: 0 }; delete f.check; await saveFacts(db, row, f); await record(db, 'group.cutover.deployed', `project/${group.project_id}`, { group: group.id, name: group.name, cutover: row.id, source }); return; }
  if (what === 'complete') {
    if (body.trafficSwitched !== true) throw new CopyError(400, 'Confirm that traffic now goes to the target.');
    return close('Completed');
  }
  if (what === 'rollback') {
    if (!f.bringup && !f.restores?.length) throw new CopyError(409, 'Nothing was brought up on the target. Abandon the cutover instead.');
    if (body.sourceRestarted !== true) throw new CopyError(400, 'Confirm that you removed the application from the target and started it on the source again.');
    return close('RolledBack');
  }
  if (f.bringup || f.restores?.length) throw new CopyError(409, 'Objects were restored on the target. Roll back instead of abandoning.');
  return close('Abandoned');
}

interface Receipt { status?: string; reason?: string; backup?: string; restore?: string; items?: number | null; restoreWarnings?: number; replicas?: { namespace: string; kind: string; name: string; replicas: number }[]; workloads?: unknown[]; targetClaims?: unknown[]; sourceClaims?: { namespace: string; name: string; uid: string }[]; addresses?: Address[] }

export function groupCutoverHandler(db: DB, core: Core, config: Config, options: { timeoutSeconds?: number } = {}): JobHandler {
  return {
    retryable: false,
    async run({ payload, stopping }) {
      const { actionId, groupId, cutoverId, step } = payload as { actionId: string; groupId: string; cutoverId: string; step: CutoverStep };
      const kind: ActionKind = `cutover-${step}`;
      const group = await db.selectFrom('groups').select(['id', 'project_id', 'name']).where('id', '=', groupId).executeTakeFirst();
      if (!group) throw new JobFailure('The group no longer exists.');
      const finish = async (state: 'Done' | 'Refused' | 'Failed', note: string) => { await saveAction(db, group, kind, state, [], note, actionId); };
      try {
        const row = await db.selectFrom('cutovers').selectAll().where('id', '=', cutoverId).where('state', '=', 'Open').executeTakeFirst() as Row | undefined;
        if (!row) throw new CopyError(409, 'The cutover is no longer open.');
        const s = await scope(db, core, group, row.source as CutoverSource), cl = await clusters(db, group.project_id), f = facts(row);
        const base = step === 'capture' ? `studio-cut-${group.id.replace(/-/g, '').slice(0, 8)}-${row.id.replace(/-/g, '').slice(0, 4)}-${(f.captures ?? 0) + 1}` : f.capture?.base ?? `studio-cut-${group.id.replace(/-/g, '').slice(0, 8)}`;
        const attempt = (f.bringups ?? 0) + 1;
        // The attempt is counted before the runner starts, so a name is never used twice even if the engine stops.
        if (step === 'capture') { f.captures = (f.captures ?? 0) + 1; await saveFacts(db, row, f); }
        if (step === 'bringup') { f.bringups = attempt; await saveFacts(db, row, f); }
        const dir = path.join(config.dataDir, 'cutovers', actionId);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const requestFile = path.join(dir, 'request.json'), out = path.join(dir, 'receipt.json'), progressFile = path.join(dir, 'progress.txt');
        const timeoutSeconds = options.timeoutSeconds ?? 3600;
        fs.writeFileSync(requestFile, JSON.stringify({
          kind: 'CutoverRequest', cutoverId: row.id, name: base, attempt, timeoutSeconds,
          source: { context: veleroContext(cl.source.context), clusterUid: cl.source.uid, veleroNamespace: config.veleroNamespace, ...(config.veleroSourceLocation ? { backupLocation: config.veleroSourceLocation } : {}) },
          target: { context: veleroContext(cl.target.context), clusterUid: cl.target.uid, veleroNamespace: config.veleroNamespace },
          ...(s.partial ? { partial: true } : {}), namespaces: s.namespaces, workloads: s.workloads, claims: s.claims.map(c => ({ namespace: c.namespace, name: c.name })),
        }), { mode: 0o600 });
        let shown = '', saving: Promise<unknown> = Promise.resolve();
        const follow = setInterval(() => {
          let text = '';
          try { text = fs.readFileSync(progressFile, 'utf8').slice(0, 300); } catch { return; }
          if (text && text !== shown) { shown = text; saving = saving.then(() => saveAction(db, group, kind, 'Running', [], text, actionId)).catch(() => undefined); }
        }, 5000);
        try { await runPython(config, 'cutover-runner.py', [step, '--request', requestFile, '--out', out, '--progress', progressFile], (timeoutSeconds + 1800) * 1000, stopping); }
        finally { clearInterval(follow); await saving; }
        let receipt: Receipt | null = null;
        try { receipt = JSON.parse(fs.readFileSync(out, 'utf8')) as Receipt; } catch { /* no receipt: a failure */ }
        const passed = receipt?.status === 'Passed', now = new Date().toISOString();
        const latest = facts((await db.selectFrom('cutovers').selectAll().where('id', '=', row.id).executeTakeFirstOrThrow()) as Row);
        if (step === 'bringup' && receipt?.restore) latest.restores = [...new Set([...(latest.restores ?? []), receipt.restore])];
        if (passed) {
          if (step === 'capture') { latest.capture = { at: now, base, backup: receipt?.backup ?? `${base}-objects`, items: receipt?.items ?? null, replicas: receipt?.replicas ?? [] }; delete latest.frozen; }
          if (step === 'frozen') latest.frozen = { at: now, claims: Object.fromEntries((receipt?.sourceClaims ?? []).map(c => [`${c.namespace}/PersistentVolumeClaim/${c.name}`, c.uid])) };
          if (step === 'bringup') { latest.bringup = { at: now, restore: receipt?.restore ?? null, warnings: receipt?.restoreWarnings ?? 0 }; delete latest.check; }
          if (step === 'check') latest.check = { at: now, workloads: receipt?.workloads?.length ?? 0, claims: receipt?.targetClaims?.length ?? 0, addresses: receipt?.addresses ?? [] };
        } else {
          if (step === 'frozen') delete latest.frozen;
          if (step === 'check') delete latest.check;
        }
        await saveFacts(db, row, latest);
        const done: Record<CutoverStep, string> = { capture: `The objects were captured in backup ${receipt?.backup ?? ''}.`, frozen: `The application is stopped on the source: ${s.partial ? 'none of the group\'s Pods runs' : 'no Pod runs in the group\'s namespaces'}.`, bringup: `The objects were restored on the target by ${receipt?.restore ?? ''}.`, check: 'The target is ready.' };
        const note = passed ? done[step] : receipt ? receipt.reason ?? 'The step did not pass.' : 'The step stopped without a result. A backup or restore it started may still be running in Velero.';
        await finish(passed ? 'Done' : receipt?.status === 'Refused' ? 'Refused' : 'Failed', note);
        if (!passed) throw new JobFailure(note);
        return { step };
      } catch (e) {
        if (e instanceof JobFailure) throw e;
        const still = await db.selectFrom('group_actions').select('state').where('id', '=', actionId).executeTakeFirst();
        if (still?.state === 'Running') await finish(e instanceof CopyError ? 'Refused' : 'Failed', e instanceof CopyError ? e.message : 'The step could not be run.');
        throw e instanceof CopyError ? new JobFailure(e.message) : e;
      }
    },
  };
}
