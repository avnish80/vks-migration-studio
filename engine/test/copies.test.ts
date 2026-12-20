import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DB } from '../src/db/index.js';
import type { JobRunner } from '../src/jobs.js';
import { recoverCopies } from '../src/copy.js';
import { auth, makeApp } from './helpers.js';

const FAKE_KUBECTL = path.resolve('test/fixtures/fake-kubectl.cjs');
const FAKE_PYTHON = path.resolve('test/fixtures/fake-python.cjs');
let app: FastifyInstance; let db: DB; let copyJobs: JobRunner; let dir: string; let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-copy-'));
  fs.writeFileSync(path.join(dir, 'lab-source.uid'), '11111111-1111-1111-1111-111111111111');
  fs.writeFileSync(path.join(dir, 'lab-target.uid'), '22222222-2222-2222-2222-222222222222');
  fs.writeFileSync(path.join(dir, 'config'), 'apiVersion: v1\n');
  fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app', 'lab-target-data-app']));
  Object.assign(process.env, { STUDIO_KUBECTL: FAKE_KUBECTL, STUDIO_PYTHON: FAKE_PYTHON, KUBECONFIG: path.join(dir, 'config') });
});
afterEach(async () => { await app?.close(); process.env = saved; });

const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: auth, ...(payload === undefined ? {} : { payload: payload as object }) });
const scenario = (s: Record<string, unknown>) => fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(s));
const lastRequest = () => JSON.parse(fs.readFileSync(path.join(dir, 'copy-request.json'), 'utf8'));
const CLAIM = 'app/PersistentVolumeClaim/uploads';

