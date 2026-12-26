import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Migrator } from 'kysely/migration';
import { auth, makeApp } from './helpers.js';
import type { DB } from '../src/db/index.js';
import { openDatabase, migrate } from '../src/db/index.js';
import { provider } from '../src/db/migrations.js';
import { JobFailure, JobRunner } from '../src/jobs.js';
import { sql } from 'kysely';

const FAKE = path.resolve('test/fixtures/fake-kubectl.cjs');
let app: FastifyInstance; let db: DB; let kubeDir: string; let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  kubeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-kube-'));
  fs.writeFileSync(path.join(kubeDir, 'lab-source.uid'), '11111111-1111-1111-1111-111111111111');
  fs.writeFileSync(path.join(kubeDir, 'lab-target.uid'), '22222222-2222-2222-2222-222222222222');
  fs.writeFileSync(path.join(kubeDir, 'config'), 'apiVersion: v1\n');
  fs.symlinkSync(FAKE, path.join(kubeDir, 'kubectl'));   // collect.py runs "kubectl" from PATH
  Object.assign(process.env, { FAKE_KUBE_DIR: kubeDir, STUDIO_KUBECTL: FAKE, KUBECONFIG: path.join(kubeDir, 'config'), PATH: `${kubeDir}${path.delimiter}${process.env.PATH}` });
});
afterEach(async () => { await app?.close(); process.env = saved; });

async function setup() {
  const made = await makeApp();
  ({ app, db } = made);
  return made;
}
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, headers: auth, ...(payload === undefined ? {} : { payload: payload as object }) });
async function waitForJob(id: string) {
  for (let i = 0; i < 200; i++) {
    const job = (await call('GET', `/api/jobs/${id}`)).json();
    if (['Succeeded', 'Failed', 'Paused'].includes(job.state)) return job;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('job did not finish');
}
async function project() { return (await call('POST', '/api/projects', { name: 'Lab' })).json().id as string; }
async function register(contextName: string, role: string) { return call('POST', '/api/clusters', { contextName, role }); }

describe('clusters', () => {
  it('lists kubeconfig contexts without credentials', async () => {
    await setup();
    const res = await call('GET', '/api/kube/contexts');
    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((c: { name: string }) => c.name)).toContain('lab-source');
    expect(res.body).not.toContain('admin@corp');
    expect(res.body).not.toContain('REDACTED');
  });

  it('registers clusters by identity and refuses duplicates', async () => {
    await setup();
    const src = await register('lab-source', 'source');
    expect(src.statusCode).toBe(201);
    expect(src.json().clusterUid).toBe('11111111-1111-1111-1111-111111111111');
    expect((await register('lab-source', 'source')).statusCode).toBe(409);
    const alias = await register('alias-of-source', 'target');
    expect(alias.statusCode).toBe(409);
    expect(alias.json().message).toContain('same cluster');
    expect((await register('not-in-kubeconfig', 'source')).statusCode).toBe(400);
    expect((await register('lab-target', 'target')).statusCode).toBe(201);
  });

  it('explains cluster failures without exposing raw kubectl output', async () => {
    await setup();
    const denied = await register('denied', 'source');
    expect(denied.statusCode).toBe(502);
    expect(denied.json().error).toBe('Forbidden');
    expect(denied.body).not.toContain('secret-user');
    const down = await register('down', 'source');
    expect(down.json().error).toBe('Unreachable');
    expect(down.body).not.toContain('10.9.9.9');
  });

  it('detects a context that now points at another cluster', async () => {
    await setup();
    const id = (await register('lab-source', 'source')).json().id;
    fs.writeFileSync(path.join(kubeDir, 'lab-source.uid'), '99999999-9999-9999-9999-999999999999');
    const check = (await call('POST', `/api/clusters/${id}/check`)).json();
    expect(check.lastError).toContain('different cluster');
  });
});

