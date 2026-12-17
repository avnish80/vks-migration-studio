import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { effectivePlatform } from '../platform.js';
import { VERSION } from '../version.js';

const started = Date.now();

/** A label value in the Prometheus text format. */
function label(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

/** One metric family: HELP, TYPE and its samples. */
function family(name: string, type: 'gauge' | 'counter', help: string, samples: { labels?: Record<string, string>; value: number }[]): string {
  const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
  for (const s of samples) {
    const l = Object.entries(s.labels ?? {}).map(([k, v]) => `${k}="${label(v)}"`).join(',');
    lines.push(`${name}${l ? `{${l}}` : ''} ${s.value}`);
  }
  return lines.join('\n');
}

/**
 * Engine metrics in the Prometheus text format, behind the same token as the API (scrape with a
 * bearer token). Counts come from the engine's own database, so they survive restarts.
 */
export function metricsRoutes(app: FastifyInstance, db: DB): void {
  app.get('/api/metrics', async (_request, reply) => {
    const jobs = await db.selectFrom('jobs').select(['type', 'state', eb => eb.fn.countAll<number>().as('n')]).groupBy(['type', 'state']).execute();
    const runs = await db.selectFrom('runs').select(['state', eb => eb.fn.countAll<number>().as('n')]).groupBy('state').execute();
    const clusters = await db.selectFrom('clusters').select(['role', 'last_error']).where('retired_at', 'is', null).execute();
    const workloads = await db.selectFrom('workloads').select(['state', 'platform', 'platform_override']).execute();
    const steps = await db.selectFrom('evidence').select(['kind', eb => eb.fn.countAll<number>().as('n')]).groupBy('kind').execute();
    const projects = Number((await db.selectFrom('projects').select(eb => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);
    const snapshots = Number((await db.selectFrom('snapshots').select(eb => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);
    const auditEvents = Number((await db.selectFrom('audit').select(eb => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);

    const byWorkload = new Map<string, number>();
    for (const w of workloads) {
      const key = `${effectivePlatform(w.platform, w.platform_override) ? 'platform' : 'application'}\u0000${w.state}`;
      byWorkload.set(key, (byWorkload.get(key) ?? 0) + 1);
    }
    const byCluster = new Map<string, number>();
    for (const c of clusters) { const key = `${c.role}\u0000${c.last_error ? 'error' : 'ok'}`; byCluster.set(key, (byCluster.get(key) ?? 0) + 1); }

    const body = [
      family('vks_studio_info', 'gauge', 'Engine version.', [{ labels: { version: VERSION }, value: 1 }]),
      family('vks_studio_uptime_seconds', 'gauge', 'Seconds since the engine started.', [{ value: Math.round((Date.now() - started) / 1000) }]),
      family('vks_studio_projects', 'gauge', 'Migration projects.', [{ value: projects }]),
      family('vks_studio_clusters', 'gauge', 'Registered clusters by role and last check result.', [...byCluster].map(([k, value]) => { const [role, status] = k.split('\u0000'); return { labels: { role: role!, status: status! }, value }; })),
      family('vks_studio_workloads', 'gauge', 'Workloads by classification and state.', [...byWorkload].map(([k, value]) => { const [kind, state] = k.split('\u0000'); return { labels: { kind: kind!, state: state! }, value }; })),
      family('vks_studio_snapshots_total', 'counter', 'Inventory snapshots stored.', [{ value: snapshots }]),
      family('vks_studio_jobs', 'gauge', 'Jobs by type and state (Paused jobs wait for a person).', jobs.map(j => ({ labels: { type: j.type, state: j.state }, value: Number(j.n) }))),
      family('vks_studio_pilot_runs', 'gauge', 'Pilot runs by state.', runs.map(r => ({ labels: { state: r.state }, value: Number(r.n) }))),
      family('vks_studio_pilot_steps_total', 'counter', 'Pilot step results recorded, by step and status.', steps.map(s => { const [step, status] = String(s.kind).split(':'); return { labels: { step: step ?? '', status: status ?? '' }, value: Number(s.n) }; })),
      family('vks_studio_audit_events_total', 'counter', 'Audit events recorded.', [{ value: auditEvents }]),
    ].join('\n') + '\n';
    return reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8').send(body);
  });
}
