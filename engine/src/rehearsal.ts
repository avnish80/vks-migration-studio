import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { record } from './audit.js';
import type { Config } from './config.js';
import type { Core } from './core.js';
import type { DB } from './db/index.js';
import { CopyError, runPython } from './copy.js';
import { saveAction, type ActionKind } from './groupCopies.js';
import { clusters, scope } from './groupCutover.js';
import { veleroContext, veleroLogins } from './groupVelero.js';
import { JobFailure, type JobHandler, type JobRunner } from './jobs.js';
import { targetInUse } from './moved.js';

/*
 * A rehearsal of a group's cutover, with no downtime: the group is brought up on the target a second
 * time, in side namespaces ("<namespace>-rehearsal"), on a copy of the data the sync has put there,
 * while the application keeps running on the source. It tells whether the application comes up on
 * the target and how long that takes.
 *
 *   up      one Velero backup of the objects on the source; on the target, Velero snapshots the
 *           synced claims and restores them into the side namespaces; a NetworkPolicy cuts those off;
 *           then the objects are restored there and the engine waits for them to be ready
 *   check   whether the rehearsed application is ready now
 *   ended   the operator deleted the side namespaces; the engine only verifies it
 *
 * The engine deletes nothing, and never touches the group's real namespaces on the target.
 */

export type RehearsalStep = 'up' | 'check' | 'ended';
type Group = { id: string; project_id: string; name: string };
interface Scope { namespaces: string[]; workloads: { namespace: string; kind: string; name: string }[]; claims: { namespace: string; name: string }[] }
interface Facts { base?: string; /** What the rehearsal was started for: it is looked at and ended as that, whatever happens to the group since. */ scope?: Scope; namespaces?: string[]; backup?: string; dataBackup?: string; restores?: string[]; workloads?: number; ready?: { at: string; seconds: number | null }; waiting?: string; reason?: string; nothingLeft?: boolean }
interface Row { id: string; group_id: string; project_id: string; state: string; facts: string; created_at: string; updated_at: string; closed_at: string | null }
const SUFFIX = '-rehearsal';
const facts = (row: Row): Facts => { try { return JSON.parse(row.facts) as Facts; } catch { return {}; } };

const latest = (db: DB, groupId: string) => db.selectFrom('rehearsals').selectAll().where('group_id', '=', groupId).orderBy('created_at', 'desc').limit(1).executeTakeFirst() as Promise<Row | undefined>;

/** A rehearsal whose start was cut short by a restart is one that may have left things on the target. */
async function settled(db: DB, row: Row | undefined): Promise<Row | undefined> {
  if (!row || row.state !== 'Starting') return row;
  if (await db.selectFrom('group_actions').select('id').where('group_id', '=', row.group_id).where('kind', '=', 'rehearsal-up').where('state', '=', 'Running').executeTakeFirst()) return row;
  const f = { ...facts(row), reason: facts(row).reason ?? 'The engine stopped while the rehearsal was starting. Parts of it may be on the target.' };
  await db.updateTable('rehearsals').set({ state: 'Failed', facts: JSON.stringify(f), updated_at: new Date().toISOString() }).where('id', '=', row.id).where('state', '=', 'Starting').execute();
  return { ...row, state: 'Failed', facts: JSON.stringify(f) };
}

/** The group's rehearsal that is not ended yet, if any: while there is one, no cutover begins and no other rehearsal starts. */
export async function openRehearsal(db: DB, groupId: string): Promise<{ id: string; state: string } | null> {
  const row = await settled(db, await latest(db, groupId));
  return row && row.state !== 'Ended' ? { id: row.id, state: row.state } : null;
}

async function busy(db: DB, groupId: string) {
  if (await db.selectFrom('group_actions').select('id').where('group_id', '=', groupId).where('state', '=', 'Running').executeTakeFirst()) throw new CopyError(409, 'An action for this group is still running.');
}