describe('inventory', () => {
  it('collects, stores, analyses and lists workloads with findings', async () => {
    await setup();
    const pid = await project();
    const src = (await register('lab-source', 'source')).json().id;
    const tgt = (await register('lab-target', 'target')).json().id;
    expect((await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: tgt })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src, targetClusterId: tgt })).statusCode).toBe(200);
    const started = await call('POST', `/api/projects/${pid}/collect`, { side: 'source' });
    expect(started.statusCode).toBe(202);
    const job = await waitForJob(started.json().jobId);
    expect(job.state, job.error).toBe('Succeeded');
    const list = (await call('GET', `/api/projects/${pid}/workloads`)).json();
    const web = list.items.find((w: { resource: string }) => w.resource === 'app/Deployment/web');
    expect(web).toMatchObject({ kind: 'Deployment', namespace: 'app', name: 'web' });
    expect(web.blockers + web.reviews).toBeGreaterThan(0);
    const detail = (await call('GET', `/api/projects/${pid}/workloads/${web.id}`)).json();
    expect(detail.findings.length).toBeGreaterThan(0);
    // The collector strips env values; nothing secret reaches the store.
    const blobs = await db.selectFrom('blobs').select('compressed').execute();
    expect(blobs.some(b => zlib.gunzipSync(b.compressed).toString().includes('ENV_SECRET_VALUE'))).toBe(false);
    const audit = (await call('GET', '/api/audit')).json().items.map((a: { action: string }) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['cluster.register', 'inventory.collect', 'inventory.store', 'job.collect.succeeded']));
  });

  it('pauses a collection when the login expires, and resumes it once the login works again', async () => {
    await setup();
    const pid = await project();
    const src = (await register('lab-source', 'source')).json().id;
    await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src });
    fs.writeFileSync(path.join(kubeDir, 'lab-source.expired'), '');
    const first = await call('POST', `/api/projects/${pid}/collect`, { side: 'source' });
    let job = await waitForJob(first.json().jobId);
    expect(job.state).toBe('Paused');
    expect(job.error).toContain('login for context lab-source was rejected');
    expect((await call('GET', '/api/clusters')).json().items.find((c: { id: string }) => c.id === src).lastError).toBeTruthy();
    // Collecting again resumes the paused job rather than starting another one.
    const again = await call('POST', `/api/projects/${pid}/collect`, { side: 'source' });
    expect(again.statusCode).toBe(202);
    expect(again.json()).toMatchObject({ jobId: job.id, resumed: true });
    expect((await waitForJob(job.id)).state).toBe('Paused');
    // A successful cluster check after a new login resumes it.
    fs.rmSync(path.join(kubeDir, 'lab-source.expired'));
    expect((await call('POST', `/api/clusters/${src}/check`)).json().lastError).toBeNull();
    job = await waitForJob(job.id);
    expect(job.state, job.error).toBe('Succeeded');
    expect((await call('POST', `/api/jobs/${job.id}/resume`)).statusCode).toBe(409);
    const audit = (await call('GET', '/api/audit?limit=50')).json().items.map((a: { action: string }) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['job.collect.paused', 'job.resumed']));
  });

  it('keeps nothing from a collection during which the login expired', async () => {
    await setup();
    const pid = await project();
    const src = (await register('lab-source', 'source')).json().id;
    await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src });
    fs.writeFileSync(path.join(kubeDir, 'lab-source.expires-mid'), '');
    const job = await waitForJob((await call('POST', `/api/projects/${pid}/collect`, { side: 'source' })).json().jobId);
    expect(job.state).toBe('Paused');
    expect((await call('GET', `/api/projects/${pid}/snapshots`)).json().items).toHaveLength(0);
    fs.rmSync(path.join(kubeDir, 'lab-source.expires-mid'));
    expect((await call('POST', `/api/jobs/${job.id}/resume`)).statusCode).toBe(202);
    expect((await waitForJob(job.id)).state).toBe('Succeeded');
    expect((await call('POST', '/api/jobs/no-such-job/resume')).statusCode).toBe(404);
  });

  it('treats a 401 from one optional custom resource as a coverage gap, not an expired login', async () => {
    await setup();
    const pid = await project();
    const src = (await register('lab-source', 'source')).json().id;
    await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src });
    fs.writeFileSync(path.join(kubeDir, 'lab-source.optional-401'), '');
    const job = await waitForJob((await call('POST', `/api/projects/${pid}/collect`, { side: 'source' })).json().jobId);
    expect(job.state, job.error).toBe('Succeeded');
  });

  it('closes a paused collection when its cluster is removed or the project moves to another cluster', async () => {
    await setup();
    const pid = await project();
    const src = (await register('lab-source', 'source')).json().id;
    const tgt = (await register('lab-target', 'target')).json().id;
    await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src, targetClusterId: tgt });
    fs.writeFileSync(path.join(kubeDir, 'lab-source.expired'), '');
    fs.writeFileSync(path.join(kubeDir, 'lab-target.expired'), '');
    const a = await waitForJob((await call('POST', `/api/projects/${pid}/collect`, { side: 'source' })).json().jobId);
    const b = await waitForJob((await call('POST', `/api/projects/${pid}/collect`, { side: 'target' })).json().jobId);
    expect([a.state, b.state]).toEqual(['Paused', 'Paused']);
    await call('PATCH', `/api/projects/${pid}/clusters`, { targetClusterId: null });
    expect((await call('GET', `/api/jobs/${b.id}`)).json()).toMatchObject({ state: 'Failed', error: expect.stringContaining('target cluster changed') });
    expect((await call('GET', `/api/jobs/${a.id}`)).json().state).toBe('Paused');
    expect((await call('DELETE', `/api/clusters/${src}`)).statusCode).toBe(204);
    expect((await call('GET', `/api/jobs/${a.id}`)).json()).toMatchObject({ state: 'Failed', error: expect.stringContaining('removed') });
  });

  it('refuses to collect when the context now reaches a different cluster', async () => {
    await setup();
    const pid = await project();
    const src = (await register('lab-source', 'source')).json().id;
    await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src });
    fs.writeFileSync(path.join(kubeDir, 'lab-source.uid'), '99999999-9999-9999-9999-999999999999');
    const job = await waitForJob((await call('POST', `/api/projects/${pid}/collect`, { side: 'source' })).json().jobId);
    expect(job.state).toBe('Failed');
    expect(job.error).toContain('different cluster');
    expect((await call('GET', `/api/projects/${pid}/snapshots`)).json().items).toHaveLength(0);
  });

  it('needs a cluster before collecting', async () => {
    await setup();
    const res = await call('POST', `/api/projects/${await project()}/collect`, { side: 'target' });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain('target cluster');
  });

  it('loads the demo, imports a changed inventory and diffs the two', async () => {
    await setup();
    const pid = await project();
    expect((await call('POST', `/api/projects/${pid}/demo`)).statusCode).toBe(201);
    const demo = JSON.parse(fs.readFileSync(path.resolve('../dist/demo.json'), 'utf8'));
    demo.items = demo.items.filter((r: { kind: string; metadata: { name: string } }) => !(r.kind === 'Deployment' && r.metadata.name === 'inference'));
    demo.collection = { ...demo.collection, collectedAt: new Date(Date.now() + 1000).toISOString() };
    const imported = await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: demo });
    expect(imported.statusCode).toBe(201);
    const snaps = (await call('GET', `/api/projects/${pid}/snapshots`)).json().items;
    expect(snaps.map((s: { origin: string }) => s.origin)).toEqual(['imported', 'demo']);
    const diff = (await call('GET', `/api/projects/${pid}/snapshots/${snaps[0].id}/diff`)).json();
    expect(diff.previousId).toBe(snaps[1].id);
    expect(diff.counts.removed).toBeGreaterThanOrEqual(1);
    const states = (await call('GET', `/api/projects/${pid}/workloads`)).json().items;
    expect(states.find((w: { resource: string }) => w.resource === 'analytics/Deployment/inference').state).toBe('NotInLatestSnapshot');
    expect((await call('GET', `/api/projects/${pid}/findings`)).json().items.length).toBeGreaterThan(0);
  });

  it('rejects invalid imports', async () => {
    await setup();
    const pid = await project();
    for (const inventory of [{ items: [] }, { items: [{ kind: 'Deployment' }] }, { nope: 1 }]) {
      const res = await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory });
      expect(res.statusCode, JSON.stringify(inventory)).toBe(400);
    }
  });
});

