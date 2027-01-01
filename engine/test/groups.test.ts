import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, makeApp } from './helpers.js';
import { stopCommands } from '../src/groupCutover.js';
import { stalledNote } from '../src/groupVelero.js';

let app: FastifyInstance;
afterEach(async () => { await app?.close(); });
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, headers: auth, ...(payload === undefined ? {} : { payload: payload as object }) });

const deploy = (namespace: string, name: string, labels: Record<string, string> = {}, claim?: string) => ({
  apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace, labels },
  spec: { replicas: 1, selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { containers: [{ name: 'c', image: 'r/thing:1' }], ...(claim ? { volumes: [{ name: 'd', persistentVolumeClaim: { claimName: claim } }] } : {}) } } },
});
const source = { kind: 'List', items: [
  { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'shop' } }, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'shop-db' } }, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'tools' } },
  deploy('shop', 'web', { 'app.kubernetes.io/part-of': 'shop' }, 'uploads'),
  deploy('shop-db', 'pg', { 'app.kubernetes.io/part-of': 'shop' }, 'pgdata'),
  deploy('shop', 'cart'), deploy('tools', 'adhoc'),
  { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'uploads', namespace: 'shop' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '20Gi' } } } },
  { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'pgdata', namespace: 'shop-db' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '5Gi' } } } },
] };
const WEB = 'shop/Deployment/web', PG = 'shop-db/Deployment/pg', CART = 'shop/Deployment/cart', ADHOC = 'tools/Deployment/adhoc';

async function project() {
  ({ app } = await makeApp());
  const pid = (await call('POST', '/api/projects', { name: 'groups' })).json().id;
  expect((await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: source })).statusCode).toBe(201);
  return pid;
}

