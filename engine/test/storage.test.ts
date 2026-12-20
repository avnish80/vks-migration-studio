import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, makeApp } from './helpers.js';
import type { DB } from '../src/db/index.js';

let app: FastifyInstance; let db: DB;
afterEach(async () => { await app?.close(); await db?.destroy(); });
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, headers: auth, ...(payload === undefined ? {} : { payload: payload as object }) });

const sc = (name: string, provisioner: string, isDefault = false) => ({ apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass', metadata: { name, annotations: isDefault ? { 'storageclass.kubernetes.io/is-default-class': 'true' } : {} }, provisioner });
const source = { kind: 'List', items: [
  { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'app' } }, sc('vsan', 'csi.vsphere.vmware.com'),
  { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'pg-data', namespace: 'app' }, spec: { storageClassName: 'vsan', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '100Gi' } }, volumeName: 'pv-1' } },
  { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'pv-1' }, spec: { csi: { driver: 'csi.vsphere.vmware.com', volumeHandle: 'fcd-1' } } },
  { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'pg', namespace: 'app' }, spec: { selector: { matchLabels: { app: 'pg' } }, template: { metadata: { labels: { app: 'pg' } }, spec: { containers: [{ name: 'pg', image: 'postgres:16' }], volumes: [{ name: 'd', persistentVolumeClaim: { claimName: 'pg-data' } }] } } } },
  { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'uploads', namespace: 'app' }, spec: { storageClassName: 'vsan', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '20Gi' } } } },
] };
const target = { kind: 'List', items: [sc('vsan', 'csi.vsphere.vmware.com', true), sc('nfs', 'nfs.csi.k8s.io')] };
const PG = 'app/PersistentVolumeClaim/pg-data', UP = 'app/PersistentVolumeClaim/uploads';

async function project(withTarget = true) {
  ({ app, db } = await makeApp());
  const pid = (await call('POST', '/api/projects', { name: 'data' })).json().id;
  await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: source });
  if (withTarget) await call('POST', `/api/projects/${pid}/snapshots`, { side: 'target', inventory: target });
  return pid;
}