describe('job runner', () => {
  it('requeues retryable work and fails other work after an engine crash', async () => {
    const db2 = openDatabase(':memory:'); await migrate(db2);
    let runs = 0;
    const runner = new JobRunner(db2, { read: { retryable: true, run: async () => { runs++; return 'ok'; } }, write: { retryable: false, run: async () => { runs++; } } }, 60_000);
    const past = new Date(Date.now() - 120_000).toISOString();
    for (const [id, type] of [['a', 'read'], ['b', 'write']]) {
      await db2.insertInto('jobs').values({ id: id!, type: type!, project_id: null, payload: '{}', state: 'Running', attempts: 1, lease_owner: 'dead-engine', lease_until: past, progress: null, result: null, error: null, created_at: past, updated_at: past }).execute();
    }
    await runner.drain();
    const jobs = await db2.selectFrom('jobs').select(['id', 'state', 'error']).orderBy('id').execute();
    expect(jobs[0]).toMatchObject({ id: 'a', state: 'Succeeded' });
    expect(jobs[1]).toMatchObject({ id: 'b', state: 'Failed' });
    expect(jobs[1]!.error).toContain('Review');
    expect(runs).toBe(1);
  });

  it('shows JobFailure messages and hides unexpected errors', async () => {
    const db2 = openDatabase(':memory:'); await migrate(db2);
    const runner = new JobRunner(db2, { known: { retryable: false, run: async () => { throw new JobFailure('Shown to the user'); } }, bug: { retryable: false, run: async () => { throw new Error('/secret/path stack'); } } }, 60_000);
    await runner.stop();   // keep enqueue from running jobs in the background
    await runner.enqueue('known', {}); await runner.enqueue('bug', {});
    (runner as unknown as { stopped: boolean }).stopped = false;
    await runner.drain();
    const errors = (await db2.selectFrom('jobs').select('error').orderBy('created_at').execute()).map(j => j.error);
    expect(errors).toContain('Shown to the user');
    expect(errors.join()).not.toContain('/secret/path');
  });
});

