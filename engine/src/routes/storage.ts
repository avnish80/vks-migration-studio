import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import type { Core } from '../core.js';
import { getBlob } from '../blobs.js';
import { record } from '../audit.js';

type Decision = Record<string, string>;
interface StorageRow { id: string; decision: Decision; status: string; missing: string[]; blockers: string[]; unknowns: string[]; evidenceMissing: string[]; targetClassObserved: boolean; targetProvisioner: string | null }
interface StoragePlan { rows: StorageRow[]; groups: unknown[]; gaps: { resource: string; reason: string }[]; steps: unknown[] }
interface Recommendation { id: string; [k: string]: unknown }
interface Recommendations { rows: Recommendation[]; totals: Record<string, { volumes: number; gib: number }>; copyMiBps: number; rsyncMaxGiB: number; vcenter: string | null }
type VCenter = 'same' | 'different';

/** Whether source and target share a vCenter: the operator's answer, kept with the project. An inventory cannot show it. */
function vcenterOf(settings: string): VCenter | null {
  try { const v = (JSON.parse(settings) as { dataMovement?: { vcenter?: unknown } }).dataMovement?.vcenter; return v === 'same' || v === 'different' ? v : null; } catch { return null; }
}

function modules(core: Core) {
  return {
    storage: core.modules.storage as { plan: (raw: unknown, target: unknown, settings: Record<string, Decision>, options?: { vcenter: string | null }) => StoragePlan; validateSettings: (raw: unknown, settings: unknown) => Record<string, Decision>; STRATEGIES: string[]; FIELDS: string[] },
    adoption: core.modules.adoption as { runbook: (raw: unknown, claimId: string, options: Record<string, string | undefined>) => { ok: boolean; reasons: string[]; filename?: string; script?: string; [k: string]: unknown } },
    mover: core.modules.datamover as { recommend: (raw: unknown, target: unknown, options: unknown) => Recommendations; METHODS: Record<string, { label: string; strategy: string; downtime: string }> },
  };
}

async function latest(db: DB, projectId: string, side: 'source' | 'target') {
  const s = await db.selectFrom('snapshots').select(['id', 'blob_hash']).where('project_id', '=', projectId).where('side', '=', side).orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
  return s ? { id: s.id, inventory: await getBlob(db, s.blob_hash) } : null;
}

async function decisions(db: DB, projectId: string): Promise<Record<string, Decision>> {
  const rows = await db.selectFrom('storage_decisions').select(['claim_id', 'decision']).where('project_id', '=', projectId).execute();
  return Object.fromEntries(rows.map(r => [r.claim_id, JSON.parse(r.decision) as Decision]));
}

/**
 * Data movement planning, read-only: for every volume of the latest source inventory, the
 * recommended method and why, the target class, and the operator's recorded decision checked by the
 * storage planner. Nothing here moves data.
 */