describe('data movement plan', () => {
  it('recommends a method per volume with the target classes to choose from', async () => {
    const pid = await project();
    const res = await call('GET', `/api/projects/${pid}/storage`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const pg = body.rows.find((r: { id: string }) => r.id === PG), up = body.rows.find((r: { id: string }) => r.id === UP);
    expect(pg).toMatchObject({ method: 'app-replication', status: 'No decision', targetClass: { name: 'vsan' } });
    expect(pg.reasons[0]).toContain('PostgreSQL');
    expect(up.method).toBe('rsync-copy');   // no PersistentVolume observed: driver unknown, so a copy
    expect(body.targetClasses).toEqual([{ name: 'vsan', provisioner: 'csi.vsphere.vmware.com', default: true }, { name: 'nfs', provisioner: 'nfs.csi.k8s.io', default: false }]);
    expect(body.strategies).toContain('Rsync volume copy');
    expect((await call('GET', `/api/projects/${pid}/storage?copyMiBps=400`)).json().copyMiBps).toBe(400);
    for (const q of ['0', '100001', '1.5', 'fast']) expect((await call('GET', `/api/projects/${pid}/storage?copyMiBps=${q}`)).statusCode, q).toBe(400);
  });

  it('keeps the vCenter relation with the project and applies it to the recommendations', async () => {
    const pid = await project();
    expect((await call('GET', `/api/projects/${pid}/storage`)).json().vcenter).toBeNull();
    const fcd = { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'pv-up' }, spec: { persistentVolumeReclaimPolicy: 'Retain', csi: { driver: 'csi.vsphere.vmware.com', volumeHandle: '0a1b2c3d-1111-2222-3333-444455556666' } } };
    const withPv = { kind: 'List', items: [...(source.items as { metadata: { name: string }; spec?: Record<string, unknown> }[]).map(i => i.metadata.name === 'uploads' ? { ...i, spec: { ...i.spec, volumeName: 'pv-up' } } : i), fcd] };
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: withPv });
    const method = async () => (await call('GET', `/api/projects/${pid}/storage`)).json().rows.find((r: { id: string }) => r.id === UP).method;
    expect(await method()).toBe('fcd-adoption');
    expect((await call('PUT', `/api/projects/${pid}/storage/options`, { vcenter: 'different' })).json()).toEqual({ vcenter: 'different' });
    expect(await method()).toBe('vmotion-adoption');
    expect((await call('GET', `/api/projects/${pid}/storage`)).json().vcenter).toBe('different');
    expect((await call('PUT', `/api/projects/${pid}/storage/options`, { vcenter: 'unknown' })).json()).toEqual({ vcenter: null });
    expect(await method()).toBe('fcd-adoption');
    expect((await call('PUT', `/api/projects/${pid}/storage/options`, { vcenter: 'elsewhere' })).statusCode).toBe(400);
    expect((await call('PUT', '/api/projects/nope/storage/options', { vcenter: 'same' })).statusCode).toBe(404);
    const audit = (await call('GET', '/api/audit?limit=20')).json().items.filter((a: { action: string }) => a.action === 'storage.options');
    expect(audit).toHaveLength(2);
  });

  it('records, checks and clears a decision, and audits it', async () => {
    const pid = await project();
    const decision = { targetClass: 'nfs', strategy: 'vSphere volume adoption (FCD)', owner: 'db team', group: 'pg', rpoMinutes: '5', rtoMinutes: '60', quiesce: 'stop writers', rollbackAfterWrites: 'restore from backup', notes: '  ' };
    const saved = await call('PUT', `/api/projects/${pid}/storage`, { claimId: PG, decision });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().decision.notes).toBeUndefined();   // blank fields are not stored
    let pg = (await call('GET', `/api/projects/${pid}/storage`)).json().rows.find((r: { id: string }) => r.id === PG);
    expect(pg.decision.strategy).toBe('vSphere volume adoption (FCD)');
    expect(pg.status).toBe('Blocked');
    expect(pg.blockers.join(' ')).toContain('vSphere CSI StorageClass');
    await call('PUT', `/api/projects/${pid}/storage`, { claimId: PG, decision: { ...decision, targetClass: 'vsan', strategy: 'Application replication' } });
    pg = (await call('GET', `/api/projects/${pid}/storage`)).json().rows.find((r: { id: string }) => r.id === PG);
    expect(pg.status).toBe('Plan recorded — unverified');
    await call('PUT', `/api/projects/${pid}/storage`, { claimId: PG, decision: {} });
    expect((await call('GET', `/api/projects/${pid}/storage`)).json().rows.find((r: { id: string }) => r.id === PG).status).toBe('No decision');
    const audit = (await call('GET', '/api/audit?limit=20')).json().items.filter((a: { action: string }) => a.action === 'storage.decision');
    expect(audit).toHaveLength(3);
  });

  it('refuses unknown volumes and strategies, and needs a source inventory', async () => {
    const pid = await project();
    expect((await call('PUT', `/api/projects/${pid}/storage`, { claimId: 'app/PersistentVolumeClaim/nope', decision: { owner: 'x' } })).statusCode).toBe(400);
    expect((await call('PUT', `/api/projects/${pid}/storage`, { claimId: PG, decision: { strategy: 'Teleport' } })).statusCode).toBe(400);
    expect((await call('PUT', `/api/projects/${pid}/storage`, { claimId: PG, decision: { owner: 5 } })).statusCode).toBe(400);
    const empty = (await call('POST', '/api/projects', { name: 'empty' })).json().id;
    expect((await call('GET', `/api/projects/${empty}/storage`)).json().rows).toEqual([]);
    expect((await call('PUT', `/api/projects/${empty}/storage`, { claimId: PG, decision: { owner: 'x' } })).statusCode).toBe(409);
    expect((await call('GET', '/api/projects/missing/storage')).statusCode).toBe(404);
  });

  it('keeps decisions for volumes that left the inventory without applying them', async () => {
    const pid = await project();
    await call('PUT', `/api/projects/${pid}/storage`, { claimId: UP, decision: { owner: 'web team' } });
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: { ...source, items: source.items.filter(i => i.metadata.name !== 'uploads') } });
    const body = (await call('GET', `/api/projects/${pid}/storage`)).json();
    expect(body.rows.some((r: { id: string }) => r.id === UP)).toBe(false);
    expect(body.orphanedDecisions).toEqual([UP]);
    expect((await call('PUT', `/api/projects/${pid}/storage`, { claimId: UP, decision: {} })).statusCode).toBe(200);
    expect((await call('GET', `/api/projects/${pid}/storage`)).json().orphanedDecisions).toEqual([]);
  });
  it('writes the zero-copy adoption runbook for a VKS volume and says why not for others', async () => {
    const pid = await project();
    const res = await call('POST', `/api/projects/${pid}/storage/adoption`, { claimId: PG, supervisorContext: ' sup ', supervisorNamespace: 'tenant-a' });
    expect(res.statusCode, res.body).toBe(200);
    const book = res.json();
    expect(book).toMatchObject({ ok: true, claimId: PG, decided: null, filename: 'adopt-app-pg-data.sh', facts: { supervisorClaim: 'fcd-1', volume: 'pv-1' }, settings: { supervisorContext: 'sup', supervisorNamespace: 'tenant-a', targetClaim: 'pg-data' } });
    expect(book.script).toContain("SUP_PVC='fcd-1'");
    expect(book.script).toContain('SUP_NS="${SUP_NS:-tenant-a}"');
    expect(book.stages.map((s: { stage: string }) => s.stage)).toEqual(['discover', 'snapshot', 'remove-source', 'adopt', 'verify', 'cleanup', 'release-snapshot', 'restore-source']);
    // The decision's target claim name is used, and the decided method is reported.
    await call('PUT', `/api/projects/${pid}/storage`, { claimId: PG, decision: { strategy: 'vSphere volume adoption (FCD)', targetPVC: 'pg-data-new' } });
    const renamed = (await call('POST', `/api/projects/${pid}/storage/adoption`, { claimId: PG })).json();
    expect(renamed).toMatchObject({ ok: true, decided: 'vSphere volume adoption (FCD)', settings: { supervisorContext: null, targetClaim: 'pg-data-new' } });

    const none = (await call('POST', `/api/projects/${pid}/storage/adoption`, { claimId: UP })).json();
    expect(none.ok).toBe(false);
    expect(none.script).toBeUndefined();
    expect(none.reasons[0]).toContain('PersistentVolume is not in the inventory');
    const unsafe = (await call('POST', `/api/projects/${pid}/storage/adoption`, { claimId: PG, supervisorContext: '$(id)' })).json();
    expect(unsafe.ok).toBe(false);
    expect((await call('POST', `/api/projects/${pid}/storage/adoption`, {})).statusCode).toBe(400);
    expect((await call('POST', '/api/projects/nope/storage/adoption', { claimId: PG })).statusCode).toBe(404);
    const audit = (await call('GET', '/api/audit?limit=20')).json().items.filter((a: { action: string }) => a.action === 'storage.adoption.runbook');
    expect(audit).toHaveLength(2);   // only written runbooks are recorded
  });
});