describe('migrations', () => {
  it('upgrades a 1.0 database with snapshots', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mig-')), 'studio.db');
    const db1 = openDatabase(file);
    await new Migrator({ db: db1, provider }).migrateTo('001_initial');
    const now = new Date().toISOString();
    await db1.insertInto('projects').values({ id: 'p', name: 'p', description: '', source_cluster_id: null, target_cluster_id: null, settings: '{}', created_at: now, updated_at: now }).execute();
    await (db1 as any).insertInto('clusters').values({ id: 'c', context_name: 'ctx', role: 'target', observed_uid: 'u', last_seen_at: null, created_at: now }).execute();
    await db1.insertInto('blobs').values({ hash: 'h', size: 0, compressed: Buffer.alloc(0), created_at: now }).execute();
    await (db1 as any).insertInto('snapshots').values({ id: 's', project_id: 'p', cluster_id: 'c', blob_hash: 'h', collected_at: now, coverage: '{}' }).execute();
    expect(await migrate(db1)).toEqual(['002_inventory', '003_pilots', '004_platform', '005_storage', '006_copies', '007_groups', '008_group_actions', '009_copy_verification', '010_cutovers', '011_group_archive', '012_group_syncs', '013_rehearsals']);
    const s = await db1.selectFrom('snapshots').selectAll().executeTakeFirstOrThrow();
    expect(s).toMatchObject({ id: 's', side: 'target', origin: 'collected', cluster_id: 'c' });
    await db1.destroy();
  });
});

