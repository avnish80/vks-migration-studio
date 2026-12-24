import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import type { Core } from './core.js';
import type { DB } from './db/index.js';
import { CopyError, runPython } from './copy.js';
import { groupClaims, saveAction, type ActionItem } from './groupCopies.js';
import { JobFailure, type JobHandler, type JobRunner } from './jobs.js';
import { listContexts } from './kube.js';

/*
 * Moves the volumes of an application group with Velero: one backup on the source with the data
 * moved to S3, then one restore of the claims on the target (dist/velero-runner.py). One shot: the
 * applications are stopped first. Velero works by namespace, so every claim in the group's
 * namespaces moves together and each must have the Velero decision.
 */

export const VELERO_STRATEGY = 'Velero/Kopia backup and restore';
/** The Velero login is found by name: "<cluster context>-velero". */
export const veleroContext = (clusterContext: string) => `${clusterContext}-velero`;
type Group = { id: string; project_id: string; name: string };

/** After this long without a change in what a move reports, the note says so. Velero itself waits much longer. */
export const STALL_MS = 10 * 60 * 1000;
/** What a running move reports, with a notice once it has not changed for a while. */
export function stalledNote(text: string, idleMs: number, sourceContext: string, targetContext: string, veleroNamespace: string): string {
  if (idleMs < STALL_MS) return text;
  return `${text} · No change for ${Math.floor(idleMs / 60000)} minutes. Velero keeps waiting; see what it is doing with: kubectl --context ${sourceContext} -n ${veleroNamespace} get datauploads, and on the target: kubectl --context ${targetContext} -n ${veleroNamespace} get datadownloads`;
}

async function clusters(db: DB, projectId: string) {
  const p = await db.selectFrom('projects').select(['source_cluster_id', 'target_cluster_id']).where('id', '=', projectId).executeTakeFirst();
  if (!p?.source_cluster_id || !p.target_cluster_id) throw new CopyError(409, 'Choose the project\'s source and target clusters first.');
  const rows = await db.selectFrom('clusters').select(['id', 'context_name', 'observed_uid']).where('id', 'in', [p.source_cluster_id, p.target_cluster_id]).where('retired_at', 'is', null).execute();
  const source = rows.find(r => r.id === p.source_cluster_id), target = rows.find(r => r.id === p.target_cluster_id);
  if (!source?.observed_uid || !target?.observed_uid) throw new CopyError(409, 'Check both clusters on the Clusters page first: their identity is not known yet.');
  return { source: { context: source.context_name, uid: source.observed_uid }, target: { context: target.context_name, uid: target.observed_uid } };
}

/** Which Velero logins the engine has for the project's clusters, with the command for a missing one. */
export async function veleroLogins(db: DB, config: Config, projectId: string) {
  try {
    const c = await clusters(db, projectId);
    const contexts = new Set((await listContexts(config)).map(x => x.name));
    return (['source', 'target'] as const).map(side => ({ side, context: veleroContext(c[side].context), present: contexts.has(veleroContext(c[side].context)), command: `scripts/velero-kubeconfig.sh ${c[side].context} ${side}` }));
  } catch { return []; }
}

async function planned(db: DB, core: Core, group: Group) {
  const claims = await groupClaims(db, core, group);
  if (!claims.length) throw new CopyError(409, 'This group has no volumes.');
  const decisions = new Map((await db.selectFrom('storage_decisions').select(['claim_id', 'decision']).where('project_id', '=', group.project_id).where('claim_id', 'in', claims.map(c => c.id)).execute())
    .map(d => [d.claim_id, JSON.parse(d.decision) as { strategy?: string; targetClass?: string }]));
  const other = claims.filter(c => decisions.get(c.id)?.strategy !== VELERO_STRATEGY);
  if (other.length) throw new CopyError(409, `Velero moves all of the group's volumes together, so each needs the decision "${VELERO_STRATEGY}". Not set for: ${other.slice(0, 5).map(c => `${c.namespace}/${c.name}`).join(', ')}${other.length > 5 ? ` and ${other.length - 5} more` : ''}.`);
  return claims.map(c => ({ ...c, targetClass: decisions.get(c.id)?.targetClass || null }));
}