export function storageRoutes(app: FastifyInstance, db: DB, core: Core): void {
  const { storage, mover, adoption } = modules(core);

  // Query strings are not coerced (strict validation), so the throughput arrives as digits.
  app.get<{ Params: { id: string }; Querystring: { copyMiBps?: string } }>('/api/projects/:id/storage', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { copyMiBps: { type: 'string', pattern: '^[0-9]{1,6}$' } } } },
  }, async (request, reply) => {
    const copyMiBps = request.query.copyMiBps === undefined ? 100 : Number(request.query.copyMiBps);
    if (copyMiBps < 1 || copyMiBps > 100000) return reply.code(400).send({ error: 'BadRequest', message: 'copyMiBps must be between 1 and 100000.' });
    const p = await db.selectFrom('projects').select(['id', 'settings']).where('id', '=', request.params.id).executeTakeFirst();
    if (!p) return reply.code(404).send({ error: 'NotFound', message: 'No project with that id.' });
    const vcenter = vcenterOf(p.settings);
    const source = await latest(db, p.id, 'source'), target = await latest(db, p.id, 'target');
    if (!source) return { sourceSnapshotId: null, targetSnapshotId: target?.id ?? null, rows: [], gaps: [], groups: [], totals: {}, strategies: storage.STRATEGIES, targetClasses: [], copyMiBps, vcenter };
    // Decisions recorded against claims that are gone from the latest inventory are kept but not applied.
    const all = await decisions(db, p.id);
    const known = new Set(mover.recommend(source.inventory, null, {}).rows.map(r => r.id));
    const applicable = Object.fromEntries(Object.entries(all).filter(([id]) => known.has(id)));
    const plan = storage.plan(source.inventory, target?.inventory ?? null, applicable, { vcenter });
    const recs = mover.recommend(source.inventory, target?.inventory ?? null, { copyMiBps, vcenter });
    const byId = new Map(plan.rows.map(r => [r.id, r]));
    const targetClasses = ((target?.inventory as { items?: { kind?: string; metadata?: { name?: string; annotations?: Record<string, string> }; provisioner?: string }[] })?.items ?? [])
      .filter(r => r.kind === 'StorageClass' && r.metadata?.name)
      .map(r => ({ name: r.metadata!.name!, provisioner: r.provisioner ?? '', default: r.metadata?.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true' }));
    return {
      sourceSnapshotId: source.id, targetSnapshotId: target?.id ?? null, copyMiBps: recs.copyMiBps, rsyncMaxGiB: recs.rsyncMaxGiB, vcenter,
      strategies: storage.STRATEGIES, targetClasses, totals: recs.totals, gaps: plan.gaps, groups: plan.groups,
      orphanedDecisions: Object.keys(all).filter(id => !known.has(id)),
      rows: recs.rows.map(r => {
        const s = byId.get(r.id);
        return { ...r, decision: s?.decision ?? {}, status: s ? (Object.keys(s.decision ?? {}).length ? s.status : 'No decision') : 'No decision', missing: s?.missing ?? [], blockers: s?.blockers ?? [], unknowns: s?.unknowns ?? [] };
      }),
    };
  });

  /** Record whether the source and target clusters share a vCenter ('unknown' clears the answer). */
  app.put<{ Params: { id: string }; Body: { vcenter: 'same' | 'different' | 'unknown' } }>('/api/projects/:id/storage/options', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['vcenter'], properties: { vcenter: { type: 'string', enum: ['same', 'different', 'unknown'] } } } },
  }, async (request, reply) => {
    const { vcenter } = request.body;
    const done = await db.transaction().execute(async trx => {
      const p = await trx.selectFrom('projects').select(['id', 'settings']).where('id', '=', request.params.id).executeTakeFirst();
      if (!p) return false;
      let settings: Record<string, unknown> = {};
      try { const parsed: unknown = JSON.parse(p.settings); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>; } catch { /* unreadable settings are replaced */ }
      const prior = settings.dataMovement && typeof settings.dataMovement === 'object' && !Array.isArray(settings.dataMovement) ? settings.dataMovement as Record<string, unknown> : {};
      const dataMovement = { ...prior };
      if (vcenter === 'unknown') delete dataMovement.vcenter; else dataMovement.vcenter = vcenter;
      await trx.updateTable('projects').set({ settings: JSON.stringify({ ...settings, dataMovement }), updated_at: new Date().toISOString() }).where('id', '=', p.id).execute();
      return true;
    });
    if (!done) return reply.code(404).send({ error: 'NotFound', message: 'No project with that id.' });
    await record(db, 'storage.options', `project/${request.params.id}`, { vcenter });
    return { vcenter: vcenter === 'unknown' ? null : vcenter };
  });

  /**
   * The zero-copy adoption runbook for one claim (same Supervisor namespace): a script the operator
   * runs stage by stage with their own kubeconfig. Read-only: nothing is run and no cluster is contacted.
   */
  app.post<{ Params: { id: string }; Body: { claimId: string; supervisorContext?: string; supervisorNamespace?: string; snapshotClass?: string } }>('/api/projects/:id/storage/adoption', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['claimId'], properties: {
      claimId: { type: 'string', minLength: 1, maxLength: 600 },
      supervisorContext: { type: 'string', maxLength: 200 }, supervisorNamespace: { type: 'string', maxLength: 63 }, snapshotClass: { type: 'string', maxLength: 253 },
    } } },
  }, async (request, reply) => {
    const p = await db.selectFrom('projects').select(['id', 'source_cluster_id', 'target_cluster_id']).where('id', '=', request.params.id).executeTakeFirst();
    if (!p) return reply.code(404).send({ error: 'NotFound', message: 'No project with that id.' });
    const source = await latest(db, p.id, 'source');
    if (!source) return reply.code(409).send({ error: 'Conflict', message: 'Collect or import a source inventory first.' });
    const { claimId } = request.body;
    const ids = [p.source_cluster_id, p.target_cluster_id].filter((x): x is string => !!x);
    const clusters = ids.length ? await db.selectFrom('clusters').select(['id', 'context_name']).where('id', 'in', ids).execute() : [];
    const decision = (await decisions(db, p.id))[claimId] ?? {};
    const clean = (v: string | undefined) => v?.trim() || undefined;
    const book = adoption.runbook(source.inventory, claimId, {
      sourceContext: clusters.find(c => c.id === p.source_cluster_id)?.context_name, targetContext: clusters.find(c => c.id === p.target_cluster_id)?.context_name,
      supervisorContext: clean(request.body.supervisorContext), supervisorNamespace: clean(request.body.supervisorNamespace), snapshotClass: clean(request.body.snapshotClass),
      targetClaim: clean(decision.targetPVC),
    });
    if (book.ok) await record(db, 'storage.adoption.runbook', `project/${p.id}`, { claim: claimId, file: book.filename });
    return { claimId, sourceSnapshotId: source.id, decided: decision.strategy ?? null, ...book };
  });

  /** Record (or clear, with an empty decision) the operator's decision for one volume. */
  app.put<{ Params: { id: string }; Body: { claimId: string; decision: Decision } }>('/api/projects/:id/storage', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['claimId', 'decision'], properties: {
      claimId: { type: 'string', minLength: 1, maxLength: 600 },
      decision: { type: 'object', maxProperties: 30, additionalProperties: { type: 'string', maxLength: 2000 } },
    } } },
  }, async (request, reply) => {
    const p = await db.selectFrom('projects').select('id').where('id', '=', request.params.id).executeTakeFirst();
    if (!p) return reply.code(404).send({ error: 'NotFound', message: 'No project with that id.' });
    const source = await latest(db, p.id, 'source');
    if (!source) return reply.code(409).send({ error: 'Conflict', message: 'Collect or import a source inventory first.' });
    const { claimId } = request.body;
    const decision = Object.fromEntries(Object.entries(request.body.decision).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
    // Clearing needs no validation, so a decision left behind by a volume that is gone can be removed.
    if (Object.keys(decision).length === 0) {
      const removed = await db.deleteFrom('storage_decisions').where('project_id', '=', p.id).where('claim_id', '=', claimId).executeTakeFirst();
      if (removed.numDeletedRows > 0n) await record(db, 'storage.decision', `project/${p.id}`, { claim: claimId, fields: [] });
      return { claimId, decision: {} };
    }
    let valid: Record<string, Decision>;
    try { valid = storage.validateSettings(source.inventory, { [claimId]: decision }); }
    catch (e) { return reply.code(400).send({ error: 'BadRequest', message: e instanceof Error ? e.message : 'Invalid decision.' }); }
    const now = new Date().toISOString();
    const stored = valid[claimId] ?? {};
    if (Object.keys(stored).length === 0) await db.deleteFrom('storage_decisions').where('project_id', '=', p.id).where('claim_id', '=', claimId).execute();
    else await db.insertInto('storage_decisions').values({ project_id: p.id, claim_id: claimId, decision: JSON.stringify(stored), updated_at: now })
      .onConflict(oc => oc.columns(['project_id', 'claim_id']).doUpdateSet({ decision: JSON.stringify(stored), updated_at: now })).execute();
    await record(db, 'storage.decision', `project/${p.id}`, { claim: claimId, fields: Object.keys(stored), ...(stored.strategy ? { strategy: stored.strategy } : {}) });
    return { claimId, decision: stored };
  });
}