const source = { kind: 'List', items: [
  { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'app' } },
  { apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass', metadata: { name: 'nfs' }, provisioner: 'nfs.csi.k8s.io' },
  { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'uploads', namespace: 'app' }, spec: { storageClassName: 'nfs', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '20Gi' } } } },
  { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'app' }, spec: { selector: { matchLabels: { a: 'w' } }, template: { metadata: { labels: { a: 'w' } }, spec: { containers: [{ name: 'c', image: 'r/web:1' }], volumes: [{ name: 'd', persistentVolumeClaim: { claimName: 'uploads' } }] } } } },
  { apiVersion: 'apps/v1', kind: 'StatefulSet', metadata: { name: 'db', namespace: 'app' }, spec: { serviceName: 'db', selector: { matchLabels: { a: 'b' } }, template: { metadata: { labels: { a: 'b' } }, spec: { containers: [{ name: 'c', image: 'r/thing:1' }] } },
    volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { storageClassName: 'nfs', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '5Gi' } } } }] } },
] };
const target = { kind: 'List', items: [{ apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass', metadata: { name: 'vsan' }, provisioner: 'csi.vsphere.vmware.com' }] };

async function project(options: { decide?: boolean; clusters?: boolean } = {}) {
  ({ app, db, copyJobs } = await makeApp());
  const pid = (await call('POST', '/api/projects', { name: 'data' })).json().id;
  if (options.clusters !== false) {
    const src = (await call('POST', '/api/clusters', { contextName: 'lab-source', role: 'source' })).json().id;
    const tgt = (await call('POST', '/api/clusters', { contextName: 'lab-target', role: 'target' })).json().id;
    expect((await call('PATCH', `/api/projects/${pid}/clusters`, { sourceClusterId: src, targetClusterId: tgt })).statusCode).toBe(200);
  }
  await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: source });
  await call('POST', `/api/projects/${pid}/snapshots`, { side: 'target', inventory: target });
  if (options.decide !== false) expect((await call('PUT', `/api/projects/${pid}/storage`, { claimId: CLAIM, decision: { targetClass: 'vsan', strategy: 'Rsync volume copy' } })).statusCode).toBe(200);
  return pid;
}

async function settled(copyId: string) {
  for (let i = 0; i < 200; i++) {
    const c = (await call('GET', `/api/copies/${copyId}`)).json();
    if (!['Seeding', 'Finalizing', 'Verifying'].includes(c.state)) return c;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('copy did not settle');
}

describe('volume copies', () => {
  it('needs clusters, an inventory claim and a recorded direct-copy decision', async () => {
    let pid = await project({ decide: false });
    let res = await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('Rsync volume copy');
    await call('PUT', `/api/projects/${pid}/storage`, { claimId: CLAIM, decision: { strategy: 'Rsync volume copy' } });
    expect((await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM })).json().message).toContain('target StorageClass');
    expect((await call('POST', `/api/projects/${pid}/copies`, { claimId: 'app/PersistentVolumeClaim/nope' })).statusCode).toBe(404);
    expect((await call('POST', `/api/projects/${pid}/copies`, { claimId: 'app/StatefulSet/db/volumeClaimTemplates/data' })).json().message).toContain('copy each of its claims');
    expect((await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM, strategy: 'local' })).statusCode).toBe(400);
    await app.close();
    pid = await project({ clusters: false });
    res = await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('source and target clusters');
  });

  it('seeds, then runs a confirmed final copy, passing the claim identities on', async () => {
    const pid = await project();
    const created = await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM, nonRoot: true, strategy: 'nodeport' });
    expect(created.statusCode, created.body).toBe(201);
    const copy = created.json();
    expect(copy).toMatchObject({ state: 'Ready', namespace: 'app', claim: 'uploads', targetClass: 'vsan', options: { nonRoot: true, strategy: 'nodeport' }, actions: ['seed', 'final', 'discard'] });
    expect(copy.logins).toEqual([
      { side: 'source', context: 'lab-source-data-app', present: true, command: 'scripts/data-kubeconfig.sh lab-source app source' },
      { side: 'target', context: 'lab-target-data-app', present: true, command: 'scripts/data-kubeconfig.sh lab-target app target' }]);
    expect((await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM })).statusCode).toBe(409);   // one open copy per claim

    expect((await call('POST', `/api/copies/${copy.id}/seed`, {})).statusCode).toBe(202);
    let c = await settled(copy.id);
    expect(c).toMatchObject({ state: 'Seeded', detail: null, attempts: 1 });
    expect(c.history[0]).toMatchObject({ n: 1, phase: 'seed', status: 'Passed', live: true, targetCreated: true, seconds: 1.5 });
    expect(c.log.at(-1)).toBe('copied');
    let request = lastRequest();
    expect(request).toMatchObject({ kind: 'VolumeCopyRequest', phase: 'seed', copyId: copy.id, createClass: 'vsan', strategy: 'nodeport', nonRoot: true, expect: {},
      source: { context: 'lab-source-data-app', namespace: 'app', claim: 'uploads', clusterUid: '11111111-1111-1111-1111-111111111111' },
      target: { context: 'lab-target-data-app', namespace: 'app', claim: 'uploads', clusterUid: '22222222-2222-2222-2222-222222222222' } });
    expect(request.operationId).toMatch(/^c[a-f0-9]{12}-1$/);

    // The final copy needs the claim typed and the stop confirmed.
    expect((await call('POST', `/api/copies/${copy.id}/final`, { confirmTarget: 'app/other', writersStopped: true })).statusCode).toBe(400);
    expect((await call('POST', `/api/copies/${copy.id}/final`, { confirmTarget: 'app/uploads' })).statusCode).toBe(400);
    expect((await call('GET', `/api/copies/${copy.id}`)).json().state).toBe('Seeded');
    expect((await call('POST', `/api/copies/${copy.id}/final`, { confirmTarget: 'app/uploads', writersStopped: true })).statusCode).toBe(202);
    c = await settled(copy.id);
    expect(c).toMatchObject({ state: 'Copied', attempts: 2, actions: ['verify'], verification: null });
    request = lastRequest();
    expect(request).toMatchObject({ phase: 'final', expect: { sourceClaimUid: 'src-claim', targetClaimUid: 'tgt-claim' } });
    expect(request.operationId).toMatch(/-2$/);
    expect((await call('POST', `/api/copies/${copy.id}/seed`, {})).statusCode).toBe(409);
    expect((await call('GET', `/api/projects/${pid}/copies`)).json().items).toHaveLength(1);

    // Comparing source and target records what it found and leaves the copy where it stands.
    expect(c.actions).toEqual(['verify']);
    expect((await call('POST', `/api/copies/${copy.id}/verify`, {})).statusCode).toBe(202);
    c = await settled(copy.id);
    expect(c).toMatchObject({ state: 'Copied', detail: null, attempts: 3, verification: { status: 'Passed', contentMatches: true, ownershipMatches: true } });
    expect(c.history[0]).toMatchObject({ phase: 'verify', status: 'Passed' });
    scenario({ verify: 'Failed' });
    await call('POST', `/api/copies/${copy.id}/verify`, {});
    c = await settled(copy.id);
    expect(c.state).toBe('Copied');
    expect(c.verification).toMatchObject({ status: 'Failed', contentMatches: false });
    expect(c.detail).toContain('does not match the source');
    scenario({});
    const audit = (await call('GET', '/api/audit?limit=50')).json().items.map((a: { action: string }) => a.action).filter((a: string) => a.startsWith('copy.'));
    expect([...new Set(audit)].sort()).toEqual(['copy.created', 'copy.final.passed', 'copy.final.requested', 'copy.seed.passed', 'copy.seed.requested', 'copy.verify.failed', 'copy.verify.passed', 'copy.verify.requested']);
    // A finished copy frees the claim for a new one.
    expect((await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM })).statusCode).toBe(201);
  });

  it('returns to rest after a refusal, records failures, and can be discarded', async () => {
    const pid = await project();
    const id = (await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM })).json().id;
    scenario({ copy: ['Passed', 'Refused', 'Failed', 'Crash'] });
    await call('POST', `/api/copies/${id}/seed`, {});
    expect((await settled(id)).state).toBe('Seeded');
    await call('POST', `/api/copies/${id}/final`, { confirmTarget: 'app/uploads', writersStopped: true });
    let c = await settled(id);
    expect(c).toMatchObject({ state: 'Seeded', detail: 'Pods on the source still use the claim: web-0.' });   // refused: nothing ran
    expect(c.history[0]).toMatchObject({ phase: 'final', status: 'Refused' });
    await call('POST', `/api/copies/${id}/final`, { confirmTarget: 'app/uploads', writersStopped: true });
    c = await settled(id);
    expect(c).toMatchObject({ state: 'FinalFailed', detail: 'pv-migrate reported a failure. See the log.', actions: ['seed', 'final', 'verify', 'discard'] });
    await call('POST', `/api/copies/${id}/seed`, {});
    c = await settled(id);
    expect(c.state).toBe('SeedFailed');
    expect(c.detail).toContain('without a result');
    expect((await call('POST', `/api/copies/${id}/discard`)).json().state).toBe('Discarded');
    expect((await call('GET', `/api/projects/${pid}/copies`)).json().items).toHaveLength(0);
    expect((await call('POST', `/api/copies/${id}/discard`)).statusCode).toBe(409);
    expect((await call('GET', '/api/copies/nope')).statusCode).toBe(404);
  });

  it('passes the Pod Security choice on and shows a failed restore', async () => {
    const pid = await project();
    expect((await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM, nonRoot: true, relaxPodSecurity: true })).statusCode).toBe(400);
    const id = (await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM, relaxPodSecurity: true })).json().id;
    scenario({ copy: ['Passed', 'Warn'] });
    await call('POST', `/api/copies/${id}/seed`, {});
    let c = await settled(id);
    expect(c).toMatchObject({ state: 'Seeded', detail: null, options: { nonRoot: false, relaxPodSecurity: true } });
    expect(c.history[0].podSecurity).toEqual([{ side: 'target', namespace: 'app', from: 'restricted', to: 'baseline', restored: true }]);
    expect(lastRequest()).toMatchObject({ relaxPodSecurity: true, nonRoot: false });
    // A copy that passed but could not put Pod Security back says so.
    await call('POST', `/api/copies/${id}/final`, { confirmTarget: 'app/uploads', writersStopped: true });
    c = await settled(id);
    expect(c).toMatchObject({ state: 'Copied', detail: 'Pod Security was not put back on app (target).' });
  });

  it('runs copies for a whole group, and starts the final copy only when every claim passes its checks', async () => {
    const pid = await project();
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web', 'app/StatefulSet/db'] })).json().id;
    const group = async () => (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    const action = async () => { for (let i = 0; i < 200; i++) { const g = await group(); if (g.lastAction.state !== 'Running') return g.lastAction; await new Promise(r => setTimeout(r, 25)); } throw new Error('action did not finish'); };
    expect((await group()).volumes.items.map((v: { id: string }) => v.id)).toEqual([CLAIM]);

    expect((await call('POST', `/api/groups/${gid}/copies/prepare`, { nonRoot: true, relaxPodSecurity: true })).statusCode).toBe(400);
    const prepared = (await call('POST', `/api/groups/${gid}/copies/prepare`, { relaxPodSecurity: true })).json();
    expect(prepared.items).toEqual([{ claimId: CLAIM, namespace: 'app', claim: 'uploads', outcome: 'created', message: null }]);
    expect((await call('POST', `/api/groups/${gid}/copies/prepare`, {})).json().items[0]).toMatchObject({ outcome: 'skipped', message: 'Already has a copy.' });
    const copyId = (await call('GET', `/api/projects/${pid}/copies`)).json().items[0].id;
    expect((await call('GET', `/api/copies/${copyId}`)).json().options).toMatchObject({ relaxPodSecurity: true });

    const seeded = await call('POST', `/api/groups/${gid}/copies/seed`);
    expect(seeded.statusCode).toBe(202);
    expect(seeded.json().items[0]).toMatchObject({ outcome: 'started' });
    expect((await settled(copyId)).state).toBe('Seeded');
    expect((await group()).volumes.copies).toEqual({ Seeded: 1 });

    // The final copy needs the group name and the stop confirmed, and every claim's checks to pass.
    expect((await call('POST', `/api/groups/${gid}/copies/final`, { confirmGroup: 'other', writersStopped: true })).statusCode).toBe(400);
    expect((await call('POST', `/api/groups/${gid}/copies/final`, { confirmGroup: 'shop' })).statusCode).toBe(400);
    scenario({ preflight: { uploads: 'Refused' } });
    expect((await call('POST', `/api/groups/${gid}/copies/final`, { confirmGroup: 'shop', writersStopped: true })).statusCode).toBe(202);
    let last = await action();
    expect(last).toMatchObject({ kind: 'final', state: 'Refused', note: 'Nothing was started: every claim must pass its checks first.' });
    expect(last.items[0]).toMatchObject({ outcome: 'refused', message: 'Pods on the source still use the claim: web-0.' });
    expect((await call('GET', `/api/copies/${copyId}`)).json()).toMatchObject({ state: 'Seeded', attempts: 1 });

    scenario({});
    await call('POST', `/api/groups/${gid}/copies/final`, { confirmGroup: 'shop', writersStopped: true });
    last = await action();
    expect(last).toMatchObject({ kind: 'final', state: 'Done' });
    expect(last.items[0]).toMatchObject({ outcome: 'started' });
    expect((await settled(copyId)).state).toBe('Copied');
    expect(lastRequest()).toMatchObject({ phase: 'final', relaxPodSecurity: true });
    expect((await call('POST', '/api/groups/nope/copies/seed')).statusCode).toBe(404);
  });

  it('moves a group with Velero once every claim has the Velero decision and both logins exist', async () => {
    const pid = await project();
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web'] })).json().id;
    const group = async () => (await call('GET', `/api/projects/${pid}/groups`)).json();
    const action = async () => { for (let i = 0; i < 200; i++) { const a = (await group()).items[0].lastAction; if (a.state !== 'Running') return a; await new Promise(r => setTimeout(r, 25)); } throw new Error('action did not finish'); };
    const go = (body: object = { confirmGroup: 'shop', writersStopped: true }) => call('POST', `/api/groups/${gid}/velero`, body);

    expect((await go({ confirmGroup: 'shop' })).statusCode).toBe(400);
    expect((await go({ confirmGroup: 'x', writersStopped: true })).statusCode).toBe(400);
    let res = await go();   // the claim's decision is still a direct copy
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('Not set for: app/uploads');
    await call('PUT', `/api/projects/${pid}/storage`, { claimId: CLAIM, decision: { targetClass: 'vsan', strategy: 'Velero/Kopia backup and restore' } });
    res = await go();
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('scripts/velero-kubeconfig.sh lab-source source and scripts/velero-kubeconfig.sh lab-target target');
    expect((await group()).veleroLogins.map((l: { present: boolean }) => l.present)).toEqual([false, false]);
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app', 'lab-target-data-app', 'lab-source-velero', 'lab-target-velero']));

    scenario({ velero: 'Refused' });
    expect((await go()).statusCode).toBe(202);
    let last = await action();
    expect(last).toMatchObject({ kind: 'velero', state: 'Refused' });
    expect(last.note).toContain('Pods in namespace app on the source still use the claims');
    expect((await call('GET', `/api/projects/${pid}/copies`)).json().items).toHaveLength(0);

    scenario({});
    expect((await go()).statusCode).toBe(202);
    last = await action();
    expect(last).toMatchObject({ kind: 'velero', state: 'Done' });
    expect(last.items).toEqual([{ claimId: CLAIM, namespace: 'app', claim: 'uploads', outcome: 'restored', message: null }]);
    const request = JSON.parse(fs.readFileSync(path.join(dir, 'velero-request.json'), 'utf8'));
    expect(request).toMatchObject({ kind: 'VeleroMoveRequest', claims: [{ namespace: 'app', name: 'uploads', targetClass: 'vsan' }],
      source: { context: 'lab-source-velero', clusterUid: '11111111-1111-1111-1111-111111111111', veleroNamespace: 'velero' }, target: { context: 'lab-target-velero', veleroNamespace: 'velero' } });
    expect(request.name).toMatch(/^studio-[a-f0-9]{8}-2$/);   // the second attempt has its own backup name
    // The moved claim has a finished copy record, so it can be compared like any other copy.
    const copies = (await call('GET', `/api/projects/${pid}/copies`)).json().items;
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ state: 'Copied', claimId: CLAIM, targetClass: 'vsan', actions: ['verify'], options: { method: 'velero' } });

    scenario({ velero: 'Failed' });
    await go();
    last = await action();
    expect(last).toMatchObject({ state: 'Failed' });
    expect(last.items[0]).toMatchObject({ outcome: 'failed', message: 'Not restored on the target.' });
  });

  it('refuses to start without both data logins and says how to create them', async () => {
    const pid = await project();
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app']));
    const copy = (await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM })).json();
    expect(copy.logins[1]).toMatchObject({ side: 'target', present: false });
    const res = await call('POST', `/api/copies/${copy.id}/seed`, {});
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('scripts/data-kubeconfig.sh lab-target app target');
    expect((await call('GET', `/api/copies/${copy.id}`)).json()).toMatchObject({ state: 'Ready', attempts: 0 });
  });

  it('marks copies that were running at a restart as failed', async () => {
    const pid = await project();
    const id = (await call('POST', `/api/projects/${pid}/copies`, { claimId: CLAIM })).json().id;
    await copyJobs.stop();   // the job stays queued: nothing runs it
    await call('POST', `/api/copies/${id}/seed`, {});
    expect(await recoverCopies(db)).toBe(0);   // still queued: it will run
    await db.updateTable('jobs').set({ state: 'Running' }).where('type', '=', 'copy').execute();
    expect(await recoverCopies(db)).toBe(1);
    const c = (await call('GET', `/api/copies/${id}`)).json();
    expect(c.state).toBe('SeedFailed');
    expect(c.detail).toContain('engine stopped');
    expect(c.history[0].status).toBe('Failed');
  });
});