/** Queues the move after the confirmations, the decisions and the logins have been checked. */
export async function requestGroupVelero(db: DB, core: Core, config: Config, jobs: JobRunner, group: Group, body: { confirmGroup?: string; writersStopped?: boolean }): Promise<string> {
  if (body.confirmGroup !== group.name) throw new CopyError(400, `Type the group name (${group.name}) to confirm the move.`);
  if (body.writersStopped !== true) throw new CopyError(400, 'Confirm that every application of the group is stopped on the source and will not be started there again.');
  if (await db.selectFrom('group_actions').select('id').where('group_id', '=', group.id).where('state', '=', 'Running').executeTakeFirst()) throw new CopyError(409, 'An action for this group is still running.');
  await planned(db, core, group);
  await clusters(db, group.project_id);
  const missing = (await veleroLogins(db, config, group.project_id)).filter(l => !l.present);
  if (missing.length) throw new CopyError(409, `The Velero login${missing.length > 1 ? 's are' : ' is'} not in the engine's kubeconfig. Create with: ${missing.map(l => l.command).join(' and ')}`);
  const id = await saveAction(db, group, 'velero', 'Running', [], 'Queued.');
  await jobs.enqueue('group-velero', { actionId: id, groupId: group.id }, group.project_id);
  return id;
}

interface Receipt { status?: string; reason?: string; warning?: string; backup?: string; restore?: string; uploadedBytes?: number | null; mibPerSecond?: number; seconds?: number; claims?: { namespace: string; name: string; uid?: string; targetUid?: string; targetClass?: string; outcome?: string }[] }