/** The rehearsal as the group views show it. */
export async function rehearsalView(db: DB, group: Group, veleroNamespace = 'velero') {
  const row = await settled(db, await latest(db, group.id));
  if (!row) return null;
  const f = facts(row), namespaces = f.namespaces ?? [];
  let commands: string[] = [], look: string[] = [];
  if (row.state !== 'Ended' && row.state !== 'Starting') {
    try {
      const c = await clusters(db, group.project_id);
      look = namespaces.map(ns => `kubectl --context ${c.target.context} -n ${ns} get pods,pvc`);
      commands = [
        ...namespaces.map(ns => `kubectl --context ${c.target.context} delete namespace ${ns}`),
        ...(f.dataBackup ? [`# The snapshots Velero took of the claims expire by themselves after a day. To remove them now:`, `kubectl --context ${c.target.context} -n ${veleroNamespace} create -f - <<< '${JSON.stringify({ apiVersion: 'velero.io/v1', kind: 'DeleteBackupRequest', metadata: { generateName: 'studio-reh-delete-' }, spec: { backupName: f.dataBackup } })}'`] : []),
      ];
    } catch { commands = []; look = []; }
  }
  return { id: row.id, state: row.state, startedAt: row.created_at, closedAt: row.closed_at, namespaces, ready: f.ready ?? null, waiting: f.waiting ?? null, reason: f.reason ?? null, workloads: f.workloads ?? null, nothingLeft: f.nothingLeft === true, look, cleanup: commands };
}

/** Everything that decides whether a rehearsal may start, read from the engine's own records. */
async function ready(db: DB, core: Core, config: Config, group: Group) {
  if (await db.selectFrom('cutovers').select('id').where('group_id', '=', group.id).where('state', '=', 'Open').executeTakeFirst()) throw new CopyError(409, 'A cutover of this group is in progress. A rehearsal comes before the cutover, not during it.');
  const used = await targetInUse(db, group.id);
  if (used) throw new CopyError(409, 'This group was cut over: the application already runs on the target.');
  let s: Awaited<ReturnType<typeof scope>>;
  try { s = await scope(db, core, group, 'velero'); }
  catch (e) { throw e instanceof CopyError ? new CopyError(e.status, e.message.replace(/, or begin the cutover with GitOps[^.]*\./, '.').replace('A cutover covers', 'A rehearsal covers')) : e; }
  const long = s.namespaces.find(n => (n + SUFFIX).length > 63);
  if (long) throw new CopyError(409, `The name of namespace ${long} is too long to add "${SUFFIX}" to it.`);
  await clusters(db, group.project_id);
  const missing = (await veleroLogins(db, config, group.project_id)).filter(l => !l.present);
  if (missing.length) throw new CopyError(409, `A rehearsal uses Velero on both clusters through the Velero login, which is not in the engine's kubeconfig. Create with: ${missing.map(l => l.command).join(' and ')}`);
  if (s.claims.length) {
    // The data a rehearsal runs on is what a copy has already put on the target, and no copy may be writing to it.
    const copies = await db.selectFrom('copies').select(['claim_id', 'state']).where('project_id', '=', group.project_id).where('claim_id', 'in', s.claims.map(c => c.id)).where('state', '!=', 'Discarded').execute();
    const running = copies.filter(c => ['Seeding', 'Finalizing', 'Verifying'].includes(c.state));
    if (running.length) throw new CopyError(409, 'A copy of this group is running. Start the rehearsal when the pass has ended.');
    const there = new Set(copies.filter(c => c.state === 'Seeded' || c.state === 'Copied').map(c => c.claim_id));
    const without = s.claims.filter(c => !there.has(c.id)).map(c => `${c.namespace}/${c.name}`);
    if (without.length) throw new CopyError(409, `A rehearsal runs on a copy of the data that is already on the target, and these volumes have none there yet: ${without.slice(0, 5).join(', ')}${without.length > 5 ? ` and ${without.length - 5} more` : ''}. Sync the group first and wait for its first pass. Volumes that move with Velero only arrive during the cutover, so such a group cannot be rehearsed.`);
  }
  return s;
}

/** Starts a rehearsal. One can be open per group. */
export async function startRehearsal(db: DB, core: Core, config: Config, jobs: JobRunner, group: Group, body: { confirmGroup?: string; secondCopyUnderstood?: boolean }): Promise<string> {
  if (await openRehearsal(db, group.id)) throw new CopyError(409, 'This group already has a rehearsal. End it first.');
  await busy(db, group.id);
  if (body.confirmGroup !== group.name) throw new CopyError(400, `Type the group name (${group.name}) to confirm.`);
  if (body.secondCopyUnderstood !== true) throw new CopyError(400, 'Confirm that a second copy of the application may start on the target, cut off from the network.');
  const s = await ready(db, core, config, group);
  const id = crypto.randomUUID(), now = new Date().toISOString();
  const base = `studio-reh-${group.id.replace(/-/g, '').slice(0, 8)}-${id.replace(/-/g, '').slice(0, 6)}`;
  await db.insertInto('rehearsals').values({ id, group_id: group.id, project_id: group.project_id, state: 'Starting', facts: JSON.stringify({ base, scope: { namespaces: s.namespaces, workloads: s.workloads, claims: s.claims.map(c => ({ namespace: c.namespace, name: c.name })) }, namespaces: s.namespaces.map(n => n + SUFFIX) } satisfies Facts), created_at: now, updated_at: now, closed_at: null }).execute();
  const actionId = await saveAction(db, group, 'rehearsal-up', 'Running', [], 'Queued.');
  await jobs.enqueue('group-rehearsal', { actionId, groupId: group.id, rehearsalId: id, step: 'up' }, group.project_id);
  await record(db, 'group.rehearsal.started', `project/${group.project_id}`, { group: group.id, name: group.name, rehearsal: id });
  return id;
}

