import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DB } from '../src/db/index.js';
import type { JobRunner } from '../src/jobs.js';
import type { Config } from '../src/config.js';
import { logEnd, recoverCopies } from '../src/copy.js';
import { MAX_FAILURES, passState, slowPass, syncTick } from '../src/sync.js';
import { auth, makeApp } from './helpers.js';

const FAKE_KUBECTL = path.resolve('test/fixtures/fake-kubectl.cjs');
const FAKE_PYTHON = path.resolve('test/fixtures/fake-python.cjs');
let app: FastifyInstance; let db: DB; let copyJobs: JobRunner; let config: Config; let dir: string; let saved: NodeJS.ProcessEnv;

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

const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, headers: auth, ...(payload === undefined ? {} : { payload: payload as object }) });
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
  ({ app, db, copyJobs, config } = await makeApp());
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

  it('cuts a group over step by step: capture, stopped, data, bring up, check, traffic', async () => {
    const pid = await project();
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web'] })).json().id;
    const view = async () => (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    const action = async () => { for (let i = 0; i < 200; i++) { const a = (await view()).lastAction; if (a.state !== 'Running') return a; await new Promise(r => setTimeout(r, 25)); } throw new Error('action did not finish'); };
    const step = (name: string, body?: object) => call('POST', `/api/groups/${gid}/cutover/${name}`, body);
    const statuses = async () => Object.fromEntries((await view()).cutover.steps.map((x: { key: string; status: string }) => [x.key, x.status]));
    const request = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, `cutover-${name}-request.json`), 'utf8'));

    expect((await view()).cutover).toBeNull();
    expect((await step('capture')).json().message).toContain('Begin a cutover');
    // A cutover moves whole namespaces: the group must hold every application workload of its namespace.
    let res = await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('workloads that are not in this group: app/StatefulSet/db');
    await call('PUT', `/api/groups/${gid}`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web', 'app/StatefulSet/db'] });
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'other' })).statusCode).toBe(400);
    // A pilot still on the target holds the names the cutover brings up: clean it up first.
    const piloted = await db.selectFrom('workloads').select('id').where('project_id', '=', pid).where('resource_id', '=', 'app/Deployment/web').executeTakeFirstOrThrow();
    const blob = await db.selectFrom('blobs').select('hash').executeTakeFirstOrThrow();
    const at = new Date().toISOString();
    await db.insertInto('plans').values({ id: 'pl-guard', workload_id: piloted.id, project_id: pid, input_hash: 'h', blob_hash: blob.hash, created_at: at } as never).execute();
    await db.insertInto('runs').values({ id: 'run-guard', plan_id: 'pl-guard', workload_id: piloted.id, project_id: pid, run_label: 'run-guard', state: 'CleanupPending', created_at: at, updated_at: at } as never).execute();
    res = await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('A pilot of app/Deployment/web (clean-up still finishing) is still on the target');
    await db.updateTable('runs').set({ state: 'Cleaned' }).where('id', '=', 'run-guard').execute();
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' })).statusCode).toBe(201);
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' })).statusCode).toBe(409);
    expect(await statuses()).toEqual({ capture: 'ready', frozen: 'blocked', data: 'blocked', bringup: 'blocked', check: 'blocked', complete: 'blocked' });
    // The commands to stop the source are shown until it is checked as stopped; the engine never runs them.
    expect((await view()).cutover.stop).toEqual(['kubectl --context lab-source -n app scale deployment/web --replicas=0', 'kubectl --context lab-source -n app scale statefulset/db --replicas=0', 'kubectl --context lab-source -n app get pods   # repeat until none is left; finished Job Pods may stay']);
    expect((await view()).pilotsPassed).toBe(0);
    expect((await view()).cutover).toMatchObject({ state: 'Open', source: 'velero', next: 'capture', rollback: [], addresses: [] });

    // Steps are taken in order, and need the Velero login on both clusters.
    expect((await step('frozen')).json().message).toContain('Capture the objects first');
    res = await step('capture');
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('scripts/velero-kubeconfig.sh lab-source source and scripts/velero-kubeconfig.sh lab-target target');
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app', 'lab-target-data-app', 'lab-source-velero', 'lab-target-velero']));
    scenario({ cutover: { capture: 'Refused' } });
    expect((await step('capture')).statusCode).toBe(202);
    expect(await action()).toMatchObject({ kind: 'cutover-capture', state: 'Refused', note: 'The target has no backup location for the source\'s backups.' });
    expect((await statuses()).capture).toBe('ready');
    scenario({});
    await step('capture');
    expect(await action()).toMatchObject({ kind: 'cutover-capture', state: 'Done' });
    const captured = request('capture');
    expect(captured).toMatchObject({ kind: 'CutoverRequest', attempt: 1, namespaces: ['app'], claims: [{ namespace: 'app', name: 'uploads' }],
      source: { context: 'lab-source-velero', clusterUid: '11111111-1111-1111-1111-111111111111', veleroNamespace: 'velero' }, target: { context: 'lab-target-velero' },
      workloads: [{ namespace: 'app', kind: 'Deployment', name: 'web' }, { namespace: 'app', kind: 'StatefulSet', name: 'db' }] });
    expect(captured.name).toMatch(/^studio-cut-[0-9a-f]{8}-[0-9a-f]{4}-2$/);   // the refused try used the first name
    let cutover = (await view()).cutover;
    expect(cutover.steps[0]).toMatchObject({ key: 'capture', status: 'done', detail: `Backup ${captured.name}-objects, 17 objects` });
    expect(cutover.next).toBe('frozen');

    // The engine does not stop the application; it says what still runs.
    scenario({ cutover: { frozen: 'Refused' } });
    await step('frozen');
    expect(await action()).toMatchObject({ kind: 'cutover-frozen', state: 'Refused', note: '2 Pods still run on the source: app/web-1, app/web-2.' });
    scenario({});
    await step('frozen');
    expect(await action()).toMatchObject({ kind: 'cutover-frozen', state: 'Done' });
    // The target is not brought up before the volumes have moved.
    expect((await step('bringup')).json().message).toContain('Move the group\'s volumes first');
    expect((await statuses()).data).toBe('blocked');
    await call('PUT', `/api/projects/${pid}/storage`, { claimId: CLAIM, decision: { targetClass: 'vsan', strategy: 'Velero/Kopia backup and restore' } });
    expect((await call('POST', `/api/groups/${gid}/velero`, { confirmGroup: 'shop', writersStopped: true })).statusCode).toBe(202);
    expect(await action()).toMatchObject({ kind: 'velero', state: 'Done' });
    expect(await statuses()).toMatchObject({ data: 'done', bringup: 'ready', check: 'blocked' });
    expect((await step('check')).json().message).toContain('Bring the target up first');
    expect((await step('deployed', { confirmGroup: 'shop' })).json().message).toContain('the engine brings the target up');

    // A restore that did not complete has touched the target: it can be tried again or rolled back, not abandoned.
    scenario({ cutover: { bringup: 'Failed' } });
    await step('bringup');
    expect(await action()).toMatchObject({ kind: 'cutover-bringup', state: 'Failed' });
    cutover = (await view()).cutover;
    expect(cutover.steps.find((x: { key: string }) => x.key === 'bringup').status).toBe('ready');
    expect(cutover.rollback).toEqual([`kubectl --context lab-target -n app delete deployments,statefulsets,daemonsets,cronjobs -l velero.io/restore-name=${captured.name}-up-1`,
      'kubectl --context lab-source -n app scale deployment/web --replicas=2', 'kubectl --context lab-source -n app scale statefulset/db --replicas=2']);
    expect((await step('abandon', { confirmGroup: 'shop' })).json().message).toContain('Roll back instead');
    scenario({});
    await step('bringup');
    expect(await action()).toMatchObject({ kind: 'cutover-bringup', state: 'Done' });
    expect(request('bringup')).toMatchObject({ name: captured.name, attempt: 2 });
    cutover = (await view()).cutover;
    expect(cutover.steps.find((x: { key: string }) => x.key === 'bringup')).toMatchObject({ status: 'done', detail: `Restore ${captured.name}-up-2, 1 warnings` });
    expect(cutover.rollback).toHaveLength(4);   // both restores, then the source's replicas
    expect((await step('capture')).json().message).toContain('already been brought up');

    // Traffic is the operator's to switch, after the target is ready.
    expect((await step('complete', { confirmGroup: 'shop', trafficSwitched: true })).json().message).toContain('Check the target');
    scenario({ cutover: { check: 'Refused' } });
    await step('check');
    expect(await action()).toMatchObject({ kind: 'cutover-check', state: 'Refused', note: 'Not ready yet on the target: app/Deployment/web (0 of 1 ready).' });
    scenario({});
    await step('check');
    expect(await action()).toMatchObject({ kind: 'cutover-check', state: 'Done' });
    cutover = (await view()).cutover;
    expect(cutover.addresses).toEqual([{ namespace: 'app', kind: 'Service', name: 'web', hosts: [], addresses: ['192.0.2.50'], ports: [443] }]);
    expect(cutover.next).toBe('complete');
    expect((await step('complete', { confirmGroup: 'shop' })).statusCode).toBe(400);
    expect((await step('complete', { confirmGroup: 'x', trafficSwitched: true })).statusCode).toBe(400);
    expect((await step('complete', { confirmGroup: 'shop', trafficSwitched: true })).statusCode).toBe(200);
    cutover = (await view()).cutover;
    expect(cutover).toMatchObject({ state: 'Completed', next: null });
    expect(cutover.steps.at(-1)).toMatchObject({ key: 'complete', status: 'done' });
    expect((await step('check')).statusCode).toBe(409);

    // Deployed by the operator (GitOps): nothing is captured or restored by the engine, which only checks; a rollback is recorded.
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'gitops' })).statusCode).toBe(201);
    expect((await view()).cutover.steps.map((x: { key: string }) => x.key)).toEqual(['frozen', 'data', 'bringup', 'check', 'complete']);
    expect((await step('capture')).json().message).toContain('only captured when the target is brought up with Velero');
    expect((await step('deployed', { confirmGroup: 'shop' })).json().message).toContain('Stop the application on the source');
    expect((await step('abandon', { confirmGroup: 'shop' })).statusCode).toBe(200);
    expect((await view()).cutover.state).toBe('Abandoned');
    // Giving up a second cutover does not free the target: the first one completed, and the application writes there.
    expect((await call('POST', `/api/groups/${gid}/velero`, { confirmGroup: 'shop', writersStopped: true })).json().message).toContain('was cut over');
    await call('POST', `/api/groups/${gid}/cutover`, { source: 'gitops' });
    // A group with an open cutover can be neither deleted nor archived.
    const refusedDelete = await call('DELETE', `/api/groups/${gid}`);
    expect(refusedDelete.statusCode).toBe(409);
    expect(refusedDelete.json().message).toContain('A cutover of this group is open.');
    expect((await call('POST', `/api/groups/${gid}/archive`)).statusCode).toBe(409);
    expect((await view()).history.length).toBeGreaterThan(1);
    expect((await view()).history[0]).toHaveProperty('kind');
    await step('frozen');
    expect(await action()).toMatchObject({ kind: 'cutover-frozen', state: 'Done' });
    expect((await step('bringup')).json().message).toContain('you deploy the application on the target yourself');
    expect((await step('deployed', { confirmGroup: 'nope' })).statusCode).toBe(400);
    // The data moved for the first cutover is out of date by now: it has to be moved again.
    expect((await step('deployed', { confirmGroup: 'shop' })).json().message).toContain('Move the group\'s volumes first');
    expect((await call('POST', `/api/groups/${gid}/velero`, { confirmGroup: 'shop', writersStopped: true })).statusCode).toBe(202);
    expect(await action()).toMatchObject({ kind: 'velero', state: 'Done' });
    expect((await step('deployed', { confirmGroup: 'shop' })).statusCode).toBe(200);
    await step('check');
    expect(await action()).toMatchObject({ kind: 'cutover-check', state: 'Done' });
    expect((await step('rollback', { confirmGroup: 'shop' })).statusCode).toBe(400);
    expect((await step('rollback', { confirmGroup: 'shop', sourceRestarted: true })).statusCode).toBe(200);
    expect((await view()).cutover.state).toBe('RolledBack');
    const audit = (await call('GET', '/api/audit?limit=100')).json().items.map((a: { action: string }) => a.action);
    for (const a of ['group.cutover.started', 'group.cutover.capture', 'group.cutover.frozen', 'group.cutover.bringup', 'group.cutover.check', 'group.cutover.completed', 'group.cutover.deployed', 'group.cutover.abandoned', 'group.cutover.rolled-back']) expect(audit, a).toContain(a);
    expect((await call('POST', '/api/groups/nope/cutover', { source: 'velero' })).statusCode).toBe(404);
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

  it('keeps a group in sync: a pass when it is due, never once the application is stopped, and the final copy ends it', async () => {
    const pid = await project();
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web', 'app/StatefulSet/db'] })).json().id;
    const view = async () => (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    const action = async () => { for (let i = 0; i < 200; i++) { const a = (await view()).lastAction; if (a.state !== 'Running') return a; await new Promise(r => setTimeout(r, 25)); } throw new Error('action did not finish'); };
    const later = (minutes: number) => Date.now() + minutes * 60_000;
    expect((await view()).sync).toBeNull();
    expect((await call('POST', `/api/groups/${gid}/sync/pause`, {})).statusCode).toBe(409);
    expect((await call('POST', `/api/groups/${gid}/sync`, { intervalMinutes: 1 })).statusCode).toBe(400);
    expect((await call('POST', `/api/groups/${gid}/sync`, { nonRoot: true, relaxPodSecurity: true })).statusCode).toBe(400);
    // A missing login is said before anything is prepared.
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app']));
    const refused = await call('POST', `/api/groups/${gid}/sync`, { relaxPodSecurity: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ message: 'The engine has no data login for app (target). Nothing was started. Create and add them with the command below, then start again.', command: 'scripts/group-logins.sh lab-source lab-target app --allow-pod-security' });
    expect((await call('GET', `/api/projects/${pid}/copies`)).json().items).toEqual([]);
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app', 'lab-target-data-app']));
    // A login that is there but may not do what the chosen way of copying needs is said now, not by a failed pass.
    fs.writeFileSync(path.join(dir, 'lab-source-data-app.admin'), '');
    const lacking = await call('POST', `/api/groups/${gid}/sync`, { relaxPodSecurity: true });
    expect(lacking.statusCode).toBe(409);
    // A login whose namespace was deleted answers the same way, so the message names both causes; the command is its own field.
    expect(lacking.json().command).toBe('scripts/group-logins.sh lab-source lab-target app --allow-pod-security');
    expect(lacking.json().message).toMatch(/^The data logins are not ready: app \(target\): may not run the copy\. Nothing was started\. .*its namespace is gone.*--create-target-namespaces\.$/);
    expect(lacking.json().message).not.toContain('scripts/');
    expect((await call('GET', `/api/projects/${pid}/copies`)).json().items).toEqual([]);
    expect((await view()).loginCommand).toBe('scripts/group-logins.sh lab-source lab-target app --allow-pod-security');
    // The logins never expire, so the command that takes them away is offered while some exist.
    expect((await view()).loginRemoveCommand).toBe('scripts/group-logins.sh lab-source lab-target app --remove');
    fs.writeFileSync(path.join(dir, 'lab-target-data-app.admin'), '');

    const on = await call('POST', `/api/groups/${gid}/sync`, { intervalMinutes: 15, relaxPodSecurity: true });
    expect(on.statusCode, on.body).toBe(201);
    expect(on.json()).toMatchObject({ state: 'On', intervalMinutes: 15, held: null, asOf: null, volumes: [{ claimId: CLAIM, copy: 'Ready', failures: 0, stuck: false }] });
    expect((await call('POST', `/api/groups/${gid}/sync`, {})).statusCode).toBe(409);
    // Target nodes the receiving Pod keeps off: set while the sync is on, kept with the copies, lifted by an empty list.
    expect((await call('POST', `/api/groups/${gid}/sync/placement`, { avoidTargetNodes: ['Not A Node'] })).statusCode).toBe(400);
    expect((await call('POST', `/api/groups/${gid}/sync/placement`, { avoidTargetNodes: ['node-b', 'node-a', 'node-b'] })).json()).toEqual({ avoidTargetNodes: ['node-a', 'node-b'] });
    expect((await view()).sync.avoidTargetNodes).toEqual(['node-a', 'node-b']);
    expect(JSON.parse((await db.selectFrom('copies').select('options').executeTakeFirstOrThrow()).options)).toMatchObject({ relaxPodSecurity: true, avoidTargetNodes: ['node-a', 'node-b'] });
    expect((await call('POST', `/api/groups/${gid}/sync/placement`, { avoidTargetNodes: [] })).json()).toEqual({ avoidTargetNodes: [] });
    expect(JSON.parse((await db.selectFrom('copies').select('options').executeTakeFirstOrThrow()).options).avoidTargetNodes).toBeUndefined();
    expect((await call('POST', `/api/groups/${gid}/method`, { method: 'velero-kopia' })).json().message).toContain('Stop the sync');
    const copyId = (await call('GET', `/api/projects/${pid}/copies`)).json().items[0].id;

    // The first pass is due at once; the next one only after the interval. A pass mirrors the source.
    expect(await syncTick(db, config, copyJobs)).toBe(1);
    expect((await settled(copyId)).state).toBe('Seeded');
    expect(lastRequest()).toMatchObject({ phase: 'seed', mirror: true, relaxPodSecurity: true });
    expect(await syncTick(db, config, copyJobs)).toBe(0);
    let s = (await view()).sync;
    expect(s.asOf).toBeTruthy();
    expect(s.volumes[0]).toMatchObject({ copy: 'Seeded', seconds: 1.5, failures: 0, problem: null });
    expect((await view()).lastAction).toMatchObject({ kind: 'sync', state: 'Done' });
    expect(await syncTick(db, config, copyJobs, later(14))).toBe(0);
    expect(await syncTick(db, config, copyJobs, later(16))).toBe(1);
    await settled(copyId);
    // Routine passes do not fill the audit log; a copy started by hand is not a mirror.
    const actions = async () => (await call('GET', '/api/audit?limit=200')).json().items.map((a: { action: string }) => a.action);
    expect((await actions()).filter((a: string) => a.startsWith('copy.seed') || a === 'job.copy.succeeded')).toEqual([]);
    await call('POST', `/api/copies/${copyId}/seed`, {}); await settled(copyId);
    expect(lastRequest().mirror).toBeUndefined();

    // Paused, nothing starts; resuming asks for a pass now.
    await call('POST', `/api/groups/${gid}/sync/pause`, {});
    expect(await syncTick(db, config, copyJobs, later(600))).toBe(0);
    await call('POST', `/api/groups/${gid}/sync/resume`, { intervalMinutes: 30 });
    expect((await view()).sync).toMatchObject({ state: 'On', intervalMinutes: 30 });
    expect(await syncTick(db, config, copyJobs, later(0.01))).toBe(1);
    await settled(copyId);

    // A login that goes away pauses the sync with the reason instead of failing forever.
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app']));
    expect(await syncTick(db, config, copyJobs, later(60))).toBe(0);
    s = (await view()).sync;
    expect(s.state).toBe('Paused');
    expect(s.note).toContain('scripts/data-kubeconfig.sh lab-target app target');
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app', 'lab-target-data-app', 'lab-source-velero', 'lab-target-velero']));
    await call('POST', `/api/groups/${gid}/sync/resume`, {});

    // A cutover may begin while it syncs; once the application is checked as stopped no pass starts.
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'manual' })).statusCode).toBe(201);
    expect((await view()).sync.held).toBeNull();
    await call('POST', `/api/groups/${gid}/cutover/frozen`);
    expect((await action()).state).toBe('Done');
    expect(await syncTick(db, config, copyJobs, later(600))).toBe(0);
    expect((await view()).sync.held).toContain('stopped on the source');
    expect((await call('POST', `/api/groups/${gid}/sync/resume`, {})).statusCode).toBe(409);
    await call('POST', `/api/groups/${gid}/copies/final`, { confirmGroup: 'shop', writersStopped: true });
    expect((await action()).state).toBe('Done');
    expect((await settled(copyId)).state).toBe('Copied');
    expect(lastRequest()).toMatchObject({ phase: 'final' });
    expect(lastRequest().mirror).toBeUndefined();
    expect((await view()).sync).toMatchObject({ held: 'Every volume has had its final copy.', volumes: [{ copy: 'Copied' }] });
    expect(await syncTick(db, config, copyJobs, later(6000))).toBe(0);
    // After the switch the target has data of its own: a sync can never be started over it.
    await call('POST', `/api/groups/${gid}/cutover/deployed`, { confirmGroup: 'shop' });
    await call('POST', `/api/groups/${gid}/cutover/check`);
    expect((await action()).state).toBe('Done');
    expect((await call('POST', `/api/groups/${gid}/cutover/complete`, { confirmGroup: 'shop', trafficSwitched: true })).statusCode).toBe(200);
    await call('POST', `/api/groups/${gid}/sync/stop`, {});
    expect((await view()).sync).toBeNull();
    const again = await call('POST', `/api/groups/${gid}/sync`, {});
    expect(again.statusCode).toBe(409);
    expect(again.json().message).toContain('was cut over');
  });

  it('shows the end of a copy log without the progress reports', () => {
    const file = path.join(dir, 'shown.log');
    fs.writeFileSync(file, ['$ pv-migrate --source data', '07:27:20 INF    Job pod is running pod=x node=n', ...Array.from({ length: 200 }, (_, i) => `07:29:${String(i % 60).padStart(2, '0')} DBG   ${i},000,000  ${i % 100}%  2.99MB/s  0:53:29 progress.percentage=${i % 100}`), '07:30:00 INF Copied data transferred=2.0GiB', '07:30:00 INF Migration succeeded'].join('\n').replace('0:53:29 progress.percentage=7\n', '0:53:29 progress.percentage=7\r'));
    expect(logEnd(file)).toEqual(['$ pv-migrate --source data', '07:27:20 INF    Job pod is running pod=x node=n', '07:30:00 INF Copied data transferred=2.0GiB', '07:30:00 INF Migration succeeded']);
    expect(logEnd(file, 1)).toEqual(['07:30:00 INF Migration succeeded']);
  });

  it('waits longer after each failed pass and stops trying after several', () => {
    const t = (m: number) => new Date(Date.parse('2026-12-24T00:00:00Z') + m * 60_000).toISOString();
    const pass = (status: string, m: number, seconds = 60) => ({ copy_id: 'c', status, started_at: t(m), finished_at: t(m + seconds / 60), receipt: JSON.stringify({ seconds }) });
    expect(passState([], 15, t(0))).toMatchObject({ asOf: null, failures: 0, stuck: false, nextAt: Date.parse(t(0)) });
    expect(passState([pass('Passed', 10)], 15, t(0))).toMatchObject({ asOf: t(10), seconds: 60, failures: 0, nextAt: Date.parse(t(25)) });
    // A pass longer than the interval is followed by a pause of a minute, not by the next pass at once.
    expect(passState([pass('Passed', 10, 3600)], 15, t(0)).nextAt).toBe(Date.parse(t(71)));
    expect(passState([pass('Refused', 60), pass('Failed', 30), pass('Passed', 10)], 15, t(0))).toMatchObject({ asOf: t(10), failures: 2, stuck: false, nextAt: Date.parse(t(120)) });
    const bad = Array.from({ length: MAX_FAILURES }, (_, i) => pass('Failed', 100 - i));
    expect(passState([...bad, pass('Passed', 10)], 15, t(0))).toMatchObject({ asOf: t(10), failures: MAX_FAILURES, stuck: true, nextAt: null });
    // Resuming forgets the failures but not how old the target is.
    expect(passState([...bad, pass('Passed', 10)], 15, t(200))).toMatchObject({ asOf: t(10), failures: 0, stuck: false, nextAt: Date.parse(t(200)) });
    // What a final copy is planned with is the longest of the last three passes that worked, not only the last one.
    const measured = { copy_id: 'c', status: 'Passed', started_at: t(50), finished_at: t(51), receipt: JSON.stringify({ seconds: 480, bytes: 11_000_000_000, nodes: { source: 'src-1', target: 'tgt-2' } }) };
    const state = passState([{ copy_id: 'c', status: 'Running', started_at: t(90), finished_at: null, receipt: null }, pass('Passed', 80, 120), pass('Failed', 70), measured, pass('Passed', 40, 660), pass('Passed', 30, 9000)], 15, t(0));
    expect(state).toMatchObject({ seconds: 120, typicalSeconds: 660 });
    // The finished passes are listed newest first, with what each receipt measured; a running one is not among them.
    expect(state.passes).toHaveLength(5);
    expect(state.passes[0]).toEqual({ startedAt: t(80), status: 'Passed', seconds: 120, bytes: null, sourceNode: null, targetNode: null });
    expect(state.passes[2]).toEqual({ startedAt: t(50), status: 'Passed', seconds: 480, bytes: 11_000_000_000, sourceNode: 'src-1', targetNode: 'tgt-2' });
    expect(passState([], 15, t(0))).toMatchObject({ typicalSeconds: null, passes: [] });
    // A running pass is called slow only once it can be told, and only against a pass that was measured.
    const now = Date.parse(t(100)), usual = state.passes;   // the measured pass: 11 GB in 480 s, about 23 MB/s
    expect(slowPass(t(94.5), 1_066_840_860, usual, now)).toEqual({ bytesPerSecond: Math.round(1_066_840_860 / 330), usualBytesPerSecond: Math.round(11_000_000_000 / 480) });
    expect(slowPass(t(99), 10_000_000, usual, now)).toBeNull();                 // one minute in: too early
    expect(slowPass(t(94.5), 5_000_000_000, usual, now)).toBeNull();            // 15 MB/s: more than half the usual
    expect(slowPass(t(94.5), undefined, usual, now)).toBeNull();                // the log reports no amount
    expect(slowPass(t(94.5), 1_000_000, [state.passes[0]!], now)).toBeNull();   // no pass that was measured
  });

  it('cuts over a part of a namespace when the operator deploys the target, but not a shared volume', async () => {
    const pid = await project();
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-velero', 'lab-target-velero']));
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'web', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web'] })).json().id;
    const view = async () => (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    const velero = await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' });
    expect(velero.statusCode).toBe(409);
    expect(velero.json().message).toContain('Velero restores whole namespaces');
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'gitops' })).statusCode).toBe(201);
    expect((await view()).cutover).toMatchObject({ partial: true, problem: null, stop: ['kubectl --context lab-source -n app scale deployment/web --replicas=0', 'kubectl --context lab-source -n app get pods   # repeat until the Pods of these workloads are gone'] });
    await call('POST', `/api/groups/${gid}/cutover/frozen`);
    for (let i = 0; i < 200 && (await view()).lastAction.state === 'Running'; i++) await new Promise(r => setTimeout(r, 25));
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'cutover-frozen-request.json'), 'utf8'))).toMatchObject({ partial: true, workloads: [{ kind: 'Deployment', name: 'web' }], claims: [{ name: 'uploads' }] });
    await call('POST', `/api/groups/${gid}/cutover/abandon`, { confirmGroup: 'web' });
    // A second workload that mounts the same claim has to move with it.
    const web = source.items.find(i => i.kind === 'Deployment')!;
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: { ...source, items: [...source.items, { ...web, metadata: { name: 'reader', namespace: 'app' } }] } });
    const shared = await call('POST', `/api/groups/${gid}/cutover`, { source: 'gitops' });
    expect(shared.statusCode).toBe(409);
    expect(shared.json().message).toContain('app/uploads (app/Deployment/reader)');
  });

  it('takes a volume as moved only when it is the one that was copied, and copies nothing over a target in use', async () => {
    const pid = await project();
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app', 'lab-target-data-app', 'lab-source-velero', 'lab-target-velero']));
    // The runner double reports the source claim's UID as src-claim.
    const inventory = (uid: string, without: string[] = []) => ({ ...source, items: source.items.filter(i => !without.includes(i.metadata.name)).map(i => i.kind === 'PersistentVolumeClaim' ? { ...i, metadata: { ...i.metadata, uid } } : i) });
    const collect = async (uid: string, without?: string[]) => { const r = await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: inventory(uid, without) }); expect(r.statusCode, r.body).toBe(201); };
    await collect('src-claim');
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web'] })).json().id;
    const view = async () => (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    const action = async () => { for (let i = 0; i < 200; i++) { const a = (await view()).lastAction; if (a.state !== 'Running') return a; await new Promise(r => setTimeout(r, 25)); } throw new Error('action did not finish'); };
    const newest = async () => (await call('GET', `/api/projects/${pid}/copies`)).json().items[0];
    const copyAll = async () => {
      expect((await call('POST', `/api/groups/${gid}/copies/prepare`, {})).json().items[0].outcome).toBe('created');
      await call('POST', `/api/groups/${gid}/copies/final`, { confirmGroup: 'shop', writersStopped: true }); await action();
      expect((await settled((await newest()).id)).state).toBe('Copied');
    };
    const data = async () => (await view()).cutover.steps.find((x: { key: string }) => x.key === 'data');
    await copyAll();
    expect((await view()).volumes.copies).toEqual({ Copied: 1 });
    expect((await call('POST', `/api/groups/${gid}/method`, { method: 'rsync-copy' })).json()).toMatchObject({ volumes: 0, kept: 1 });

    // The claim is deleted and made again under its name: nothing of the new one has been moved.
    await collect('made-again');
    expect((await view()).volumes.copies).toEqual({ 'No copy': 1 });
    expect((await call('POST', `/api/groups/${gid}/method`, { method: 'rsync-copy' })).json()).toMatchObject({ volumes: 1, kept: 0 });
    await call('POST', `/api/groups/${gid}/cutover`, { source: 'manual' });
    expect(await data()).toMatchObject({ status: 'blocked', detail: '0 of 1 volumes moved' });
    await call('POST', `/api/groups/${gid}/cutover/abandon`, { confirmGroup: 'shop' });

    // After giving up or rolling back the application writes on the source again: the earlier copy is out of date.
    await collect('src-claim');
    await call('POST', `/api/groups/${gid}/cutover`, { source: 'manual' });
    expect((await data()).detail).toBe('0 of 1 volumes moved');
    // A copy that began before the claim was replaced makes way for a new one.
    expect((await call('POST', `/api/groups/${gid}/copies/prepare`, {})).json().items[0].outcome).toBe('created');
    await call('POST', `/api/copies/${(await newest()).id}/seed`, {}); await settled((await newest()).id);
    await collect('made-again');
    expect((await call('POST', `/api/groups/${gid}/copies/prepare`, {})).json().items[0]).toMatchObject({ outcome: 'created', message: 'The claim was made again on the source since the earlier copy.' });
    await collect('src-claim');
    await call('POST', `/api/groups/${gid}/cutover/frozen`); expect((await action()).state).toBe('Done');
    await call('POST', `/api/groups/${gid}/copies/final`, { confirmGroup: 'shop', writersStopped: true }); await action();
    expect((await settled((await newest()).id)).state).toBe('Copied');
    expect(await data()).toMatchObject({ status: 'done', detail: '1 of 1 volumes moved' });

    // Once the application is on the target, and after the cutover, nothing is copied there any more by any route.
    expect((await call('POST', `/api/groups/${gid}/cutover/deployed`, { confirmGroup: 'shop' })).statusCode).toBe(200);
    expect((await call('POST', `/api/groups/${gid}/copies/seed`)).json().message).toContain('brought up on the target');
    await call('POST', `/api/groups/${gid}/cutover/check`); await action();
    expect((await call('POST', `/api/groups/${gid}/cutover/complete`, { confirmGroup: 'shop', trafficSwitched: true })).statusCode).toBe(200);
    expect((await view()).volumes.copies).toEqual({ Copied: 1 });
    for (const url of [`/api/groups/${gid}/copies/prepare`, `/api/projects/${pid}/copies`]) {
      const r = await call('POST', url, url.includes('groups') ? {} : { claimId: CLAIM });
      expect(r.statusCode, url).toBe(409);
      expect(r.json().message).toContain('was cut over');
    }
    for (const url of [`/api/groups/${gid}/copies/final`, `/api/groups/${gid}/velero`]) expect((await call('POST', url, { confirmGroup: 'shop', writersStopped: true })).json().message).toContain('was cut over');
    // Comparing changes nothing and stays possible.
    expect((await call('POST', `/api/copies/${(await newest()).id}/verify`, {})).statusCode).toBe(202);
    await settled((await newest()).id);

    // Starting over: the completed cutover stays on record, and the group counts as not moved again.
    expect((await call('POST', `/api/groups/${gid}/cutover/start-over`, { confirmGroup: 'nope', targetRemoved: true })).statusCode).toBe(400);
    expect((await call('POST', `/api/groups/${gid}/cutover/start-over`, { confirmGroup: 'shop' })).json().message).toContain('no longer runs on the target');
    expect((await call('POST', `/api/groups/${gid}/cutover/start-over`, { confirmGroup: 'shop', targetRemoved: true })).statusCode).toBe(200);
    const over = await view();
    expect(over.cutover.state).toBe('StartedOver');
    expect(over.cutover.closedAt).toBeTruthy();
    expect(over.volumes.copies).toEqual({ 'No copy': 1 });
    expect((await call('POST', `/api/groups/${gid}/copies/prepare`, {})).json().items[0].outcome).toBe('created');
    expect((await call('POST', `/api/groups/${gid}/cutover/start-over`, { confirmGroup: 'shop', targetRemoved: true })).json().message).toContain('Only a group whose last cutover was completed');
    // And it can be cut over again, with its data moved anew.
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'manual' })).statusCode).toBe(201);
    expect((await data()).detail).toBe('0 of 1 volumes moved');
  });

  it('leaves workloads that are gone from the source out of a cutover, and forgets them when asked', async () => {
    const pid = await project();
    const list = async () => (await call('GET', `/api/projects/${pid}/workloads`)).json().items as { id: string; resource: string; gone: boolean }[];
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'web', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web'] })).json().id;
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' })).statusCode).toBe(409);   // db is still there, outside the group
    // db passed a pilot once: that state stays on record, but it is gone all the same.
    await db.updateTable('workloads').set({ state: 'PilotPassed' }).where('project_id', '=', pid).where('resource_id', '=', 'app/StatefulSet/db').execute();
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: { ...source, items: source.items.filter(i => i.metadata.name !== 'db') } });
    expect((await list()).map(w => [w.resource, w.gone])).toEqual([['app/Deployment/web', false], ['app/StatefulSet/db', true]]);
    const begun = await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' });
    expect(begun.statusCode, begun.body).toBe(201);
    expect((await call('GET', `/api/projects/${pid}/groups`)).json()).toMatchObject({ applications: 1, items: [{ cutover: { partial: false, problem: null } }] });
    await call('POST', `/api/groups/${gid}/cutover/abandon`, { confirmGroup: 'web' });
    // Only what is gone can be removed, and not while a group holds it.
    const web = (await list()).find(w => w.resource.endsWith('web'))!;
    expect((await call('POST', `/api/projects/${pid}/workloads/remove-gone`, { ids: [web.id] })).json()).toEqual({ removed: 0, kept: [] });
    await call('PUT', `/api/groups/${gid}`, { name: 'web', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web', 'app/StatefulSet/db'] });
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' })).json().message).toContain('not in the latest source inventory: app/StatefulSet/db');
    expect((await call('POST', `/api/projects/${pid}/workloads/remove-gone`, {})).json()).toEqual({ removed: 0, kept: [{ resource: 'app/StatefulSet/db', reason: 'in group web' }] });
    await call('PUT', `/api/groups/${gid}`, { name: 'web', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web'] });
    expect((await call('POST', `/api/projects/${pid}/workloads/remove-gone`, {})).json()).toEqual({ removed: 1, kept: [] });
    expect((await list()).map(w => w.resource)).toEqual(['app/Deployment/web']);
    expect((await call('POST', '/api/projects/nope/workloads/remove-gone', {})).statusCode).toBe(404);
  });

  it('says whether the target is ready for a group, from the two inventories alone', async () => {
    const pid = await project();
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web', 'app/StatefulSet/db'] })).json().id;
    const ready = async () => (await call('GET', `/api/groups/${gid}/readiness`)).json();
    const by = (r: { checks: { id: string; status: string; detail: string; fix?: string; commands?: string[] }[] }, id: string) => r.checks.find(c => c.id === id);
    let r = await ready();
    // The group's volume is copied directly, and its namespace is not on the target yet: that is said before the data stage, with the command.
    expect(r).toMatchObject({ target: true, source: true, workloads: 2, namespaces: ['app'], ready: false });
    expect(by(r, 'namespaces')).toMatchObject({ status: 'missing', commands: ['scripts/group-logins.sh lab-source lab-target app --allow-pod-security --create-target-namespaces'] });
    expect(r.checks.filter((c: { status: string }) => c.status === 'missing').map((c: { id: string }) => c.id)).toEqual(['namespaces']);
    expect(r.sourceAsOf).toBeTruthy(); expect(r.targetAsOf).toBeTruthy();
    // The class chosen for the group's volume is on the target; the Pods' security needs are named with the target's context.
    expect(by(r, 'storage-class')).toMatchObject({ status: 'pass' });
    expect(by(r, 'pod-security:app')).toMatchObject({ status: 'review' });
    expect(by(r, 'pod-security:app')?.commands).toEqual(['kubectl --context lab-target label namespace app pod-security.kubernetes.io/enforce=baseline --overwrite']);
    expect(by(r, 'pod-security:app')?.fix).not.toContain('kubectl');
    expect(by(r, 'cluster-access')).toMatchObject({ status: 'pass' });
    // Something the target lacks: an operator's API, and a right that reaches beyond the namespace.
    const more = { ...source, items: [...source.items.map(i => i.metadata.name === 'db' ? { ...i, metadata: { ...i.metadata, ownerReferences: [{ apiVersion: 'db.example.com/v1', kind: 'Database', name: 'main', controller: true }] } } : i),
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'app-nodes' }, roleRef: { kind: 'ClusterRole', name: 'node-reader' }, subjects: [{ kind: 'ServiceAccount', namespace: 'app', name: 'default' }] }] };
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: more });
    r = await ready();
    expect(r.ready).toBe(false);
    expect(r.summary.missing).toBe(3);   // with the namespace above
    expect(by(r, 'operator:db.example.com/v1/Database')).toMatchObject({ status: 'missing' });
    expect(by(r, 'cluster-access')?.commands).toEqual(['kubectl --context lab-source get clusterrolebinding app-nodes clusterrole/node-reader -o yaml']);
    // The chosen class is no longer on the target: seen as soon as its inventory is collected again.
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'target', inventory: { kind: 'List', items: [{ apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass', metadata: { name: 'other' }, provisioner: 'csi.vsphere.vmware.com' }] } });
    r = await ready();
    expect(by(r, 'storage-class')).toMatchObject({ status: 'missing' });
    expect(by(r, 'storage-class')?.detail).toContain('app/uploads → vsan');
    expect((await call('GET', '/api/groups/nope/readiness')).statusCode).toBe(404);
  });

  it('shows a check that was run several times with the same outcome as one line of activity', async () => {
    const pid = await project();
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web', 'app/StatefulSet/db'] })).json().id;
    const add = (n: number, kind: string, state: string, note: string | null) => db.insertInto('group_actions').values({ id: `a${n}`, group_id: gid, project_id: pid, kind, state, result: JSON.stringify({ items: [], note }), created_at: `2026-12-27T10:00:0${n}.000Z`, finished_at: null }).execute();
    await add(1, 'prepare', 'Done', null);
    await add(2, 'cutover-check', 'Refused', 'Still waiting.'); await add(3, 'cutover-check', 'Refused', 'Still waiting.'); await add(4, 'cutover-check', 'Refused', 'Still waiting.');
    await add(5, 'cutover-check', 'Done', null);
    await add(6, 'cutover-check', 'Running', null); await add(7, 'cutover-check', 'Running', null);
    const history = (await call('GET', `/api/projects/${pid}/groups`)).json().items[0].history as { id: string; kind: string; state: string; times: number }[];
    // Newest first; the three refusals are one line carrying the time of the last; what is running is never folded.
    expect(history.map(h => [h.id, h.state, h.times])).toEqual([['a7', 'Running', 1], ['a6', 'Running', 1], ['a5', 'Done', 1], ['a4', 'Refused', 3], ['a1', 'Done', 1]]);
  });

  it('gives a group its network plan: entry points, where they point, and the DNS records to change', async () => {
    const pid = await project();
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop front', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web', 'app/StatefulSet/db'] })).json().id;
    const plan = async () => (await call('GET', `/api/groups/${gid}/network`)).json();
    // Nothing reaches the group from outside yet.
    let p = await plan();
    expect(p).toMatchObject({ source: true, namespaces: ['app'], entries: [], records: [], targetSeenAt: null });
    expect(p.warnings.map((w: { id: string }) => w.id)).toEqual(['outbound']);
    const reached = { ...source, items: [...source.items,
      { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: { namespace: 'app', name: 'web', annotations: { 'nginx.ingress.kubernetes.io/rewrite-target': '/' } }, spec: { ingressClassName: 'nginx', rules: [{ host: 'shop.example.com' }], tls: [{ secretName: 'shop-tls', hosts: ['shop.example.com'] }] }, observedAddresses: ['10.20.0.8'] },
      { apiVersion: 'v1', kind: 'Service', metadata: { namespace: 'app', name: 'api' }, spec: { type: 'LoadBalancer', loadBalancerIP: '10.20.0.50', selector: { app: 'web' }, ports: [{ port: 443 }] }, observedAddresses: ['10.20.0.50'] },
      { apiVersion: 'v1', kind: 'Service', metadata: { namespace: 'elsewhere', name: 'x' }, spec: { type: 'LoadBalancer', ports: [{ port: 80 }] }, observedAddresses: ['10.9.9.9'] }] };
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: reached });
    p = await plan();
    expect(p.entries.map((e: { id: string }) => e.id)).toEqual(['app/Ingress/web', 'app/Service/api']);
    expect(p.entries[0]).toMatchObject({ how: 'Ingress', hosts: ['shop.example.com'], class: 'nginx', source: ['10.20.0.8'], target: null, tls: ['shop-tls'] });
    expect(p.records).toEqual([{ host: 'shop.example.com', now: ['10.20.0.8'], then: null, via: null, type: 'A', through: 'app/Ingress/web' }]);
    expect(p.warnings.map((w: { id: string }) => w.id).sort()).toEqual(['annotations:app/web', 'fixed:app/api', 'nameless', 'outbound', 'tls', 'unserved']);
    expect(p.summary).toEqual({ entries: 2, hosts: 1, outbound: 0, known: 0, own: 2, act: 3 });
    expect(p.warnings.find((w: { id: string }) => w.id === 'unserved').level).toBe('act');
    expect(p.sourceAsOf).toBeTruthy();
    // The same table for a change request.
    const csv = await call('GET', `/api/groups/${gid}/network?format=csv`);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toBe('attachment; filename="network-plan-shop-front.csv"');
    expect(csv.body.split('\r\n')).toEqual(['"Host name","Record type","Points to now","Will point to","Entry point"', '"shop.example.com","A","10.20.0.8","known after the target check","app/Ingress/web"', '"(no host name)","","10.20.0.50","known after the target check","app/Service/api"', '']);
    // The target inventory has no IngressClass: nobody would serve the Ingress there. With Contour, its NGINX setting is translated.
    expect(p.translation.ingresses).toEqual([{ id: 'app/web', class: 'nginx', status: 'absent', servedBy: null, suggest: null, settings: [{ annotation: 'nginx.ingress.kubernetes.io/rewrite-target', how: 'none', to: 'check what the target\'s controller offers for it' }] }]);
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'target', inventory: { kind: 'List', items: [...target.items, { apiVersion: 'networking.k8s.io/v1', kind: 'IngressClass', metadata: { name: 'contour' }, spec: { controller: 'projectcontour.io/ingress-controller' } }] } });
    p = await plan();
    expect(p.translation.ingresses[0]).toMatchObject({ status: 'absent', suggest: 'contour', settings: [{ how: 'httpproxy', to: 'pathRewritePolicy' }] });
    expect(p.targetAsOf).toBeTruthy();
    expect((await call('GET', `/api/groups/${gid}/network?format=xml`)).statusCode).toBe(400);
    expect((await call('GET', '/api/groups/nope/network')).statusCode).toBe(404);
  });

  it('rehearses a group in side namespaces on the synced data, and holds the cutover until the rehearsal is ended', async () => {
    const pid = await project();
    fs.writeFileSync(path.join(dir, 'contexts.json'), JSON.stringify(['lab-source-data-app', 'lab-target-data-app', 'lab-source-velero', 'lab-target-velero']));
    const members = ['app/Deployment/web', 'app/StatefulSet/db'];
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'app', members })).json().id;
    const view = async () => (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    const action = async () => { for (let i = 0; i < 200; i++) { const a = (await view()).lastAction; if (a.state !== 'Running') return a; await new Promise(r => setTimeout(r, 25)); } throw new Error('action did not finish'); };
    const start = (body: object = { confirmGroup: 'shop', secondCopyUnderstood: true }) => call('POST', `/api/groups/${gid}/rehearsal`, body);
    expect((await view()).rehearsal).toBeNull();
    // It starts a second copy of the application: that is said and confirmed, like any step that changes a cluster.
    expect((await start({ confirmGroup: 'nope', secondCopyUnderstood: true })).statusCode).toBe(400);
    expect((await start({ confirmGroup: 'shop' })).json().message).toContain('a second copy of the application');
    // It runs on what a copy has already put on the target.
    const early = await start();
    expect(early.statusCode).toBe(409);
    expect(early.json().message).toContain('have none there yet: app/uploads');
    await call('POST', `/api/groups/${gid}/copies/prepare`, {}); await call('POST', `/api/groups/${gid}/copies/seed`); await action();
    const copy = (await call('GET', `/api/projects/${pid}/copies`)).json().items[0];
    expect((await settled(copy.id)).state).toBe('Seeded');

    expect((await start()).statusCode).toBe(202);
    expect(await action()).toMatchObject({ kind: 'rehearsal-up', state: 'Done' });
    const request = JSON.parse(fs.readFileSync(path.join(dir, 'rehearsal-up-request.json'), 'utf8'));
    expect(request).toMatchObject({ kind: 'RehearsalRequest', namespaces: ['app'], claims: [{ namespace: 'app', name: 'uploads' }], source: { context: 'lab-source-velero' }, target: { context: 'lab-target-velero' } });
    expect(request.name).toMatch(/^studio-reh-[a-f0-9]{8}-[a-f0-9]{6}$/);
    expect(request.workloads.map((w: { name: string }) => w.name).sort()).toEqual(['db', 'web']);
    let r = (await view()).rehearsal;
    expect(r).toMatchObject({ state: 'Ready', namespaces: ['app-rehearsal'], ready: { seconds: 130 }, waiting: null, workloads: 2 });
    // The way to look at it and to remove it are commands for the operator: the engine deletes nothing.
    expect(r.look).toEqual(['kubectl --context lab-target -n app-rehearsal get pods,pvc']);
    expect(r.cleanup[0]).toBe('kubectl --context lab-target delete namespace app-rehearsal');
    // Removing the snapshots needs no extra tool: a request to Velero, made with kubectl.
    expect(r.cleanup[r.cleanup.length - 1]).toBe(`kubectl --context lab-target -n velero create -f - <<< '{"apiVersion":"velero.io/v1","kind":"DeleteBackupRequest","metadata":{"generateName":"studio-reh-delete-"},"spec":{"backupName":"${request.name}-data"}}'`);
    // While it is on the target: no second one, no cutover, and the group is not deleted.
    expect((await start()).json().message).toContain('already has a rehearsal');
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' })).json().message).toContain('End it before the cutover begins');
    expect((await call('DELETE', `/api/groups/${gid}`)).json().message).toContain('A rehearsal of this group is still on the target');
    // Ending it is only believed once the side namespaces are gone.
    scenario({ rehearsal: { ended: 'Refused' } });
    await call('POST', `/api/groups/${gid}/rehearsal/ended`);
    expect(await action()).toMatchObject({ kind: 'rehearsal-ended', state: 'Refused', note: 'Still on the target: app-rehearsal.' });
    expect((await view()).rehearsal.state).toBe('Ready');
    scenario({});
    await call('POST', `/api/groups/${gid}/rehearsal/ended`);
    expect((await action()).state).toBe('Done');
    r = (await view()).rehearsal;
    expect(r).toMatchObject({ state: 'Ended', ready: { seconds: 130 }, cleanup: [] });
    expect(r.closedAt).toBeTruthy();
    expect((await call('POST', `/api/groups/${gid}/rehearsal/check`)).json().message).toBe('This group has no rehearsal.');

    // One that does not come up is a finding: it stays to be looked at, and can be looked at again.
    scenario({ rehearsal: { up: 'NotReady' } });
    await start(); expect((await action()).state).toBe('Done');
    r = (await view()).rehearsal;
    expect(r).toMatchObject({ state: 'NotReady', ready: null });
    expect(r.waiting).toContain('app-rehearsal/Deployment/web (0 of 1 ready)');
    scenario({});
    await call('POST', `/api/groups/${gid}/rehearsal/check`); expect((await action()).state).toBe('Done');
    expect((await view()).rehearsal).toMatchObject({ state: 'Ready', waiting: null, ready: { seconds: null } });
    await call('POST', `/api/groups/${gid}/rehearsal/ended`); await action();

    // Refused before anything was created: nothing to remove, and the way is free again.
    scenario({ rehearsal: { up: 'Refused' } });
    await start(); expect((await action()).state).toBe('Refused');
    expect((await view()).rehearsal).toMatchObject({ state: 'Ended', nothingLeft: true, reason: 'Namespace app-rehearsal already exists on the target.' });
    // Failed part of the way: what was created is on the target until the operator removed it.
    scenario({ rehearsal: { up: 'Failed' } });
    await start(); expect((await action()).state).toBe('Failed');
    r = (await view()).rehearsal;
    expect(r).toMatchObject({ state: 'Failed', nothingLeft: false });
    expect(r.reason).toContain('PartiallyFailed');
    expect(r.cleanup.length).toBeGreaterThan(0);
    expect((await call('POST', `/api/groups/${gid}/rehearsal/check`)).json().message).toContain('was not brought up completely');
    scenario({});
    await call('POST', `/api/groups/${gid}/rehearsal/ended`); await action();
    expect((await view()).rehearsal.state).toBe('Ended');
    // With the rehearsal ended the cutover begins, and from then on there is nothing to rehearse.
    expect((await call('POST', `/api/groups/${gid}/cutover`, { source: 'velero' })).statusCode).toBe(201);
    expect((await start()).json().message).toContain('A rehearsal comes before the cutover');
    // A group that is only part of its namespace cannot be rehearsed: Velero works by namespace.
    await call('POST', `/api/groups/${gid}/cutover/abandon`, { confirmGroup: 'shop' });
    await call('PUT', `/api/groups/${gid}`, { name: 'shop', scope: 'namespace', namespace: 'app', members: ['app/Deployment/web'] });
    const part = (await start()).json().message;
    expect(part).toContain('workloads that are not in this group: app/StatefulSet/db');
    expect(part).not.toContain('GitOps');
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
