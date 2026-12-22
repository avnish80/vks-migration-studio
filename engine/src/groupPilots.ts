import type { Config } from './config.js';
import type { Core } from './core.js';
import type { DB } from './db/index.js';
import { getBlob } from './blobs.js';
import { saveAction, type ActionItem } from './groupCopies.js';
import type { JobRunner } from './jobs.js';
import { ACTIONS, CLOSED, PilotError, createPlan, requestStep, startRun, type PlanOptions, type RunState, type Step } from './pilot.js';

/*
 * Pilot actions for a whole application group. Each workload keeps its own plan, run and evidence;
 * these only take the same step for every member that is ready for it and report the rest. A pilot
 * is one isolated replica without external exposure, so members are independent: one that cannot
 * take the step does not hold back the others.
 */

type Group = { id: string; project_id: string; name: string };
export type PilotStep = 'plan' | 'validate' | 'deploy' | 'inspect' | 'cleanup';
export interface PilotBody { acknowledgePrerequisites?: boolean; confirmGroup?: string; acknowledgeExternalState?: boolean }

interface Member { workloadId: string; resource: string; namespace: string; label: string; plan: { id: string; blockers: number; blob_hash: string; settings: string | null } | null; run: { id: string; state: RunState; run_label: string } | null }

/** The group's workloads that are in the latest inventory, each with its latest plan and unresolved run. */
export async function pilotMembers(db: DB, group: Group): Promise<Member[]> {
  const ids = (await db.selectFrom('group_members').select('resource_id').where('group_id', '=', group.id).orderBy('resource_id').execute()).map(m => m.resource_id);
  if (!ids.length) return [];
  const workloads = await db.selectFrom('workloads').select(['id', 'resource_id', 'state']).where('project_id', '=', group.project_id).where('resource_id', 'in', ids).execute();
  const present = workloads.filter(w => w.state !== 'NotInLatestSnapshot');
  if (!present.length) return [];
  const wids = present.map(w => w.id);
  const plans = await db.selectFrom('plans').select(['id', 'workload_id', 'blockers', 'blob_hash', 'settings', 'created_at']).where('workload_id', 'in', wids).orderBy('created_at', 'desc').execute();
  const runs = await db.selectFrom('runs').select(['id', 'workload_id', 'state', 'run_label']).where('workload_id', 'in', wids).where('state', 'not in', CLOSED).execute();
  return present.sort((a, b) => a.resource_id.localeCompare(b.resource_id)).map(w => {
    const [namespace = '', ...rest] = w.resource_id.split('/');
    const plan = plans.find(p => p.workload_id === w.id) ?? null, run = runs.find(r => r.workload_id === w.id) ?? null;
    return { workloadId: w.id, resource: w.resource_id, namespace, label: rest.join('/'), plan, run: run ? { id: run.id, state: run.state as RunState, run_label: run.run_label } : null };
  });
}

export async function groupPilotStep(db: DB, core: Core, config: Config, jobs: JobRunner, group: Group, step: PilotStep, body: PilotBody): Promise<{ id: string; items: ActionItem[] }> {
  if ((step === 'deploy' || step === 'cleanup') && body.confirmGroup !== group.name) throw new PilotError(400, `Type the group name (${group.name}) to confirm.`);
  if (step === 'validate' && body.acknowledgePrerequisites !== true) throw new PilotError(400, 'Confirm that the prerequisites listed in each plan are in place on the target.');
  if (step === 'cleanup' && body.acknowledgeExternalState !== true) throw new PilotError(400, 'Confirm that external effects (data written, messages sent) have been reviewed with the owners.');
  const items: ActionItem[] = [];
  for (const m of await pilotMembers(db, group)) {
    const base = { claimId: m.resource, namespace: m.namespace, claim: m.label };
    const push = (outcome: ActionItem['outcome'], message: string | null = null) => { items.push({ ...base, outcome, message }); };
    try {
      if (step === 'plan') {
        if (m.run) { push('skipped', `Has an unresolved pilot run (${m.run.state}).`); continue; }
        // The workload's own choices (images, service account, smoke test) carry over from its last plan.
        const last = (m.plan?.settings ? JSON.parse(m.plan.settings) : {}) as PlanOptions;
        const plan = await createPlan(db, core, config, group.project_id, m.workloadId, { serviceAccount: last.serviceAccount || undefined, images: last.images, settings: last.settings });
        const blockers = plan.blockers.length;
        if (blockers) push('blocked', `${blockers} blocker${blockers > 1 ? 's' : ''}. Open the workload to resolve ${blockers > 1 ? 'them' : 'it'}.`); else push('planned');
        continue;
      }
      if (step === 'validate') {
        if (!m.plan) { push('skipped', 'No plan.'); continue; }
        if (m.plan.blockers) { push('skipped', 'The plan has blockers.'); continue; }
        if (m.run && !ACTIONS[m.run.state].includes('validate')) { push('skipped', `Its run is ${m.run.state}.`); continue; }
        let runId = m.run?.id;
        if (runId) await requestStep(db, runId, 'validate', {});
        else runId = await startRun(db, m.plan.id, true);
        await jobs.enqueue('pilot', { runId, step: 'validate' }, group.project_id);
        push('started');
        continue;
      }
      if (!m.run) { push('skipped', 'No pilot run.'); continue; }
      if (!ACTIONS[m.run.state].includes(step)) { push('skipped', m.run.state === 'CleanupPending' ? 'Its clean-up was already requested and is still finishing. Inspect the pilots to confirm it is gone.' : `Its run is ${m.run.state}.`); continue; }
      const confirmWorkload = step === 'deploy' && m.plan ? (await getBlob<{ workload: string }>(db, m.plan.blob_hash)).workload : undefined;
      const confirmRun = step === 'cleanup' ? m.run.run_label : undefined;
      await requestStep(db, m.run.id, step, { confirmWorkload, confirmRun, acknowledgeExternalState: step === 'cleanup' ? true : undefined });
      await jobs.enqueue('pilot', { runId: m.run.id, step: step as Step, confirmWorkload, confirmRun }, group.project_id);
      push('started');
    } catch (e) {
      if (!(e instanceof PilotError)) throw e;
      push('refused', e.message);
    }
  }
  return { id: await saveAction(db, group, `pilot-${step}`, 'Done', items, items.length ? null : 'This group has no workloads in the latest inventory.'), items };
}