/** Looks at a rehearsal again, or verifies that the operator removed it. */
export async function requestRehearsalStep(db: DB, config: Config, jobs: JobRunner, group: Group, step: 'check' | 'ended'): Promise<string> {
  const row = await settled(db, await latest(db, group.id));
  if (!row || row.state === 'Ended') throw new CopyError(409, 'This group has no rehearsal.');
  await busy(db, group.id);
  if (row.state === 'Starting') throw new CopyError(409, 'The rehearsal is still starting.');
  if (step === 'check' && row.state === 'Failed') throw new CopyError(409, 'This rehearsal was not brought up completely, so there is nothing to wait for. Look at what is there, then end it.');
  const missing = (await veleroLogins(db, config, group.project_id)).filter(l => !l.present);
  if (missing.length) throw new CopyError(409, `The engine reads the target through the Velero login, which is not in its kubeconfig. Create with: ${missing.map(l => l.command).join(' and ')}`);
  const actionId = await saveAction(db, group, `rehearsal-${step}`, 'Running', [], 'Queued.');
  await jobs.enqueue('group-rehearsal', { actionId, groupId: group.id, rehearsalId: row.id, step }, group.project_id);
  return actionId;
}

interface Receipt { status?: string; reason?: string; started?: boolean; ready?: boolean; readySeconds?: number; waiting?: string; backup?: string; dataBackup?: string; restores?: string[]; namespaces?: string[]; workloads?: unknown[] }