describe('review fixes', () => {
  it('stores imports sanitised: no Secret data, env values or last-applied annotations', async () => {
    await setup();
    const pid = await project();
    const inventory = { kind: 'List', sourceVersion: 'v1.30', collection: {}, items: [
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'app', annotations: { 'kubectl.kubernetes.io/last-applied-configuration': 'LAST_APPLIED_SECRET' } }, spec: { selector: { matchLabels: { a: 'b' } }, template: { metadata: { labels: { a: 'b' } }, spec: { containers: [{ name: 'c', image: 'x', env: [{ name: 'P', value: 'PLAINTEXT_ENV_SECRET' }] }] } } } },
      { apiVersion: 'v1', kind: 'Secret', metadata: { name: 's', namespace: 'app' }, data: { password: 'U0VDUkVUX0RBVEE=' }, stringData: { token: 'STRING_DATA_SECRET' } },
      { apiVersion: 'helm.toolkit.fluxcd.io/v2', kind: 'HelmRelease', metadata: { name: 'h', namespace: 'app' }, spec: { values: { pw: 'HELM_VALUES_SECRET' } } }] };
    expect((await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory })).statusCode).toBe(201);
    const stored = (await db.selectFrom('blobs').select('compressed').execute()).map(b => zlib.gunzipSync(b.compressed).toString()).join();
    for (const secret of ['LAST_APPLIED_SECRET', 'PLAINTEXT_ENV_SECRET', 'U0VDUkVUX0RBVEE=', 'STRING_DATA_SECRET', 'HELM_VALUES_SECRET']) expect(stored, secret).not.toContain(secret);
  });

  it('accepts a bare array or nested Lists and counts the real resources', async () => {
    await setup();
    const pid = await project();
    const d = (name: string) => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace: 'app' }, spec: { selector: { matchLabels: { a: name } }, template: { metadata: { labels: { a: name } }, spec: { containers: [{ name: 'c', image: 'x' }] } } } });
    const res = await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: [{ kind: 'DeploymentList', items: [d('a'), d('b')] }, d('c')] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().resources).toBe(3);
  });

  it('the newest stored snapshot is the latest, whatever time the file claims', async () => {
    await setup();
    const pid = await project();
    const demo = JSON.parse(fs.readFileSync(path.resolve('../dist/demo.json'), 'utf8'));
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: { ...demo, collection: { collectedAt: '2099-01-01T00:00:00Z' } } });
    const old = { ...demo, items: demo.items.filter((r: { kind: string; metadata: { name: string } }) => r.metadata.name !== 'inference'), collection: { collectedAt: '2020-01-01T00:00:00Z' } };
    const second = (await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: old })).json().id;
    const list = (await call('GET', `/api/projects/${pid}/workloads`)).json();
    expect(list.snapshotId).toBe(second);
    expect(list.items.find((w: { resource: string }) => w.resource === 'analytics/Deployment/inference').state).toBe('NotInLatestSnapshot');
    const snaps = (await call('GET', `/api/projects/${pid}/snapshots`)).json().items;
    expect(snaps[0].id).toBe(second);
    expect(snaps[1].collectedAt.startsWith('2099')).toBe(false);   // implausible future time replaced
  });

  it('retires a cluster that has snapshots so its context can be registered again', async () => {
    await setup();
    const pid = await project();
    const src = (await register('lab-source', 'source')).json().id;
    await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src });
    expect((await waitForJob((await call('POST', `/api/projects/${pid}/collect`, { side: 'source' })).json().jobId)).state).toBe('Succeeded');
    fs.writeFileSync(path.join(kubeDir, 'lab-source.uid'), '99999999-9999-9999-9999-999999999999');   // cluster rebuilt
    expect((await call('DELETE', `/api/clusters/${src}`)).statusCode).toBe(204);
    expect((await call('GET', `/api/projects/${pid}`)).json().sourceClusterId).toBeNull();
    const again = await register('lab-source', 'source');
    expect(again.statusCode).toBe(201);
    expect(again.json().clusterUid).toBe('99999999-9999-9999-9999-999999999999');
    expect((await call('GET', '/api/clusters')).json().items).toHaveLength(1);
    expect((await call('GET', `/api/projects/${pid}/snapshots`)).json().items[0].context).toMatch(/^lab-source#retired-/);
  });

  it('does not store a collection that cannot be tied to the cluster', async () => {
    await setup();
    const pid = await project();
    const src = (await register('lab-source', 'source')).json().id;
    await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src });
    fs.writeFileSync(path.join(kubeDir, 'hide-namespaces'), '1');
    const job = await waitForJob((await call('POST', `/api/projects/${pid}/collect`, { side: 'source' })).json().jobId);
    expect(job.state).toBe('Failed');
    expect(job.error).toContain('kube-system');
  });

  it('reads a colon-separated KUBECONFIG', async () => {
    const extra = path.join(kubeDir, 'missing-first');
    process.env.KUBECONFIG = `${extra}${path.delimiter}${path.join(kubeDir, 'config')}`;
    await setup();
    expect((await call('GET', '/api/kube/contexts')).statusCode).toBe(200);
  });
});

