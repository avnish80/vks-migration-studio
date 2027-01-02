import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.js';
import type { Core } from '../core.js';
import type { DB } from '../db/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { changeSync, DEFAULT_INTERVAL, loginCommand, setPlacement, slowPass, startSync, syncView } from '../sync.js';
import { claimUids, copiesCountFrom, movedClaims, targetInUse } from '../moved.js';
import { isGone, latestSourceSnapshot } from '../inventory.js';
import { getBlob } from '../blobs.js';
import { record } from '../audit.js';
import { CopyError, dataContext } from '../copy.js';
import { groupClaims, lastActions, recentActions, prepareGroupCopies, requestGroupFinal, seedGroupCopies } from '../groupCopies.js';
import type { JobRunner } from '../jobs.js';
import { requestGroupVelero, veleroLogins } from '../groupVelero.js';
import { openRehearsal, rehearsalView, requestRehearsalStep, startRehearsal } from '../rehearsal.js';
import { clusters, confirmCutover, startOver, cutoverView, requestCutoverStep, startCutover, type CutoverStep } from '../groupCutover.js';
import { PilotError } from '../pilot.js';
import { groupPilotStep, pilotMembers, type PilotStep } from '../groupPilots.js';
import { listContexts } from '../kube.js';
import { effectivePlatform } from '../platform.js';

/*
 * Application groups: workloads that are planned and migrated together. A group is kept to one
 * namespace or may span several; a workload belongs to at most one group. Planning only: nothing
 * here touches a cluster.
 */

interface GroupsCore {
  suggest: (raw: unknown, allowed?: string[]) => { name: string; scope: string; namespace: string | null; namespaces: string[]; members: string[]; reason: string }[];
  check: (group: { name: string; scope: string; namespace?: string | null }, members: string[]) => string[];
  namespaceOf: (id: string) => string;
}
interface MoverRow { id: string; kind: string; namespace: string; name: string; gib: number | null; method: string; consumers: string[] }
interface Body { name: string; scope: 'namespace' | 'multi'; namespace?: string | null; members?: string[] }

const bodySchema = { type: 'object', additionalProperties: false, required: ['name', 'scope'], properties: {
  name: { type: 'string', minLength: 1, maxLength: 80 }, scope: { type: 'string', enum: ['namespace', 'multi'] },
  namespace: { anyOf: [{ type: 'string', minLength: 1, maxLength: 63 }, { type: 'null' }] },
  members: { type: 'array', maxItems: 5000, items: { type: 'string', minLength: 1, maxLength: 600 } },
} } as const;

/** Why a group cannot be deleted or archived right now, or null. */
async function inProgress(db: DB, groupId: string): Promise<string | null> {
  const open = await db.selectFrom('cutovers').select('id').where('group_id', '=', groupId).where('state', '=', 'Open').executeTakeFirst();
  if (open) return 'A cutover of this group is open.';
  if (await openRehearsal(db, groupId)) return 'A rehearsal of this group is still on the target.';
  const running = await db.selectFrom('group_actions').select('id').where('group_id', '=', groupId).where('state', '=', 'Running').executeTakeFirst();
  return running ? 'An action of this group is still running.' : null;
}

type Activity = { id: string; kind: string; state: string; at: string; note: string | null; times?: number };
/** The group's recent actions with the steps the operator took themselves in the latest cutover: saying it is deployed, and completing it. */
function withOwnSteps(actions: Activity[], cutover: Awaited<ReturnType<typeof cutoverView>>): Activity[] {
  if (!cutover) return actions;
  const own: Activity[] = [];
  const up = cutover.steps.find(s => s.key === 'bringup');
  if (cutover.source !== 'velero' && up?.status === 'done' && up.at) own.push({ id: `${cutover.id}-deployed`, kind: 'cutover-deployed', state: 'Done', at: up.at, note: up.detail });
  if ((cutover.state === 'Completed' || cutover.state === 'StartedOver') && cutover.closedAt) own.push({ id: `${cutover.id}-complete`, kind: 'cutover-complete', state: 'Done', at: cutover.closedAt, note: 'You switched traffic to the target.' });
  return own.length ? [...actions, ...own].sort((a, b) => b.at.localeCompare(a.at)) : actions;
}

class GroupError extends Error { constructor(public status: number, message: string) { super(message); } }
const fail = (reply: FastifyReply, e: unknown) => {
  if (e instanceof PilotError) return reply.code(e.status).send({ error: e.status === 404 ? 'NotFound' : e.status === 409 ? 'Conflict' : 'BadRequest', message: e.message });
  if (e instanceof CopyError) return reply.code(e.status).send({ error: e.status === 404 ? 'NotFound' : e.status === 409 ? 'Conflict' : 'BadRequest', message: e.message, ...(e.command ? { command: e.command } : {}) });
  if (e instanceof GroupError) return reply.code(e.status).send({ error: e.status === 404 ? 'NotFound' : e.status === 409 ? 'Conflict' : 'BadRequest', message: e.message });
  throw e;
};