export function groupRehearsalHandler(db: DB, config: Config, options: { timeoutSeconds?: number; readySeconds?: number } = {}): JobHandler {
  return {
    retryable: false,
    async run({ payload, stopping }) {
      const { actionId, groupId, rehearsalId, step } = payload as { actionId: string; groupId: string; rehearsalId: string; step: RehearsalStep };
      const kind: ActionKind = `rehearsal-${step}`;
      const group = await db.selectFrom('groups').select(['id', 'project_id', 'name']).where('id', '=', groupId).executeTakeFirst();
      if (!group) throw new JobFailure('The group no longer exists.');
      const finish = async (state: 'Done' | 'Refused' | 'Failed', note: string) => { await saveAction(db, group, kind, state, [], note, actionId); };
      const save = async (state: string, f: Facts, closed = false) => { const now = new Date().toISOString(); await db.updateTable('rehearsals').set({ state, facts: JSON.stringify(f), updated_at: now, ...(closed ? { closed_at: now } : {}) }).where('id', '=', rehearsalId).execute(); };
      const row = await db.selectFrom('rehearsals').selectAll().where('id', '=', rehearsalId).executeTakeFirst() as Row | undefined;
      try {
        if (!row || row.state === 'Ended') throw new CopyError(409, 'The rehearsal is no longer there.');
        const f = facts(row), cl = await clusters(db, group.project_id);
        const s = f.scope;
        if (!s || !f.base) throw new CopyError(409, 'The rehearsal\'s record is incomplete.');
        const dir = path.join(config.dataDir, 'rehearsals', actionId);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const requestFile = path.join(dir, 'request.json'), out = path.join(dir, 'receipt.json'), progressFile = path.join(dir, 'progress.txt');
        const timeoutSeconds = options.timeoutSeconds ?? 3600, readySeconds = options.readySeconds ?? 900;
        fs.writeFileSync(requestFile, JSON.stringify({
          kind: 'RehearsalRequest', rehearsalId, name: f.base, timeoutSeconds, readySeconds,
          source: { context: veleroContext(cl.source.context), clusterUid: cl.source.uid, veleroNamespace: config.veleroNamespace, ...(config.veleroSourceLocation ? { backupLocation: config.veleroSourceLocation } : {}) },
          target: { context: veleroContext(cl.target.context), clusterUid: cl.target.uid, veleroNamespace: config.veleroNamespace },
          namespaces: s.namespaces, workloads: s.workloads, claims: s.claims,
        }), { mode: 0o600 });
        let shown = '', saving: Promise<unknown> = Promise.resolve();
        const follow = setInterval(() => {
          let text = '';
          try { text = fs.readFileSync(progressFile, 'utf8').slice(0, 300); } catch { return; }
          if (text && text !== shown) { shown = text; saving = saving.then(() => saveAction(db, group, kind, 'Running', [], text, actionId)).catch(() => undefined); }
        }, 5000);
        try { await runPython(config, 'rehearsal-runner.py', [step, '--request', requestFile, '--out', out, '--progress', progressFile], (timeoutSeconds * 3 + readySeconds + 1800) * 1000, stopping); }
        finally { clearInterval(follow); await saving; }
        let receipt: Receipt | null = null;
        try { receipt = JSON.parse(fs.readFileSync(out, 'utf8')) as Receipt; } catch { /* no receipt: a failure */ }
        const passed = receipt?.status === 'Passed', now = new Date().toISOString();
        let note: string; const state: 'Done' | 'Refused' | 'Failed' = passed ? 'Done' : receipt?.status === 'Refused' ? 'Refused' : 'Failed';
        const came = (seconds: number | null | undefined) => seconds == null ? 'The rehearsed application is ready.' : `The rehearsed application came up in ${seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`}.`;
        if (step === 'up') {
          const next: Facts = { ...f, ...(receipt?.backup ? { backup: receipt.backup } : {}), ...(receipt?.dataBackup ? { dataBackup: receipt.dataBackup } : {}), restores: receipt?.restores ?? [], workloads: receipt?.workloads?.length ?? s.workloads.length };
          delete next.ready; delete next.waiting; delete next.reason;
          if (passed && receipt?.ready) { next.ready = { at: now, seconds: receipt.readySeconds ?? null }; await save('Ready', next); note = `${came(receipt.readySeconds)} Look at it in ${(f.namespaces ?? []).join(', ')}, then end the rehearsal.`; }
          else if (passed) { next.waiting = receipt?.waiting ?? 'Not every workload is ready.'; await save('NotReady', next); note = `The rehearsal was brought up, but it is not ready: ${next.waiting}`; }
          else if (receipt?.status === 'Refused') { next.reason = receipt.reason ?? 'The rehearsal was refused.'; next.nothingLeft = true; await save('Ended', next, true); note = `${next.reason} Nothing was started on the target.`; }
          else { next.reason = receipt?.reason ?? 'The start stopped without a result. A backup or restore it began may still be running in Velero.'; await save('Failed', next); note = `${next.reason} What was created is still on the target: look at it, then end the rehearsal.`; }
          await record(db, 'group.rehearsal.up', `project/${group.project_id}`, { group: group.id, name: group.name, rehearsal: rehearsalId, outcome: passed ? (receipt?.ready ? 'ready' : 'not-ready') : state.toLowerCase() });
        } else if (step === 'check') {
          const next: Facts = { ...f };
          if (passed && receipt?.ready) { delete next.waiting; next.ready = next.ready ?? { at: now, seconds: null }; await save('Ready', next); note = came(null); }
          else if (passed) { next.waiting = receipt?.waiting ?? 'Not every workload is ready.'; delete next.ready; await save('NotReady', next); note = `Not ready: ${next.waiting}`; }
          else note = receipt?.reason ?? 'The check stopped without a result.';
        } else {
          if (passed) { await save('Ended', f, true); note = 'The rehearsal is removed from the target.'; await record(db, 'group.rehearsal.ended', `project/${group.project_id}`, { group: group.id, name: group.name, rehearsal: rehearsalId }); }
          else note = receipt?.reason ?? 'The check stopped without a result.';
        }
        await finish(state, note);
        if (!passed) throw new JobFailure(note);
        return { step };
      } catch (e) {
        if (e instanceof JobFailure) throw e;
        const message = e instanceof CopyError ? e.message : 'The step could not be run.';
        // A start that never reached the cluster leaves nothing behind.
        if (step === 'up' && row && row.state === 'Starting') await save('Ended', { ...facts(row), reason: message, nothingLeft: true }, true);
        const still = await db.selectFrom('group_actions').select('state').where('id', '=', actionId).executeTakeFirst();
        if (still?.state === 'Running') await finish(e instanceof CopyError ? 'Refused' : 'Failed', message);
        throw e instanceof CopyError ? new JobFailure(message) : e;
      }
    },
  };
}
