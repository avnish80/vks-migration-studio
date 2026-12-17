import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { record } from '../audit.js';

// A date, or a date-time with an explicit offset (no silent local-time reading).
const ISO = '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2}))?$';

/** One CSV field: quoted, with formula-looking values neutralised for spreadsheet apps. */
export function csvField(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[\s=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function auditRoutes(app: FastifyInstance, db: DB): void {
  // Query strings are text; numbers are checked by pattern and converted here (no global coercion).
  app.get<{ Querystring: { limit?: string; before?: string } }>('/api/audit', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' }, before: { type: 'string', pattern: '^[1-9][0-9]{0,15}$' } } } },
  }, async (request, reply) => {
    const limit = Number(request.query.limit ?? 100);
    if (limit > 500) return reply.code(400).send({ error: 'BadRequest', message: 'limit must be 500 or less' });
    let query = db.selectFrom('audit').selectAll().orderBy('seq', 'desc').limit(limit);
    if (request.query.before) query = query.where('seq', '<', Number(request.query.before));
    const rows = await query.execute();
    return { items: rows.map(r => ({ seq: r.seq, at: r.at, actor: r.actor, action: r.action, subject: r.subject, detail: JSON.parse(r.detail) })) };
  });

  /**
   * The whole audit trail (or a time window) as a download, oldest first: JSON Lines or CSV.
   * Streams in pages, so a long history does not have to fit in memory.
   */
  app.get<{ Querystring: { format?: 'jsonl' | 'csv'; since?: string; until?: string } }>('/api/audit/export', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { format: { type: 'string', enum: ['jsonl', 'csv'] }, since: { type: 'string', pattern: ISO }, until: { type: 'string', pattern: ISO } } } },
  }, async (request, reply) => {
    const format = request.query.format ?? 'jsonl';
    const bound = (v: string | undefined) => {
      if (!v) return undefined;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) return null;
      // new Date('2026-02-30') rolls over to March: refuse dates that do not exist.
      const day = v.slice(0, 10), [y, m, dd] = day.split('-').map(Number), check = new Date(Date.UTC(y!, m! - 1, dd!));
      if (check.toISOString().slice(0, 10) !== day) return null;
      return d.toISOString();
    };
    const parse = (detail: string) => { try { return JSON.parse(detail); } catch { return detail; } };
    const since = bound(request.query.since), until = bound(request.query.until);
    if (since === null || until === null) return reply.code(400).send({ error: 'BadRequest', message: 'since and until must be valid dates (ISO 8601).' });
    // Record the export first, so the export itself is part of the trail it hands out.
    await record(db, 'audit.export', 'audit', { format, ...(since ? { since } : {}), ...(until ? { until } : {}) });
    async function* lines() {
      if (format === 'csv') yield 'seq,at,actor,action,subject,detail\n';
      for (let after = 0; ;) {
        let q = db.selectFrom('audit').selectAll().where('seq', '>', after).orderBy('seq').limit(1000);
        if (since) q = q.where('at', '>=', since);
        if (until) q = q.where('at', '<', until);
        const rows = await q.execute();
        if (!rows.length) return;
        let chunk = '';
        for (const r of rows) {
          chunk += format === 'csv'
            ? [r.seq, r.at, r.actor, r.action, r.subject, r.detail].map(csvField).join(',') + '\n'
            : JSON.stringify({ seq: r.seq, at: r.at, actor: r.actor, action: r.action, subject: r.subject, detail: parse(r.detail) }) + '\n';
        }
        yield chunk;
        after = rows[rows.length - 1]!.seq;
      }
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    reply.header('content-type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="vks-migration-studio-audit-${stamp}.${format}"`);
    return reply.send(Readable.from(lines()));
  });
}