describe('migration 002', () => {
  it('is atomic and handles duplicate context names from 1.0', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mig2-')), 'studio.db');
    const db1 = openDatabase(file);
    await new Migrator({ db: db1, provider }).migrateTo('001_initial');
    const now = new Date().toISOString();
    for (const id of ['c1', 'c2']) await (db1 as any).insertInto('clusters').values({ id, context_name: 'same', role: 'source', observed_uid: id, last_seen_at: null, created_at: now }).execute();
    expect(await migrate(db1)).toEqual(['002_inventory', '003_pilots', '004_platform', '005_storage', '006_copies', '007_groups', '008_group_actions', '009_copy_verification', '010_cutovers', '011_group_archive', '012_group_syncs', '013_rehearsals']);
    const rows = await db1.selectFrom('clusters').select(['id', 'context_name', 'retired_at']).orderBy('id').execute();
    expect(rows[0]).toMatchObject({ id: 'c1', context_name: 'same', retired_at: null });
    expect(rows[1]!.context_name).toMatch(/^same#retired-/);
    await db1.destroy();
  });

  it('leaves the 1.0 schema intact if the step fails', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mig3-')), 'studio.db');
    const db1 = openDatabase(file);
    await new Migrator({ db: db1, provider }).migrateTo('001_initial');
    await sql`create table jobs_progress_blocker (x)`.execute(db1);
    await sql`alter table jobs add column progress text`.execute(db1);   // makes 002 fail late
    await expect(migrate(db1)).rejects.toThrow();
    const cols = (await sql<{ name: string }>`pragma table_info(clusters)`.execute(db1)).rows.map(r => r.name);
    expect(cols).not.toContain('name');   // earlier changes rolled back
    await sql`alter table jobs drop column progress`.execute(db1);
    expect(await migrate(db1)).toEqual(['002_inventory', '003_pilots', '004_platform', '005_storage', '006_copies', '007_groups', '008_group_actions', '009_copy_verification', '010_cutovers', '011_group_archive', '012_group_syncs', '013_rehearsals']);   // and the step can be retried
    await db1.destroy();
  });
});

describe('source profile', () => {
  const dep = (namespace: string, name: string, image = 'quay.io/acme/' + name + ':1') => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace }, spec: { selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { containers: [{ name, image }] } } } });

  it('names the source platform and lists what will not carry over, without storing inline keys', async () => {
    await setup();
    const pid = await project();
    expect((await call('GET', `/api/projects/${pid}/source-profile`)).json()).toEqual({ snapshotId: null });
    const openshift = { kind: 'List', sourceVersion: 'v1.27.6+f67aeb3', collection: { apiVersions: ['v1', 'route.openshift.io/v1'] }, items: [
      { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'shop' } }, dep('shop', 'web'), dep('openshift-monitoring', 'prometheus'),
      { apiVersion: 'route.openshift.io/v1', kind: 'Route', metadata: { name: 'web', namespace: 'shop' }, spec: { host: 'shop.example.com', to: { kind: 'Service', name: 'web' }, tls: { termination: 'edge', key: 'ROUTE_PRIVATE_KEY', certificate: 'ROUTE_CERTIFICATE' } } },
      { apiVersion: 'apps.openshift.io/v1', kind: 'DeploymentConfig', metadata: { name: 'legacy', namespace: 'shop' }, spec: { replicas: 1, template: { spec: { containers: [{ name: 'c', image: 'quay.io/acme/legacy:1' }] } } } },
    ] };
    const stored = await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: openshift });
    expect(stored.statusCode, stored.body).toBe(201);
    const res = await call('GET', `/api/projects/${pid}/source-profile`);
    expect(res.statusCode, res.body).toBe(200);
    const profile = res.json();
    expect(profile).toMatchObject({ snapshotId: stored.json().id, platform: { id: 'openshift', confidence: 'high' }, summary: { blockers: 2 } });
    const route = profile.groups.find((g: { key: string }) => g.key === 'ocp-route');
    expect(route).toMatchObject({ severity: 'Blocker', count: 1, namespaces: ['shop'] });
    expect(route.resources[0]).toEqual({ resource: 'shop/Route/web', detail: 'host shop.example.com · TLS edge · its own certificate' });
    expect(profile.groups.map((g: { key: string }) => g.key)).toContain('ocp-deploymentconfig');
    expect(res.body).not.toContain('ROUTE_PRIVATE_KEY');
    expect(res.body).not.toContain('ROUTE_CERTIFICATE');
    // OpenShift's own namespaces are platform add-ons, not applications.
    const items = (await call('GET', `/api/projects/${pid}/workloads`)).json().items as { resource: string; platform: string | null }[];
    expect(items.find(w => w.resource === 'openshift-monitoring/Deployment/prometheus')?.platform).toContain('OpenShift platform namespace');
    expect(items.find(w => w.resource === 'shop/Deployment/web')?.platform).toBeNull();
    expect((await call('GET', '/api/projects/nope/source-profile')).statusCode).toBe(404);

    // A VKS source has nothing platform-specific to replace.
    const vks = { kind: 'List', sourceVersion: 'v1.33.1+vmware.1', items: [{ apiVersion: 'v1', kind: 'Node', metadata: { name: 'n1', labels: { 'run.tanzu.vmware.com/tkr': 'v1.33.1' } }, spec: { providerID: 'vsphere://4210' } }, dep('shop', 'web')] };
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: vks });
    expect((await call('GET', `/api/projects/${pid}/source-profile`)).json()).toMatchObject({ platform: { id: 'vks', confidence: 'high' }, summary: { findings: 0 }, groups: [] });
  });
});

