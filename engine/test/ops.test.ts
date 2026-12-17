import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, makeApp } from './helpers.js';
import type { DB } from '../src/db/index.js';
import { csvField } from '../src/routes/audit.js';
import { record } from '../src/audit.js';

let app: FastifyInstance; let db: DB;
afterEach(async () => { await app?.close(); await db?.destroy(); });

describe('audit export', () => {
  it('exports the whole trail oldest first as JSON Lines, and records the export', async () => {
    ({ app, db } = await makeApp());
    for (const name of ['One', 'Two', 'Three']) await app.inject({ method: 'POST', url: '/api/projects', headers: auth, payload: { name } });
    const res = await app.inject({ url: '/api/audit/export', headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="vks-migration-studio-audit-\d{8}-\d{6}\.jsonl"$/);
    const rows = res.body.trim().split('\n').map(l => JSON.parse(l));
    expect(rows.map(r => r.action).filter(a => a === 'project.create' || a === 'audit.export')).toEqual(['project.create', 'project.create', 'project.create', 'audit.export']);
    expect(rows.at(-1).action).toBe('audit.export');
    expect(rows.find(r => r.action === 'project.create').detail).toEqual({ name: 'One' });
    expect(rows.map(r => r.seq)).toEqual([...rows.map(r => r.seq)].sort((a, b) => a - b));
  });

  it('pages through long histories and filters by time', async () => {
    ({ app, db } = await makeApp());
    for (let i = 0; i < 2500; i++) await db.insertInto('audit').values({ at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), actor: 'local-user', action: 'test.event', subject: `n/${i}`, detail: '{}' }).execute();
    const all = (await app.inject({ url: '/api/audit/export', headers: auth })).body.trim().split('\n');
    expect(all.filter(l => l.includes('test.event'))).toHaveLength(2500);
    const window = (await app.inject({ url: '/api/audit/export?since=2026-01-01T00:10:00Z&until=2026-01-01T00:20:00Z', headers: auth })).body.trim().split('\n').filter(Boolean);
    expect(window).toHaveLength(600);
    for (const q of ['since=yesterday', 'format=xml', 'until=2026-13-45', 'since=2026-02-30', 'since=2026-01-01T00:10:00', 'other=1']) expect((await app.inject({ url: `/api/audit/export?${q}`, headers: auth })).statusCode, q).toBe(400);
  });

  it('exports CSV that spreadsheet apps cannot run as formulas', async () => {
    ({ app, db } = await makeApp());
    await record(db, 'project.create', 'project/x', { name: '=HYPERLINK("http://evil")' });
    const res = await app.inject({ url: '/api/audit/export?format=csv', headers: auth });
    expect(res.headers['content-type']).toContain('text/csv');
    const lines = res.body.trim().split('\n');
    expect(lines[0]).toBe('seq,at,actor,action,subject,detail');
    expect(lines[1]).toContain('"project.create","project/x"');
    expect(csvField('=1+2')).toBe(`"'=1+2"`);
    expect(csvField('-cmd')).toBe(`"'-cmd"`);
    expect(csvField(' =1')).toBe(`"' =1"`);
    expect(csvField('\n=1')).toBe(`"'\n=1"`);
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField(null)).toBe('""');
  });

  it('exports a row whose detail is not JSON instead of cutting the download short', async () => {
    ({ app, db } = await makeApp());
    await db.insertInto('audit').values({ at: new Date().toISOString(), actor: 'local-user', action: 'legacy.event', subject: 'x', detail: 'not json' }).execute();
    const rows = (await app.inject({ url: '/api/audit/export', headers: auth })).body.trim().split('\n').map(l => JSON.parse(l));
    expect(rows.find(r => r.action === 'legacy.event').detail).toBe('not json');
    expect(rows.at(-1).action).toBe('audit.export');
  });

  it('needs the token', async () => {
    ({ app, db } = await makeApp());
    expect((await app.inject({ url: '/api/audit/export', headers: { host: auth.host } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/metrics', headers: { host: auth.host } })).statusCode).toBe(401);
  });
});

describe('metrics', () => {
  it('reports engine state in the Prometheus text format', async () => {
    ({ app, db } = await makeApp());
    await app.inject({ method: 'POST', url: '/api/projects', headers: auth, payload: { name: 'P' } });
    const now = new Date().toISOString();
    await db.insertInto('jobs').values([
      { id: 'j1', type: 'collect', project_id: null, payload: '{}', state: 'Paused', attempts: 1, lease_owner: null, lease_until: null, progress: null, result: null, error: 'x', created_at: now, updated_at: now },
      { id: 'j2', type: 'collect', project_id: null, payload: '{}', state: 'Succeeded', attempts: 1, lease_owner: null, lease_until: null, progress: null, result: null, error: null, created_at: now, updated_at: now },
    ]).execute();
    const res = await app.inject({ url: '/api/metrics', headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain; version=0.0.4');
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.body;
    expect(body).toMatch(/^# HELP vks_studio_info /m);
    expect(body).toMatch(/^vks_studio_info\{version="[^"]+"\} 1$/m);
    expect(body).toMatch(/^vks_studio_projects 1$/m);
    expect(body).toMatch(/^vks_studio_jobs\{type="collect",state="Paused"\} 1$/m);
    expect(body).toMatch(/^vks_studio_jobs\{type="collect",state="Succeeded"\} 1$/m);
    expect(body).toMatch(/^vks_studio_audit_events_total \d+$/m);
    // Every sample line is name{labels} value.
    for (const line of body.trim().split('\n').filter(l => !l.startsWith('#'))) expect(line).toMatch(/^[a-z_]+(\{[^}]*\})? -?\d+(\.\d+)?$/);
  });
});