export function groupVeleroHandler(db: DB, core: Core, config: Config, options: { timeoutSeconds?: number } = {}): JobHandler {
  return {
    retryable: false,
    async run({ payload, stopping }) {
      const { actionId, groupId } = payload as { actionId: string; groupId: string };
      const group = await db.selectFrom('groups').select(['id', 'project_id', 'name']).where('id', '=', groupId).executeTakeFirst();
      if (!group) throw new JobFailure('The group no longer exists.');
      let claims: Awaited<ReturnType<typeof planned>> = [];
      const item = (c: { id: string; namespace: string; name: string }, outcome: ActionItem['outcome'], message: string | null): ActionItem => ({ claimId: c.id, namespace: c.namespace, claim: c.name, outcome, message });
      try {
        claims = await planned(db, core, group);
        const cl = await clusters(db, group.project_id);
        const earlier = await db.selectFrom('group_actions').select('id').where('group_id', '=', group.id).where('kind', '=', 'velero').execute();
        const name = `studio-${group.id.replace(/-/g, '').slice(0, 8)}-${earlier.length}`;
        const dir = path.join(config.dataDir, 'moves', actionId);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const requestFile = path.join(dir, 'request.json'), out = path.join(dir, 'receipt.json'), progressFile = path.join(dir, 'progress.txt');
        const timeoutSeconds = options.timeoutSeconds ?? 24 * 3600;
        fs.writeFileSync(requestFile, JSON.stringify({
          kind: 'VeleroMoveRequest', moveId: actionId, name, timeoutSeconds,
          source: { context: veleroContext(cl.source.context), clusterUid: cl.source.uid, veleroNamespace: config.veleroNamespace, ...(config.veleroSourceLocation ? { backupLocation: config.veleroSourceLocation } : {}) },
          target: { context: veleroContext(cl.target.context), clusterUid: cl.target.uid, veleroNamespace: config.veleroNamespace },
          claims: claims.map(c => ({ namespace: c.namespace, name: c.name, targetClass: c.targetClass })),
        }), { mode: 0o600 });
        // While the runner works, what it reports (backup and restore progress) is shown on the group.
        let shown = '', changedAt = Date.now(), told = 0, saving: Promise<unknown> = Promise.resolve();
        const follow = setInterval(() => {
          let text = '';
          try { text = fs.readFileSync(progressFile, 'utf8').slice(0, 300); } catch { return; }
          if (!text) return;
          const idle = Date.now() - changedAt, every = Math.floor(idle / (5 * 60 * 1000));
          if (text !== shown) { shown = text; changedAt = Date.now(); told = 0; saving = saving.then(() => saveAction(db, group, 'velero', 'Running', [], `${name}: ${text}`, actionId)).catch(() => undefined); }
          // The same report for a long time is said, every five minutes, so that a stuck move is not mistaken for a slow one.
          else if (idle >= STALL_MS && every !== told) { told = every; saving = saving.then(() => saveAction(db, group, 'velero', 'Running', [], `${name}: ${stalledNote(text, idle, cl.source.context, cl.target.context, config.veleroNamespace)}`, actionId)).catch(() => undefined); }
        }, 5000);
        try { await runPython(config, 'velero-runner.py', ['move', '--request', requestFile, '--out', out, '--progress', progressFile], (timeoutSeconds * 2 + 1800) * 1000, stopping); }
        finally { clearInterval(follow); await saving; }   // no late progress note may overwrite the result
        let receipt: Receipt | null = null;
        try { receipt = JSON.parse(fs.readFileSync(out, 'utf8')) as Receipt; } catch { /* no receipt: a failure */ }
        const passed = receipt?.status === 'Passed';
        const byName = new Map((receipt?.claims ?? []).map(c => [`${c.namespace}/${c.name}`, c]));
        const items = claims.map(c => {
          const r = byName.get(`${c.namespace}/${c.name}`);
          return r?.outcome === 'restored' ? item(c, 'restored', null) : item(c, receipt?.status === 'Refused' ? 'refused' : 'failed', r?.outcome === 'missing' ? 'Not restored on the target.' : r?.outcome === 'wrong-class' ? 'Restored with a different StorageClass than chosen.' : r?.outcome === 'not-ours' ? 'A claim of this name exists on the target but was not restored by this move.' : null);
        });
        if (passed) {
          // Each moved claim gets a finished copy record, so that source and target can be compared like any other copy.
          const now = new Date().toISOString();
          for (const c of claims) {
            const r = byName.get(`${c.namespace}/${c.name}`);
            await db.insertInto('copies').values({ id: crypto.randomUUID(), project_id: group.project_id, claim_id: c.id, namespace: c.namespace, claim: c.name, target_class: r?.targetClass ?? c.targetClass ?? '',
              options: JSON.stringify({ method: 'velero', nonRoot: false, relaxPodSecurity: true, strategy: 'loadbalancer' }), state: 'Copied', detail: null, source_claim_uid: r?.uid ?? null, target_claim_uid: r?.targetUid ?? null, seeded_at: null, created_at: now, updated_at: now }).execute();
          }
        }
        const note = [receipt ? `Backup and restore ${receipt.backup ?? name}.` : 'The move stopped without a result. Its backup or restore may still be running in Velero.', receipt?.reason, receipt?.warning,
          passed && receipt?.uploadedBytes && receipt.mibPerSecond ? `Measured: ${(receipt.uploadedBytes / 1024 ** 3).toFixed(1)} GiB moved at ${receipt.mibPerSecond} MiB/s over the whole move, backup and restore together.` : null].filter(Boolean).join(' ');
        await saveAction(db, group, 'velero', passed ? 'Done' : receipt?.status === 'Refused' ? 'Refused' : 'Failed', items, note, actionId);
        if (!passed) throw new JobFailure(receipt?.reason ?? 'The move failed.');
        return { restored: items.length };
      } catch (e) {
        if (e instanceof JobFailure) {
          const open = await db.selectFrom('group_actions').select('state').where('id', '=', actionId).executeTakeFirst();
          if (open?.state === 'Running') await saveAction(db, group, 'velero', 'Refused', claims.map(c => item(c, 'refused', null)), e.message, actionId);
          throw e;
        }
        const open = await db.selectFrom('group_actions').select('state').where('id', '=', actionId).executeTakeFirst();
        if (open?.state === 'Running') await saveAction(db, group, 'velero', e instanceof CopyError ? 'Refused' : 'Failed', claims.map(c => item(c, 'refused', null)), e instanceof CopyError ? e.message : 'The move could not be run.', actionId);
        throw e instanceof CopyError ? new JobFailure(e.message) : e;
      }
    },
  };
}