describe('platform add-ons', () => {
  const dep = (namespace: string, name: string, meta: object = {}) => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace, ...meta }, spec: { selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { containers: [{ name, image: 'example.net/' + name + ':1' }] } } } });
  const estate = { kind: 'List', items: [
    dep('shop', 'web'), dep('cert-manager', 'cert-manager'), dep('istio-system', 'istiod'), dep('vmware-system-csi', 'csi-controller'),
    dep('tanzu-system-monitoring', 'kube-state-metrics'), dep('pinniped-concierge', 'pinniped-concierge'), dep('velero', 'velero'),
    dep('monitoring', 'telegraf', { labels: { 'kapp.k14s.io/app': '1700000000' } }), dep('vks-fleet-test', 'headlamp'),
    { ...dep('', 'package-agent', { labels: { 'kapp.k14s.io/app': '1' } }), metadata: { name: 'package-agent', labels: { 'kapp.k14s.io/app': '1' } } },
  ] };

  it('tags platform add-ons with a reason, and the operator can override either way', async () => {
    await setup();
    const pid = await project();
    expect((await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: estate })).statusCode).toBe(201);
    const items = (await call('GET', `/api/projects/${pid}/workloads`)).json().items as { id: string; resource: string; platform: string | null }[];
    const by = (r: string) => items.find(w => w.resource === r)!;
    expect(items.filter(w => !w.platform).map(w => w.resource).sort()).toEqual(['shop/Deployment/web', 'vks-fleet-test/Deployment/headlamp']);
    expect(by('cert-manager/Deployment/cert-manager').platform).toContain('cert-manager');
    expect(by('monitoring/Deployment/telegraf').platform).toContain('Carvel');
    expect(by('istio-system/Deployment/istiod').platform).toContain('Istio');
    expect(items.find(w => w.resource.endsWith('/Deployment/package-agent'))?.platform, JSON.stringify(items.map(w => w.resource))).toContain('Carvel');

    // Override: an add-on treated as an application, and an application marked as platform.
    const velero = by('velero/Deployment/velero'), fleet = by('vks-fleet-test/Deployment/headlamp');
    expect((await call('PUT', `/api/projects/${pid}/workloads/${velero.id}/classification`, { as: 'app' })).json().platform).toBeNull();
    expect((await call('PUT', `/api/projects/${pid}/workloads/${fleet.id}/classification`, { as: 'platform' })).json().platform).toBe('Marked as a platform add-on');
    expect((await call('PUT', `/api/projects/${pid}/workloads/${fleet.id}/classification`, { as: 'bogus' })).statusCode).toBe(400);
    // The override survives the next inventory.
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: estate });
    const again = (await call('GET', `/api/projects/${pid}/workloads`)).json().items as { resource: string; platform: string | null; platformOverride: string | null }[];
    expect(again.find(w => w.resource === 'velero/Deployment/velero')!.platform).toBeNull();
    expect(again.find(w => w.resource === 'vks-fleet-test/Deployment/headlamp')!.platformOverride).toBe('platform');
    const audit = (await call('GET', '/api/audit?limit=20')).json().items.map((a: { action: string }) => a.action);
    expect(audit).toContain('workload.classification');
  });
});
