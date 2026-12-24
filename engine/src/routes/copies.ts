import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.js';
import type { Core } from '../core.js';
import type { DB } from '../db/index.js';
import type { JobRunner } from '../jobs.js';
import { claimTargetInUse } from '../moved.js';
import { abandonAttempt, CopyError, copySummary, copyView, createCopy, discardCopy, requestCopy, type Phase } from '../copy.js';

const fail = (reply: FastifyReply, e: unknown) => {
  if (e instanceof CopyError) return reply.code(e.status).send({ error: e.status === 404 ? 'NotFound' : e.status === 409 ? 'Conflict' : 'BadRequest', message: e.message });
  throw e;
};

/** Volume copies: record one per claim, run seed and final copies as jobs, and read their progress. */
export function copyRoutes(app: FastifyInstance, db: DB, core: Core, config: Config, jobs: JobRunner): void {
  app.get<{ Params: { id: string } }>('/api/projects/:id/copies', async request => {
    const rows = await db.selectFrom('copies').selectAll().where('project_id', '=', request.params.id).where('state', '!=', 'Discarded').orderBy('created_at', 'desc').limit(1000).execute();
    return { items: rows.map(copySummary) };
  });

  app.post<{ Params: { id: string }; Body: { claimId: string; nonRoot?: boolean; relaxPodSecurity?: boolean; strategy?: 'loadbalancer' | 'nodeport' } }>('/api/projects/:id/copies', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['claimId'], properties: {
      claimId: { type: 'string', minLength: 1, maxLength: 600 }, nonRoot: { type: 'boolean' }, relaxPodSecurity: { type: 'boolean' }, strategy: { type: 'string', enum: ['loadbalancer', 'nodeport'] },
    } } },
  }, async (request, reply) => {
    if (request.body.nonRoot && request.body.relaxPodSecurity) return reply.code(400).send({ error: 'BadRequest', message: 'Choose either to run without root or to relax Pod Security, not both.' });
    try {
      const used = await claimTargetInUse(db, core, request.params.id, request.body.claimId);
      if (used) throw new CopyError(409, used);
      const id = await createCopy(db, core, request.params.id, request.body.claimId, { nonRoot: request.body.nonRoot ?? false, relaxPodSecurity: request.body.relaxPodSecurity ?? false, strategy: request.body.strategy ?? 'loadbalancer' });
      return reply.code(201).send(await copyView(db, config, id));
    } catch (e) { return fail(reply, e); }
  });

  app.get<{ Params: { cid: string } }>('/api/copies/:cid', async (request, reply) => {
    const v = await copyView(db, config, request.params.cid);
    return v ?? reply.code(404).send({ error: 'NotFound', message: 'No copy with that id.' });
  });

  for (const phase of ['seed', 'final', 'verify'] as const) {
    app.post<{ Params: { cid: string }; Body: { confirmTarget?: string; writersStopped?: boolean } }>(`/api/copies/:cid/${phase}`, {
      schema: { body: { type: 'object', additionalProperties: false, properties: { confirmTarget: { type: 'string', maxLength: 600 }, writersStopped: { type: 'boolean' } } } },
    }, async (request, reply) => {
      try {
        const c = phase === 'verify' ? undefined : await db.selectFrom('copies').select(['project_id', 'claim_id']).where('id', '=', request.params.cid).executeTakeFirst();
        const used = c ? await claimTargetInUse(db, core, c.project_id, c.claim_id) : null;
        if (used) throw new CopyError(409, used);
        const { attemptId, projectId } = await requestCopy(db, config, request.params.cid, phase as Phase, request.body ?? {});
        try { await jobs.enqueue('copy', { copyId: request.params.cid, attemptId }, projectId); }
        catch (e) { await abandonAttempt(db, request.params.cid, attemptId); throw e; }
        return reply.code(202).send(await copyView(db, config, request.params.cid));
      } catch (e) { return fail(reply, e); }
    });
  }

  app.post<{ Params: { cid: string } }>('/api/copies/:cid/discard', async (request, reply) => {
    try { await discardCopy(db, request.params.cid); return await copyView(db, config, request.params.cid); }
    catch (e) { return fail(reply, e); }
  });
}