describe('application groups', () => {
  it('suggests groups, creates them, and summarises members and volumes', async () => {
    const pid = await project();
    let list = (await call('GET', `/api/projects/${pid}/groups`)).json();
    expect(list).toMatchObject({ items: [], ungrouped: 4, applications: 4 });
    const suggestions = (await call('GET', `/api/projects/${pid}/groups/suggestions`)).json().items;
    expect(suggestions.map((s: { name: string; scope: string; members: string[] }) => [s.name, s.scope, s.members])).toEqual([
      ['shop', 'multi', [PG, WEB]], ['shop-2', 'namespace', [CART]], ['tools', 'namespace', [ADHOC]]]);

    const created = await call('POST', `/api/projects/${pid}/groups`, { name: ' shop ', scope: 'multi', members: [WEB, PG] });
    expect(created.statusCode, created.body).toBe(201);
    list = (await call('GET', `/api/projects/${pid}/groups`)).json();
    expect(list.ungrouped).toBe(2);
    const g = list.items[0];
    expect(g).toMatchObject({ name: 'shop', scope: 'multi', namespace: null, namespaces: ['shop', 'shop-db'], summary: { workloads: 2, missing: 0 }, volumes: { count: 2, gib: 25, decided: 0 } });
    expect(g.members.map((m: { resource: string; present: boolean }) => [m.resource, m.present])).toEqual([[PG, true], [WEB, true]]);
    expect(g.volumes.items.map((v: { id: string }) => v.id).sort()).toEqual(['shop-db/PersistentVolumeClaim/pgdata', 'shop/PersistentVolumeClaim/uploads']);
    expect(g.volumes.copies).toEqual({ 'No copy': 2 });
    expect(g.logins).toHaveLength(4);   // source and target, for each namespace with a volume
    expect(g.volumes.byMethod).toEqual({ 'rsync-copy': 2 });   // nothing decided: the engine's suggestion, marked as one
    expect(g.volumes.items.every((v: { suggested: boolean }) => v.suggested)).toBe(true);

    // A saved decision replaces the suggestion, and data logins are only asked for where a direct copy is meant.
    const decide = (claimId: string, strategy: string) => call('PUT', `/api/projects/${pid}/storage`, { claimId, decision: { strategy } });
    expect((await decide('shop/PersistentVolumeClaim/uploads', 'Velero/Kopia backup and restore')).statusCode).toBe(200);
    expect((await decide('shop-db/PersistentVolumeClaim/pgdata', 'Application backup/restore')).statusCode).toBe(200);
    let decidedGroup = (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    expect(decidedGroup.volumes).toMatchObject({ decided: 2, byMethod: { 'velero-kopia': 1, 'Application backup/restore': 1 } });
    expect(decidedGroup.volumes.items.map((v: { name: string; method: string; suggested: boolean }) => [v.name, v.method, v.suggested]).sort()).toEqual([['pgdata', 'Application backup/restore', false], ['uploads', 'velero-kopia', false]]);
    // Ways to move the group's volumes, side by side, with what was decided.
    const ways = (await call('GET', `/api/groups/${decidedGroup.id}/methods?copyMiBps=50`)).json();
    expect(ways).toMatchObject({ volumes: 2, copyMiBps: 50, decided: { 'velero-kopia': 1 } });
    const way = (k: string) => ways.methods.find((m: { method: string }) => m.method === k);
    expect(way('rsync-copy')).toMatchObject({ fitsAll: true, passes: 1 });
    expect(way('velero-kopia').downtimeMinutes).toBe(way('rsync-copy').aheadMinutes * 3);   // three passes, all in the downtime
    expect(ways.shortestDowntime).toBe('rsync-copy');
    expect(ways.targetClasses).toEqual([]);   // no target inventory yet
    expect(ways.decidedClasses).toEqual([]);
    expect((await call('GET', '/api/groups/nope/methods')).statusCode).toBe(404);
    expect((await call('GET', `/api/groups/${decidedGroup.id}/methods?copyMiBps=0`)).statusCode).toBe(400);
    expect(decidedGroup.logins).toEqual([]);
    expect((await decide('shop-db/PersistentVolumeClaim/pgdata', 'Rsync volume copy')).statusCode).toBe(200);
    decidedGroup = (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    expect(decidedGroup.volumes.byMethod).toEqual({ 'velero-kopia': 1, 'rsync-copy': 1 });
    expect(decidedGroup.logins.map((l: { namespace: string; side: string }) => [l.namespace, l.side])).toEqual([['shop-db', 'source'], ['shop-db', 'target']]);
    // Grouped workloads are no longer suggested.
    expect((await call('GET', `/api/projects/${pid}/groups/suggestions`)).json().items.map((s: { name: string }) => s.name)).toEqual(['shop-2', 'tools']);
    const audit = (await call('GET', '/api/audit?limit=20')).json().items.map((a: { action: string }) => a.action);
    expect(audit).toContain('group.created');
  });

  it('keeps a one-namespace group to its namespace and a workload to one group', async () => {
    const pid = await project();
    const bad = await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'shop', members: [WEB, PG] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toContain('Not in namespace shop: shop-db/Deployment/pg');
    expect((await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', members: [WEB] })).statusCode).toBe(400);   // no namespace
    expect((await call('POST', `/api/projects/${pid}/groups`, { name: 'x', scope: 'cluster' })).statusCode).toBe(400);
    expect((await call('POST', `/api/projects/${pid}/groups`, { name: 'x', scope: 'multi', members: ['nope/Deployment/x'] })).json().message).toContain('Not workloads of this project');
    const id = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'namespace', namespace: 'shop', members: [WEB] })).json().id;
    expect((await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'multi' })).statusCode).toBe(409);   // name taken
    const second = await call('POST', `/api/projects/${pid}/groups`, { name: 'other', scope: 'multi', members: [WEB, CART] });
    expect(second.statusCode).toBe(409);
    expect(second.json().message).toContain('shop/Deployment/web (shop)');

    // Switching the group to several namespaces lets it take the database; switching back is refused while it spans two.
    expect((await call('PUT', `/api/groups/${id}`, { name: 'shop', scope: 'multi', members: [WEB, PG] })).statusCode).toBe(200);
    expect((await call('PUT', `/api/groups/${id}`, { name: 'shop', scope: 'namespace', namespace: 'shop', members: [WEB, PG] })).statusCode).toBe(400);
    expect((await call('PUT', `/api/groups/${id}`, { name: 'shop' , scope: 'multi' })).statusCode).toBe(400);   // members are required on replace
    let g = (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    expect(g).toMatchObject({ scope: 'multi', namespaces: ['shop', 'shop-db'] });
    expect((await call('PUT', `/api/groups/${id}`, { name: 'storefront', scope: 'namespace', namespace: 'shop', members: [WEB, CART] })).statusCode).toBe(200);
    g = (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    expect(g).toMatchObject({ name: 'storefront', scope: 'namespace', namespace: 'shop', summary: { workloads: 2 }, volumes: { count: 1 } });

    // A workload that left the inventory stays listed as missing; deleting the group frees its workloads.
    await call('POST', `/api/projects/${pid}/snapshots`, { side: 'source', inventory: { kind: 'List', items: source.items.filter(i => !(i.kind === 'Deployment' && i.metadata.name === 'cart')) } });
    g = (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    expect(g.summary.missing).toBe(1);
    // Archiving keeps the group and its record; the project list counts it.
    expect((await call('POST', `/api/groups/${id}/archive`)).json().archivedAt).toBeTruthy();
    g = (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    expect(g.archivedAt).toBeTruthy();
    expect(g.history).toEqual([]);
    const listed = (await call('GET', '/api/projects')).json().items.find((x: { id: string }) => x.id === pid);
    expect(listed.summary).toMatchObject({ groups: 1, archived: 1, cutOver: 0, cutoversOpen: 0, source: null, target: null });
    expect(listed.summary.inventoryAt).toBeTruthy();
    expect((await call('POST', `/api/groups/${id}/unarchive`)).json().archivedAt).toBeNull();
    expect((await call('POST', '/api/groups/nope/archive')).statusCode).toBe(404);
    expect((await call('DELETE', `/api/groups/${id}`)).statusCode).toBe(204);
    expect((await call('DELETE', `/api/groups/${id}`)).statusCode).toBe(404);
    expect((await call('GET', `/api/projects/${pid}/groups`)).json().items).toHaveLength(0);
    expect((await call('GET', '/api/projects/nope/groups')).statusCode).toBe(404);
  });

  it('decides the method for all of a group\'s volumes at once, keeping what else was recorded', async () => {
    const pid = await project();
    const gid = (await call('POST', `/api/projects/${pid}/groups`, { name: 'shop', scope: 'multi', members: ['shop/Deployment/web', 'shop-db/Deployment/pg'] })).json().id;
    await call('PUT', `/api/projects/${pid}/storage`, { claimId: 'shop/PersistentVolumeClaim/uploads', decision: { strategy: 'Rsync volume copy', owner: 'storage team' } });
    expect((await call('POST', `/api/groups/${gid}/method`, { method: 'zero-copy' })).statusCode).toBe(400);
    expect((await call('POST', `/api/groups/${gid}/method`, { method: 'velero-kopia', targetClass: 'Not A Class' })).statusCode).toBe(400);
    expect((await call('POST', '/api/groups/nope/method', { method: 'velero-kopia' })).statusCode).toBe(404);
    expect((await call('POST', `/api/groups/${gid}/method`, { method: 'velero-kopia', targetClass: 'fast' })).json()).toEqual({ method: 'velero-kopia', volumes: 2, kept: 0 });
    const rows = (await call('GET', `/api/projects/${pid}/storage`)).json().rows as { id: string; decision: Record<string, string> }[];
    const of = (id: string) => rows.find(r => r.id === id)?.decision;
    expect(of('shop/PersistentVolumeClaim/uploads')).toEqual({ strategy: 'Velero/Kopia backup and restore', targetClass: 'fast', owner: 'storage team' });
    expect(of('shop-db/PersistentVolumeClaim/pgdata')).toEqual({ strategy: 'Velero/Kopia backup and restore', targetClass: 'fast' });
    const g = (await call('GET', `/api/projects/${pid}/groups`)).json().items[0];
    expect(g.volumes.byMethod).toEqual({ 'velero-kopia': 2 });
    // Switching back keeps the class that was chosen.
    expect((await call('POST', `/api/groups/${gid}/method`, { method: 'rsync-copy' })).statusCode).toBe(200);
    expect((await call('GET', `/api/groups/${gid}/methods`)).json()).toMatchObject({ decided: { 'rsync-copy': 2 }, decidedClasses: ['fast'] });
    const audit = (await call('GET', '/api/audit?limit=50')).json().items.map((a: { action: string }) => a.action);
    expect(audit).toContain('group.method');
  });

  it('lists the commands that stop a group, dealing with what manages a workload first', () => {
    const members = ['ch/Deployment/operator', 'ch/StatefulSet/chi-a', 'ch/StatefulSet/keeper', 'shop/CronJob/nightly', 'shop/Deployment/web'];
    expect(stopCommands('src', members, {}, ['ch', 'shop'])).toEqual([
      'kubectl --context src -n ch scale deployment/operator --replicas=0', 'kubectl --context src -n ch scale statefulset/chi-a --replicas=0', 'kubectl --context src -n ch scale statefulset/keeper --replicas=0', 'kubectl --context src -n shop scale deployment/web --replicas=0',
      'kubectl --context src -n ch get pods   # repeat until none is left; finished Job Pods may stay', 'kubectl --context src -n shop get pods   # repeat until none is left; finished Job Pods may stay']);
    const managed = {
      'ch/Deployment/operator': { by: 'flux' as const, kind: 'HelmRelease', name: 'c1-operator', namespace: 'vmware-system-helm' },
      'ch/StatefulSet/chi-a': { by: 'operator' as const, kind: 'ClickHouseInstallation', name: 'clickhouse', namespace: 'ch' },
      'ch/StatefulSet/keeper': { by: 'operator' as const, kind: 'ClickHouseKeeperInstallation', name: 'clickhouse', namespace: 'ch' },
      'shop/Deployment/web': { by: 'argocd' as const, kind: 'Application', name: 'shop', namespace: null },
    };
    const lines = stopCommands('src', members, managed, ['ch']);
    expect(lines[0]).toContain('HelmRelease vmware-system-helm/c1-operator');
    expect(lines[1]).toBe(`kubectl --context src -n vmware-system-helm patch helmrelease c1-operator --type merge -p '{"spec":{"suspend":true}}'`);
    expect(lines[2]).toContain('Argo CD application shop');
    expect(lines.slice(3, 5)).toEqual(['kubectl --context src -n ch scale deployment/operator --replicas=0', 'kubectl --context src -n shop scale deployment/web --replicas=0']);
    expect(lines[5]).toContain('ClickHouseInstallation/clickhouse, ClickHouseKeeperInstallation/clickhouse: an operator runs the workloads below');
    expect(lines.slice(6)).toEqual(['kubectl --context src -n ch scale statefulset/chi-a --replicas=0', 'kubectl --context src -n ch scale statefulset/keeper --replicas=0', 'kubectl --context src -n ch get pods   # repeat until none is left; finished Job Pods may stay']);
    expect(stopCommands('src', ['shop/CronJob/nightly'], {}, ['shop'])).toEqual([]);
    // A manager whose name is not a plain Kubernetes name is described, never put into a command.
    expect(stopCommands('src', ['a/Deployment/x'], { 'a/Deployment/x': { by: 'flux', kind: 'HelmRelease', name: 'x; rm', namespace: 'a' } }, ['a']).filter(l => l.includes('patch'))).toEqual([]);
  });

  it('says when a running move has reported the same thing for a long time', () => {
    expect(stalledNote('Backup in progress', 9 * 60 * 1000, 'src', 'dst', 'velero')).toBe('Backup in progress');
    const note = stalledNote('Backup in progress', 25 * 60 * 1000 + 5, 'src', 'dst', 'velero');
    expect(note.startsWith('Backup in progress · No change for 25 minutes.')).toBe(true);
    expect(note).toContain('kubectl --context src -n velero get datauploads');
    expect(note).toContain('kubectl --context dst -n velero get datadownloads');
  });
});