export function groupRoutes(app: FastifyInstance, db: DB, core: Core, config: Config, copyJobs: JobRunner, jobs: JobRunner, groupJobs: JobRunner): void {
  const groups = core.modules.groups as GroupsCore;
  const mover = core.modules.datamover as { recommend: (raw: unknown, target: unknown, options: unknown) => { rows: MoverRow[] }; METHODS: Record<string, { strategy: string }> };
  // A saved decision names its method by strategy; the views use the method's key where there is one.
  const methodOfStrategy = new Map(Object.entries(mover.METHODS).map(([key, m]) => [m.strategy, key]));

  const sourceInventory = async (projectId: string) => {
    const s = await db.selectFrom('snapshots').select('blob_hash').where('project_id', '=', projectId).where('side', '=', 'source').orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
    return s ? getBlob(db, s.blob_hash) : null;
  };

  /** Checks a definition and that its members are known application workloads not in another group. */
  async function validate(projectId: string, body: Body, groupId?: string): Promise<{ name: string; namespace: string | null; members: string[] }> {
    const name = body.name.trim(), members = [...new Set(body.members ?? [])];
    const namespace = body.scope === 'namespace' ? body.namespace ?? null : null;
    const problems = groups.check({ name, scope: body.scope, namespace }, members);
    if (problems.length) throw new GroupError(400, problems.join(' '));
    const sameName = await db.selectFrom('groups').select('id').where('project_id', '=', projectId).where('name', '=', name).executeTakeFirst();
    if (sameName && sameName.id !== groupId) throw new GroupError(409, `This project already has a group named "${name}".`);
    if (members.length) {
      const known = new Set((await db.selectFrom('workloads').select('resource_id').where('project_id', '=', projectId).execute()).map(w => w.resource_id));
      const unknown = members.filter(m => !known.has(m));
      if (unknown.length) throw new GroupError(400, `Not workloads of this project: ${unknown.slice(0, 5).join(', ')}.`);
      const elsewhere = await db.selectFrom('group_members').innerJoin('groups', 'groups.id', 'group_members.group_id').select(['group_members.resource_id', 'groups.name', 'groups.id'])
        .where('group_members.project_id', '=', projectId).where('group_members.resource_id', 'in', members).execute();
      const taken = elsewhere.filter(e => e.id !== groupId);
      if (taken.length) throw new GroupError(409, `Already in another group: ${taken.slice(0, 5).map(t => `${t.resource_id} (${t.name})`).join(', ')}. A workload belongs to one group.`);
    }
    return { name, namespace, members };
  }

  app.get<{ Params: { id: string } }>('/api/projects/:id/groups', async (request, reply) => {
    const p = await db.selectFrom('projects').select(['id', 'source_cluster_id', 'target_cluster_id']).where('id', '=', request.params.id).executeTakeFirst();
    if (!p) return reply.code(404).send({ error: 'NotFound', message: 'No project with that id.' });
    const rows = await db.selectFrom('groups').selectAll().where('project_id', '=', p.id).orderBy('name').execute();
    const memberRows = await db.selectFrom('group_members').select(['group_id', 'resource_id']).where('project_id', '=', p.id).orderBy('resource_id').execute();
    const workloads = await db.selectFrom('workloads').selectAll().where('project_id', '=', p.id).execute();
    const byResource = new Map(workloads.map(w => [w.resource_id, w]));
    const inventory = await sourceInventory(p.id);
    const volumes = inventory ? mover.recommend(inventory, null, {}).rows.filter(r => r.kind === 'PersistentVolumeClaim') : [];
    const decisionRows = await db.selectFrom('storage_decisions').select(['claim_id', 'decision']).where('project_id', '=', p.id).execute();
    const decided = new Set(decisionRows.map(d => d.claim_id));
    // What the group views show for a volume is the method that was decided; the engine's suggestion only stands in until then.
    const decidedMethod = new Map<string, string>();
    for (const d of decisionRows) {
      let strategy: unknown;
      try { strategy = (JSON.parse(d.decision) as { strategy?: unknown }).strategy; } catch { strategy = undefined; }
      if (typeof strategy === 'string' && strategy) decidedMethod.set(d.claim_id, methodOfStrategy.get(strategy) ?? strategy);
    }
    const methodOf = (v: MoverRow) => decidedMethod.get(v.id) ?? v.method;
    const copies = await db.selectFrom('copies').select(['claim_id', 'state']).where('project_id', '=', p.id).where('state', '!=', 'Discarded').orderBy('created_at').execute();
    const copyState = new Map(copies.map(c => [c.claim_id, c.state]));
    // "Copied" is only said of the claim that was copied, and not of one the application has written to since.
    const uids = claimUids(inventory), movedOf = new Map<string, Set<string>>();
    for (const g of rows) movedOf.set(g.id, await movedClaims(db, p.id, volumes.map(v => ({ id: v.id, uid: uids.get(v.id) ?? null })), await copiesCountFrom(db, g.id)));
    const copyOf = (groupId: string, claimId: string) => { const s = copyState.get(claimId) ?? null; return s === 'Copied' && !movedOf.get(groupId)?.has(claimId) ? null : s; };
    const latest = await latestSourceSnapshot(db, p.id);
    // Data logins are per namespace; which exist is read once.
    let contexts: Set<string> | null = null, clusters: { source?: string; target?: string } = {};
    try {
      const ids = [p.source_cluster_id, p.target_cluster_id].filter((x): x is string => !!x);
      const cl = ids.length ? await db.selectFrom('clusters').select(['id', 'context_name']).where('id', 'in', ids).execute() : [];
      clusters = { source: cl.find(c => c.id === p.source_cluster_id)?.context_name, target: cl.find(c => c.id === p.target_cluster_id)?.context_name };
      contexts = new Set((await listContexts(config)).map(c => c.name));
    } catch { /* kubeconfig unreadable: logins are shown as unknown */ }

    // A copy that runs now: since when, and how far its log says it is.
    const { parse, nodes: nodesOf } = core.modules.progress as { parse: (text: string) => Record<string, number> | null; nodes: (text: string) => { source?: string; target?: string } };
    const runningCopies = new Map<string, { phase: string; startedAt: string; progress: Record<string, number> | null; nodes: { source?: string; target?: string } }>();
    for (const a of await db.selectFrom('copy_attempts').innerJoin('copies', 'copies.id', 'copy_attempts.copy_id').select(['copies.claim_id as claim_id', 'copy_attempts.copy_id as copy_id', 'copy_attempts.n as n', 'copy_attempts.phase as phase', 'copy_attempts.started_at as started_at'])
      .where('copies.project_id', '=', p.id).where('copy_attempts.status', '=', 'Running').execute()) {
      let progress: Record<string, number> | null = null, nodes: { source?: string; target?: string } = {};
      try {
        const file = path.join(config.dataDir, 'copies', a.copy_id, String(a.n), 'copy.log'), size = fs.statSync(file).size, fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(Math.min(size, 16384)); fs.readSync(fd, buf, 0, buf.length, size - buf.length); progress = parse(buf.toString('utf8'));
          // Where the copy's Pods run is said once, at the beginning.
          const head = Buffer.alloc(Math.min(size, 65536)); fs.readSync(fd, head, 0, head.length, 0); nodes = nodesOf(head.toString('utf8'));
        } finally { fs.closeSync(fd); }
      } catch { progress = null; }   // no log yet
      runningCopies.set(a.claim_id, { phase: a.phase, startedAt: a.started_at, progress, nodes });
    }
    const actions = await lastActions(db, p.id);
    const history = await recentActions(db, p.id);
    // A pilot that passed still counts after it was cleaned up and its run closed.
    const passed = new Set((await db.selectFrom('evidence').innerJoin('runs', 'runs.id', 'evidence.run_id').innerJoin('workloads', 'workloads.id', 'runs.workload_id')
      .select('workloads.resource_id as resource').where('workloads.project_id', '=', p.id).where('evidence.kind', '=', 'deploy:Passed').execute()).map(r => r.resource));
    const velero = await veleroLogins(db, config, p.id);
    const pilots = new Map<string, Awaited<ReturnType<typeof pilotMembers>>>();
    for (const g of rows) pilots.set(g.id, await pilotMembers(db, g));
    const cutovers = new Map<string, Awaited<ReturnType<typeof cutoverView>>>();
    for (const g of rows) cutovers.set(g.id, await cutoverView(db, core, g));
    const rehearsals = new Map<string, Awaited<ReturnType<typeof rehearsalView>>>();
    for (const g of rows) rehearsals.set(g.id, await rehearsalView(db, g, config.veleroNamespace));
    const syncs = new Map<string, Awaited<ReturnType<typeof syncView>>>();
    for (const g of rows) syncs.set(g.id, await syncView(db, g.id));
    // A pass that runs at less than half the speed of the last one that worked is said to be slow, once it has run long enough to tell.
    const runningOf = (groupId: string, claimId: string) => {
      const r = runningCopies.get(claimId);
      if (!r) return null;
      return { ...r, slow: slowPass(r.startedAt, r.progress?.bytes, syncs.get(groupId)?.volumes.find(v => v.claimId === claimId)?.passes ?? []) };
    };
    const grouped = new Set(memberRows.map(m => m.resource_id));
    const applications = workloads.filter(w => !isGone(w, latest) && effectivePlatform(w.platform, w.platform_override) === null);
    return {
      veleroLogins: velero,
      ungrouped: applications.filter(w => !grouped.has(w.resource_id)).length,
      applications: applications.length,
      items: rows.map(g => {
        const piloting = new Map((pilots.get(g.id) ?? []).map(x => [x.resource, x]));
        const members = memberRows.filter(m => m.group_id === g.id).map(m => {
          const w = byResource.get(m.resource_id), pm = piloting.get(m.resource_id);
          const [namespace = '', kind = '', ...rest] = m.resource_id.split('/');
          return { resource: m.resource_id, namespace, kind, name: rest.join('/'), present: !!w && !isGone(w, latest), workloadId: w?.id ?? null, state: w?.state ?? null, blockers: w?.blockers ?? 0, reviews: w?.reviews ?? 0,
            plan: pm?.plan ? { id: pm.plan.id, blockers: pm.plan.blockers } : null, run: pm?.run ? { id: pm.run.id, state: pm.run.state } : null };
        });
        const ids = new Set(members.map(m => m.resource));
        const mine = volumes.filter(v => v.consumers.some(c => ids.has(c) || ids.has(`${v.namespace}/${c}`)));
        const namespaces = [...new Set(members.map(m => m.namespace))].sort();
        // Data logins are only needed where a volume is, or is suggested to be, a direct copy.
        const copyNamespaces = [...new Set(mine.filter(v => methodOf(v) === 'rsync-copy').map(v => v.namespace))].sort();
        const count = (pick: (v: MoverRow) => string) => mine.reduce<Record<string, number>>((acc, v) => { const k = pick(v); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});
        return {
          id: g.id, name: g.name, scope: g.scope, namespace: g.namespace, namespaces, createdAt: g.created_at, updatedAt: g.updated_at, archivedAt: g.archived_at, lastAction: actions.get(g.id) ?? null, history: withOwnSteps(history.get(g.id) ?? [], cutovers.get(g.id) ?? null),
          members,
          summary: {
            workloads: members.length, missing: members.filter(m => !m.present).length,
            blocked: members.filter(m => m.blockers > 0).length, review: members.filter(m => m.blockers === 0 && m.reviews > 0).length,
            states: members.reduce<Record<string, number>>((acc, m) => { const k = m.state ?? 'Not in the inventory'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
          },
          pilotsPassed: members.filter(m => m.present && passed.has(m.resource)).length,
          pilots: members.filter(m => m.present).reduce<Record<string, number>>((acc, m) => { const k = m.run?.state ?? (m.plan ? (m.plan.blockers ? 'Plan blocked' : 'Planned') : 'No plan'); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
          volumes: {
            count: mine.length, gib: Math.round(mine.reduce((n, v) => n + (v.gib ?? 0), 0) * 10) / 10, decided: mine.filter(v => decided.has(v.id)).length,
            byMethod: count(methodOf), copies: count(v => copyOf(g.id, v.id) ?? 'No copy'),
            items: mine.map(v => ({ id: v.id, namespace: v.namespace, name: v.name, gib: v.gib, method: methodOf(v), suggested: !decidedMethod.has(v.id), decided: decided.has(v.id), copy: copyOf(g.id, v.id), running: runningOf(g.id, v.id) })),
          },
          cutover: cutovers.get(g.id) ?? null, rehearsal: rehearsals.get(g.id) ?? null, sync: syncs.get(g.id) ?? null,
          loginCommand: clusters.source && clusters.target && copyNamespaces.length ? loginCommand(clusters.source, clusters.target, copyNamespaces, true) : null,
          // The logins never expire: once the group is done, this takes them away again.
          loginRemoveCommand: clusters.source && clusters.target && copyNamespaces.length && contexts && copyNamespaces.some(ns => contexts!.has(dataContext(clusters.source!, ns)) || contexts!.has(dataContext(clusters.target!, ns))) ? `scripts/group-logins.sh ${clusters.source} ${clusters.target} ${copyNamespaces.join(',')} --remove` : null,
          logins: copyNamespaces.flatMap(ns => (['source', 'target'] as const).map(side => {
            const cluster = clusters[side];
            const context = cluster ? dataContext(cluster, ns) : null;
            return { namespace: ns, side, context, present: context && contexts ? contexts.has(context) : null, command: cluster ? `scripts/data-kubeconfig.sh ${cluster} ${ns} ${side}` : null };
          })),
        };
      }),
    };
  });

  /** Proposed groups for application workloads that are not in a group yet. */
  app.get<{ Params: { id: string } }>('/api/projects/:id/groups/suggestions', async (request, reply) => {
    const p = await db.selectFrom('projects').select('id').where('id', '=', request.params.id).executeTakeFirst();
    if (!p) return reply.code(404).send({ error: 'NotFound', message: 'No project with that id.' });
    const inventory = await sourceInventory(p.id);
    if (!inventory) return { items: [] };
    const workloads = await db.selectFrom('workloads').select(['resource_id', 'platform', 'platform_override']).where('project_id', '=', p.id).execute();
    const grouped = new Set((await db.selectFrom('group_members').select('resource_id').where('project_id', '=', p.id).execute()).map(m => m.resource_id));
    const allowed = workloads.filter(w => effectivePlatform(w.platform, w.platform_override) === null && !grouped.has(w.resource_id)).map(w => w.resource_id);
    const names = new Set((await db.selectFrom('groups').select('name').where('project_id', '=', p.id).execute()).map(g => g.name));
    return { items: groups.suggest(inventory, allowed).map(s => { let name = s.name; for (let n = 2; names.has(name); n++) name = `${s.name}-${n}`; names.add(name); return { ...s, name }; }) };
  });

  app.post<{ Params: { id: string }; Body: Body }>('/api/projects/:id/groups', { schema: { body: bodySchema } }, async (request, reply) => {
    const p = await db.selectFrom('projects').select('id').where('id', '=', request.params.id).executeTakeFirst();
    if (!p) return reply.code(404).send({ error: 'NotFound', message: 'No project with that id.' });
    try {
      const v = await validate(p.id, request.body);
      const id = crypto.randomUUID(), now = new Date().toISOString();
      await db.transaction().execute(async trx => {
        await trx.insertInto('groups').values({ id, project_id: p.id, name: v.name, scope: request.body.scope, namespace: v.namespace, created_at: now, updated_at: now }).execute();
        if (v.members.length) await trx.insertInto('group_members').values(v.members.map(m => ({ group_id: id, project_id: p.id, resource_id: m }))).execute();
      });
      await record(db, 'group.created', `project/${p.id}`, { group: id, name: v.name, scope: request.body.scope, namespace: v.namespace, members: v.members.length });
      return reply.code(201).send({ id });
    } catch (e) {
      if (e instanceof Error && /UNIQUE/i.test(e.message)) return reply.code(409).send({ error: 'Conflict', message: 'A workload was just added to another group, or the name was just taken. Reload and try again.' });
      return fail(reply, e);
    }
  });

  /** Replace a group's definition and members. */
  app.put<{ Params: { gid: string }; Body: Body }>('/api/groups/:gid', { schema: { body: { ...bodySchema, required: ['name', 'scope', 'members'] } } }, async (request, reply) => {
    const g = await db.selectFrom('groups').selectAll().where('id', '=', request.params.gid).executeTakeFirst();
    if (!g) return reply.code(404).send({ error: 'NotFound', message: 'No group with that id.' });
    try {
      const v = await validate(g.project_id, request.body, g.id);
      await db.transaction().execute(async trx => {
        await trx.updateTable('groups').set({ name: v.name, scope: request.body.scope, namespace: v.namespace, updated_at: new Date().toISOString() }).where('id', '=', g.id).execute();
        await trx.deleteFrom('group_members').where('group_id', '=', g.id).execute();
        if (v.members.length) await trx.insertInto('group_members').values(v.members.map(m => ({ group_id: g.id, project_id: g.project_id, resource_id: m }))).execute();
      });
      await record(db, 'group.updated', `project/${g.project_id}`, { group: g.id, name: v.name, scope: request.body.scope, namespace: v.namespace, members: v.members.length });
      return { id: g.id };
    } catch (e) {
      if (e instanceof Error && /UNIQUE/i.test(e.message)) return reply.code(409).send({ error: 'Conflict', message: 'A workload was just added to another group, or the name was just taken. Reload and try again.' });
      return fail(reply, e);
    }
  });

  const group = (gid: string) => db.selectFrom('groups').select(['id', 'project_id', 'name']).where('id', '=', gid).executeTakeFirst();
  const noGroup = (reply: FastifyReply) => reply.code(404).send({ error: 'NotFound', message: 'No group with that id.' });

  /** The same pilot step for every workload of the group that is ready for it. */
  for (const step of ['plan', 'validate', 'deploy', 'inspect', 'cleanup'] as const) {
    app.post<{ Params: { gid: string }; Body: { acknowledgePrerequisites?: boolean; confirmGroup?: string; acknowledgeExternalState?: boolean } }>(`/api/groups/:gid/pilots/${step}`, {
      schema: { body: { type: 'object', additionalProperties: false, properties: { acknowledgePrerequisites: { type: 'boolean' }, confirmGroup: { type: 'string', maxLength: 80 }, acknowledgeExternalState: { type: 'boolean' } } } },
    }, async (request, reply) => {
      const g = await group(request.params.gid); if (!g) return noGroup(reply);
      try { return reply.code(202).send(await groupPilotStep(db, core, config, jobs, g, step as PilotStep, request.body ?? {})); }
      catch (e) { return fail(reply, e); }
    });
  }

  /** Prepare a copy for every claim of the group that has a direct-copy decision and none yet. */
  app.post<{ Params: { gid: string }; Body: { nonRoot?: boolean; relaxPodSecurity?: boolean; strategy?: 'loadbalancer' | 'nodeport' } }>('/api/groups/:gid/copies/prepare', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { nonRoot: { type: 'boolean' }, relaxPodSecurity: { type: 'boolean' }, strategy: { type: 'string', enum: ['loadbalancer', 'nodeport'] } } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    const b = request.body ?? {};
    if (b.nonRoot && b.relaxPodSecurity) return reply.code(400).send({ error: 'BadRequest', message: 'Choose either to run without root or to relax Pod Security, not both.' });
    const used = await targetInUse(db, g.id); if (used) return reply.code(409).send({ error: 'Conflict', message: used });
    return prepareGroupCopies(db, core, g, { nonRoot: b.nonRoot ?? false, relaxPodSecurity: b.relaxPodSecurity ?? false, strategy: b.strategy ?? 'loadbalancer' });
  });

  /** Keep the group's direct-copy volumes in sync until the switch: prepares what is missing, then repeats the copy on a schedule. */
  const interval = { type: 'integer', minimum: 5, maximum: 1440 } as const;
  const nodeNames = { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 253, pattern: '^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$' } } as const;
  app.post<{ Params: { gid: string }; Body: { intervalMinutes?: number; nonRoot?: boolean; relaxPodSecurity?: boolean; strategy?: 'loadbalancer' | 'nodeport'; avoidTargetNodes?: string[] } }>('/api/groups/:gid/sync', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { intervalMinutes: interval, nonRoot: { type: 'boolean' }, relaxPodSecurity: { type: 'boolean' }, strategy: { type: 'string', enum: ['loadbalancer', 'nodeport'] }, avoidTargetNodes: nodeNames } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    const b = request.body ?? {};
    if (b.nonRoot && b.relaxPodSecurity) return reply.code(400).send({ error: 'BadRequest', message: 'Choose either to run without root or to relax Pod Security, not both.' });
    try { await startSync(db, core, config, g, b.intervalMinutes ?? DEFAULT_INTERVAL, { nonRoot: b.nonRoot ?? false, relaxPodSecurity: b.relaxPodSecurity ?? false, strategy: b.strategy ?? 'loadbalancer', ...(b.avoidTargetNodes?.length ? { avoidTargetNodes: [...new Set<string>(b.avoidTargetNodes)].sort() } : {}) }); return reply.code(201).send(await syncView(db, g.id)); }
    catch (e) { return fail(reply, e); }
  });
  /** Which target nodes the receiving copy Pod keeps off, from the next pass on. */
  app.post<{ Params: { gid: string }; Body: { avoidTargetNodes: string[] } }>('/api/groups/:gid/sync/placement', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['avoidTargetNodes'], properties: { avoidTargetNodes: nodeNames } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    try { return { avoidTargetNodes: await setPlacement(db, g, request.body.avoidTargetNodes) }; }
    catch (e) { return fail(reply, e); }
  });
  for (const what of ['pause', 'resume', 'stop'] as const) {
    app.post<{ Params: { gid: string }; Body: { intervalMinutes?: number } }>(`/api/groups/:gid/sync/${what}`, {
      schema: { body: { type: 'object', additionalProperties: false, properties: what === 'resume' ? { intervalMinutes: interval } : {} } },
    }, async (request, reply) => {
      const g = await group(request.params.gid); if (!g) return noGroup(reply);
      try { await changeSync(db, g, what, request.body?.intervalMinutes); return { sync: await syncView(db, g.id) }; }
      catch (e) { return fail(reply, e); }
    });
  }

  /** First copy, applications running, for every prepared copy of the group. */
  app.post<{ Params: { gid: string } }>('/api/groups/:gid/copies/seed', async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    const used = await targetInUse(db, g.id); if (used) return reply.code(409).send({ error: 'Conflict', message: used });
    return reply.code(202).send(await seedGroupCopies(db, core, config, copyJobs, g));
  });

  /** Final copy for the group: checked for every claim first, started only if all pass. */
  app.post<{ Params: { gid: string }; Body: { confirmGroup?: string; writersStopped?: boolean } }>('/api/groups/:gid/copies/final', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { confirmGroup: { type: 'string', maxLength: 80 }, writersStopped: { type: 'boolean' } } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    const used = await targetInUse(db, g.id); if (used) return reply.code(409).send({ error: 'Conflict', message: used });
    try { return reply.code(202).send({ id: await requestGroupFinal(db, groupJobs, g, request.body ?? {}) }); }
    catch (e) { return fail(reply, e); }
  });

  /** Move all the group's volumes with Velero: one backup on the source, one restore on the target. */
  app.post<{ Params: { gid: string }; Body: { confirmGroup?: string; writersStopped?: boolean } }>('/api/groups/:gid/velero', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { confirmGroup: { type: 'string', maxLength: 80 }, writersStopped: { type: 'boolean' } } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    const used = await targetInUse(db, g.id); if (used) return reply.code(409).send({ error: 'Conflict', message: used });
    try { return reply.code(202).send({ id: await requestGroupVelero(db, core, config, copyJobs, g, request.body ?? {}) }); }
    catch (e) { return fail(reply, e); }
  });

  /** Begin the group's cutover, choosing how the target is brought up. */
  app.post<{ Params: { gid: string }; Body: { source: 'velero' | 'gitops' | 'manual' } }>('/api/groups/:gid/cutover', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['source'], properties: { source: { type: 'string', enum: ['velero', 'gitops', 'manual'] } } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    if (await openRehearsal(db, g.id)) return reply.code(409).send({ error: 'Conflict', message: 'A rehearsal of this group is still on the target. End it before the cutover begins.' });
    try { return reply.code(201).send({ id: await startCutover(db, core, g, request.body.source) }); }
    catch (e) { return fail(reply, e); }
  });

  /**
   * Is the target ready for this group? What the group's workloads need, from the latest source
   * inventory, compared with the latest target inventory. Read-only: no cluster is asked anything.
   */
  app.get<{ Params: { gid: string } }>('/api/groups/:gid/readiness', async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    const snap = (side: 'source' | 'target') => db.selectFrom('snapshots').select(['blob_hash', 'stored_at']).where('project_id', '=', g.project_id).where('side', '=', side).orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
    const [s, t] = [await snap('source'), await snap('target')];
    const none = { target: !!t, namespaces: [], workloads: 0, checks: [], summary: { pass: 0, missing: 0, review: 0, note: 0 }, ready: false };
    if (!s) return { ...none, source: false, sourceAsOf: null, targetAsOf: t?.stored_at ?? null };
    const members = (await db.selectFrom('group_members').select('resource_id').where('group_id', '=', g.id).execute()).map(m => m.resource_id);
    const claims = await groupClaims(db, core, g), chosen = new Map<string, string>(), byVelero = new Set<string>();
    if (claims.length) for (const d of await db.selectFrom('storage_decisions').select(['claim_id', 'decision']).where('project_id', '=', g.project_id).where('claim_id', 'in', claims.map(c => c.id)).execute()) {
      try { const dec = JSON.parse(d.decision) as { targetClass?: unknown; strategy?: unknown }, c = dec.targetClass; if (typeof c === 'string' && c) chosen.set(d.claim_id, c); if (typeof dec.strategy === 'string' && /velero/i.test(dec.strategy)) byVelero.add(d.claim_id); } catch { /* an unreadable decision counts as none */ }
    }
    let contexts: { sourceContext?: string; targetContext?: string } = {};
    try { const c = await clusters(db, g.project_id); contexts = { sourceContext: c.source.context, targetContext: c.target.context }; } catch { contexts = {}; }
    const readiness = core.modules.readiness as { check: (source: unknown, target: unknown, members: string[], options: unknown) => Record<string, unknown> };
    try {
      const result = readiness.check(await getBlob(db, s.blob_hash), t ? await getBlob(db, t.blob_hash) : null, members, { ...contexts, claims: claims.map(c => ({ namespace: c.namespace, name: c.name, targetClass: chosen.get(c.id) ?? null, copied: !byVelero.has(c.id) })) });
      return { ...result, source: true, sourceAsOf: s.stored_at, targetAsOf: t?.stored_at ?? null };
    } catch { return reply.code(422).send({ error: 'Unprocessable', message: 'An inventory could not be read for the comparison. Collect it again.' }); }
  });

  /**
   * The group's network plan: how it is reached from outside, where that points today, where it
   * will point on the target (once the cutover's target check has seen the addresses), and the DNS
   * records that follow. Read-only, from the source inventory; `?format=csv` is the DNS table.
   */
  app.get<{ Params: { gid: string }; Querystring: { format?: 'csv' } }>('/api/groups/:gid/network', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { format: { type: 'string', enum: ['csv'] } } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    const s = await db.selectFrom('snapshots').select(['blob_hash', 'stored_at']).where('project_id', '=', g.project_id).where('side', '=', 'source').orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
    if (!s) return request.query.format === 'csv' ? reply.code(409).send({ error: 'Conflict', message: 'There is no source inventory yet.' }) : { source: false, sourceAsOf: null, targetSeenAt: null, namespaces: [], observed: false, entries: [], records: [], outbound: [], warnings: [], translation: null, targetAsOf: null, summary: { entries: 0, hosts: 0, outbound: 0, known: 0, own: 0, act: 0 } };
    const members = (await db.selectFrom('group_members').select('resource_id').where('group_id', '=', g.id).execute()).map(m => m.resource_id);
    // The target's addresses are those the last cutover's check saw there; before that they are not known.
    let targetAddresses: unknown[] = [], targetSeenAt: string | null = null;
    try { const c = await cutoverView(db, core, g); if (c && c.state !== 'Abandoned' && c.state !== 'RolledBack' && c.state !== 'StartedOver') { targetAddresses = c.addresses; targetSeenAt = c.addresses.length ? c.steps.find(x => x.key === 'check')?.at ?? null : null; } } catch { targetAddresses = []; }
    const network = core.modules.network as { plan: (source: unknown, members: string[], options: unknown) => Record<string, unknown>; csv: (plan: unknown) => string };
    try {
      const t = await db.selectFrom('snapshots').select(['blob_hash', 'stored_at']).where('project_id', '=', g.project_id).where('side', '=', 'target').orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
      const plan = network.plan(await getBlob(db, s.blob_hash), members, { targetAddresses, target: t ? await getBlob(db, t.blob_hash) : null });
      if (request.query.format === 'csv') {
        reply.header('content-type', 'text/csv; charset=utf-8');
        reply.header('content-disposition', `attachment; filename="network-plan-${g.name.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'group'}.csv"`);
        return reply.send(network.csv(plan));
      }
      return { ...plan, source: true, sourceAsOf: s.stored_at, targetAsOf: t?.stored_at ?? null, targetSeenAt };
    } catch { return reply.code(422).send({ error: 'Unprocessable', message: 'The source inventory could not be read for the network plan. Collect it again.' }); }
  });

  /** After a completed cutover: the group is moved once more from the beginning. */
  app.post<{ Params: { gid: string }; Body: { confirmGroup?: string; targetRemoved?: boolean } }>('/api/groups/:gid/cutover/start-over', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { confirmGroup: { type: 'string', maxLength: 80 }, targetRemoved: { type: 'boolean' } } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    try { await startOver(db, g, request.body ?? {}); return { ok: true }; }
    catch (e) { return fail(reply, e); }
  });

  /** A rehearsal of the cutover: the group is brought up in side namespaces on the target, on a copy of the synced data, cut off from the network. */
  app.post<{ Params: { gid: string }; Body: { confirmGroup?: string; secondCopyUnderstood?: boolean } }>('/api/groups/:gid/rehearsal', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { confirmGroup: { type: 'string', maxLength: 80 }, secondCopyUnderstood: { type: 'boolean' } } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    try { return reply.code(202).send({ id: await startRehearsal(db, core, config, groupJobs, g, request.body ?? {}) }); }
    catch (e) { return fail(reply, e); }
  });
  /** Looks at the rehearsal again, or verifies that the operator removed its side namespaces. */
  for (const step of ['check', 'ended'] as const) {
    app.post<{ Params: { gid: string } }>(`/api/groups/:gid/rehearsal/${step}`, async (request, reply) => {
      const g = await group(request.params.gid); if (!g) return noGroup(reply);
      try { return reply.code(202).send({ id: await requestRehearsalStep(db, config, groupJobs, g, step) }); }
      catch (e) { return fail(reply, e); }
    });
  }

  /** The cutover steps that need a cluster. Each checks that the steps before it are done. */
  for (const step of ['capture', 'frozen', 'bringup', 'check'] as const) {
    app.post<{ Params: { gid: string } }>(`/api/groups/:gid/cutover/${step}`, async (request, reply) => {
      const g = await group(request.params.gid); if (!g) return noGroup(reply);
      try { return reply.code(202).send({ id: await requestCutoverStep(db, core, config, groupJobs, g, step as CutoverStep) }); }
      catch (e) { return fail(reply, e); }
    });
  }

  /** The operator's own cutover steps: deployed the target themselves, switched traffic, rolled back, or gave up. */
  for (const what of ['deployed', 'complete', 'rollback', 'abandon'] as const) {
    app.post<{ Params: { gid: string }; Body: { confirmGroup?: string; trafficSwitched?: boolean; sourceRestarted?: boolean } }>(`/api/groups/:gid/cutover/${what}`, {
      schema: { body: { type: 'object', additionalProperties: false, properties: { confirmGroup: { type: 'string', maxLength: 80 }, trafficSwitched: { type: 'boolean' }, sourceRestarted: { type: 'boolean' } } } },
    }, async (request, reply) => {
      const g = await group(request.params.gid); if (!g) return noGroup(reply);
      try { await confirmCutover(db, core, g, what, request.body ?? {}); return { ok: true }; }
      catch (e) { return fail(reply, e); }
    });
  }

  /** Removes the group only: its workloads, decisions and copies stay as they are. */
  app.delete<{ Params: { gid: string } }>('/api/groups/:gid', async (request, reply) => {
    const g = await db.selectFrom('groups').selectAll().where('id', '=', request.params.gid).executeTakeFirst();
    if (!g) return reply.code(404).send({ error: 'NotFound', message: 'No group with that id.' });
    const busy = await inProgress(db, g.id);
    if (busy) return reply.code(409).send({ error: 'Conflict', message: `${busy} Deleting the group now would lose track of it. Finish, roll back or abandon it first.` });
    await db.transaction().execute(async trx => {
      await trx.deleteFrom('group_actions').where('group_id', '=', g.id).execute();
      await trx.deleteFrom('cutovers').where('group_id', '=', g.id).execute();
      await trx.deleteFrom('rehearsals').where('group_id', '=', g.id).execute();
      await trx.deleteFrom('group_syncs').where('group_id', '=', g.id).execute();
      await trx.deleteFrom('group_members').where('group_id', '=', g.id).execute();
      await trx.deleteFrom('groups').where('id', '=', g.id).execute();
    });
    await record(db, 'group.deleted', `project/${g.project_id}`, { group: g.id, name: g.name });
    return reply.code(204).send();
  });

  // Ways to move this group's volumes, side by side: planning figures from sizes and an assumed throughput.
  app.get<{ Params: { gid: string }; Querystring: { copyMiBps?: string } }>('/api/groups/:gid/methods', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { copyMiBps: { type: 'string', pattern: '^[0-9]{1,6}$' } } } },
  }, async (request, reply) => {
    const g = await db.selectFrom('groups').selectAll().where('id', '=', request.params.gid).executeTakeFirst();
    if (!g) return reply.code(404).send({ error: 'NotFound', message: 'No group with that id.' });
    const copyMiBps = request.query.copyMiBps === undefined ? 100 : Number(request.query.copyMiBps);
    if (copyMiBps < 1 || copyMiBps > 100000) return reply.code(400).send({ error: 'BadRequest', message: 'copyMiBps must be between 1 and 100000.' });
    const project = await db.selectFrom('projects').select('settings').where('id', '=', g.project_id).executeTakeFirstOrThrow();
    let vcenter: string | null = null;
    try { const v = (JSON.parse(project.settings) as { dataMovement?: { vcenter?: unknown } }).dataMovement?.vcenter; vcenter = v === 'same' || v === 'different' ? v : null; } catch { vcenter = null; }
    const latest = async (side: 'source' | 'target') => {
      const s = await db.selectFrom('snapshots').select('blob_hash').where('project_id', '=', g.project_id).where('side', '=', side).orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
      return s ? getBlob(db, s.blob_hash) : null;
    };
    const source = await latest('source');
    const compare = (core.modules.datamover as unknown as { compare: (rows: unknown[], options: unknown) => Record<string, unknown> }).compare;
    if (!source) return { ...compare([], {}), vcenter, decided: {}, targetClasses: [], decidedClasses: [], workloads: [] };
    const mine = new Set((await groupClaims(db, core, g)).map(c => c.id));
    const rows = mover.recommend(source, await latest('target'), { copyMiBps, vcenter }).rows.filter(r => mine.has(r.id));
    const decided: Record<string, number> = {}, classes = new Set<string>(), chosen = new Map<string, string>();
    for (const d of await db.selectFrom('storage_decisions').select(['claim_id', 'decision']).where('project_id', '=', g.project_id).execute()) {
      if (!mine.has(d.claim_id)) continue;
      let strategy: unknown;
      try { const parsed = JSON.parse(d.decision) as { strategy?: unknown; targetClass?: unknown }; strategy = parsed.strategy; if (typeof parsed.targetClass === 'string' && parsed.targetClass) classes.add(parsed.targetClass); } catch { strategy = undefined; }
      const method = typeof strategy === 'string' ? methodOfStrategy.get(strategy) : undefined;
      if (method) { decided[method] = (decided[method] ?? 0) + 1; chosen.set(d.claim_id, method); }
    }
    const target = await latest('target');
    const targetClasses = ((target as { items?: { kind?: string; metadata?: { name?: string; annotations?: Record<string, string> } }[] } | null)?.items ?? [])
      .filter(r => r.kind === 'StorageClass' && r.metadata?.name)
      .map(r => ({ name: r.metadata?.name ?? '', default: r.metadata?.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true' }));
    const members = (await db.selectFrom('group_members').select('resource_id').where('group_id', '=', g.id).orderBy('resource_id').execute()).map(m => m.resource_id);
    const plan = (core.modules.datamover as unknown as { workloadPlan: (rows: unknown[], workloads: string[]) => unknown[] }).workloadPlan(rows.map(r => ({ ...r, chosen: chosen.get(r.id) ?? null })), members);
    return { ...compare(rows, { copyMiBps, parallel: config.copyParallel }), vcenter, decided, targetClasses, decidedClasses: [...classes].sort(), workloads: plan };
  });

  /**
   * Decides how all of the group's volumes are moved, in one step: the direct copy or Velero, and
   * optionally the StorageClass on the target. Each volume's other recorded fields are kept. A volume
   * that has already been moved keeps its decision. Planning only: nothing touches a cluster.
   */
  app.post<{ Params: { gid: string }; Body: { method: 'rsync-copy' | 'velero-kopia'; targetClass?: string } }>('/api/groups/:gid/method', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['method'], properties: { method: { type: 'string', enum: ['rsync-copy', 'velero-kopia'] }, targetClass: { type: 'string', minLength: 1, maxLength: 253, pattern: '^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$' } } } },
  }, async (request, reply) => {
    const g = await group(request.params.gid); if (!g) return noGroup(reply);
    if (await db.selectFrom('group_actions').select('id').where('group_id', '=', g.id).where('state', '=', 'Running').executeTakeFirst()) return reply.code(409).send({ error: 'Conflict', message: 'An action for this group is still running. Decide the method when it has finished.' });
    if (await db.selectFrom('group_syncs').select('group_id').where('group_id', '=', g.id).executeTakeFirst()) return reply.code(409).send({ error: 'Conflict', message: 'This group is kept in sync. Stop the sync before deciding its method again.' });
    const inventory = await sourceInventory(g.project_id);
    const claims = inventory ? await groupClaims(db, core, g) : [];
    if (!inventory || !claims.length) return reply.code(409).send({ error: 'Conflict', message: 'This group has no volumes in the latest source inventory.' });
    const strategy = mover.METHODS[request.body.method]?.strategy;
    if (!strategy) return reply.code(400).send({ error: 'BadRequest', message: 'Unknown method.' });
    const storage = core.modules.storage as { validateSettings: (raw: unknown, settings: unknown) => Record<string, Record<string, string>> };
    const moved = await movedClaims(db, g.project_id, claims, await copiesCountFrom(db, g.id));
    const existing = new Map((await db.selectFrom('storage_decisions').select(['claim_id', 'decision']).where('project_id', '=', g.project_id).where('claim_id', 'in', claims.map(c => c.id)).execute())
      .map(d => { try { return [d.claim_id, JSON.parse(d.decision) as Record<string, string>] as const; } catch { return [d.claim_id, {} as Record<string, string>] as const; } }));
    const todo = claims.filter(c => !moved.has(c.id));
    const wanted = Object.fromEntries(todo.map(c => [c.id, { ...(existing.get(c.id) ?? {}), strategy, ...(request.body.targetClass ? { targetClass: request.body.targetClass } : {}) }]));
    let valid: Record<string, Record<string, string>>;
    try { valid = storage.validateSettings(inventory, wanted); }
    catch (e) { return reply.code(400).send({ error: 'BadRequest', message: e instanceof Error ? e.message : 'Invalid decision.' }); }
    const now = new Date().toISOString();
    await db.transaction().execute(async trx => {
      for (const c of todo) {
        const stored = JSON.stringify(valid[c.id] ?? {});
        await trx.insertInto('storage_decisions').values({ project_id: g.project_id, claim_id: c.id, decision: stored, updated_at: now }).onConflict(oc => oc.columns(['project_id', 'claim_id']).doUpdateSet({ decision: stored, updated_at: now })).execute();
      }
    });
    await record(db, 'group.method', `project/${g.project_id}`, { group: g.id, name: g.name, method: request.body.method, volumes: todo.length, kept: moved.size, ...(request.body.targetClass ? { targetClass: request.body.targetClass } : {}) });
    return { method: request.body.method, volumes: todo.length, kept: moved.size };
  });

  // Archiving puts a finished group away: it keeps its record (cutover, rollback commands, history)
  // and its members, and changes nothing on a cluster.
  for (const verb of ['archive', 'unarchive'] as const) {
    app.post<{ Params: { gid: string } }>(`/api/groups/:gid/${verb}`, async (request, reply) => {
      const g = await db.selectFrom('groups').selectAll().where('id', '=', request.params.gid).executeTakeFirst();
      if (!g) return reply.code(404).send({ error: 'NotFound', message: 'No group with that id.' });
      if (verb === 'archive') {
        const busy = await inProgress(db, g.id);
        if (busy) return reply.code(409).send({ error: 'Conflict', message: `${busy} Finish, roll back or abandon it before archiving the group.` });
      }
      const now = new Date().toISOString();
      await db.updateTable('groups').set({ archived_at: verb === 'archive' ? (g.archived_at ?? now) : null, updated_at: now }).where('id', '=', g.id).execute();
      await record(db, verb === 'archive' ? 'group.archived' : 'group.unarchived', `project/${g.project_id}`, { group: g.id, name: g.name });
      return { id: g.id, archivedAt: verb === 'archive' ? (g.archived_at ?? now) : null };
    });
  }
}
