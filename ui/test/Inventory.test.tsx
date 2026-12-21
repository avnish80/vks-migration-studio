import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../src/App';

type Reply = { status: number; body: unknown };
function mockApi(routes: Record<string, (init?: RequestInit) => Reply>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const key = `${init?.method ?? 'GET'} ${url}`;
    const handler = routes[key] ?? (url === '/api/version' ? () => ({ status: 200, body: { version: 't', coreModules: [] } })
      : key.startsWith('GET ') && url.endsWith('/groups') ? () => ({ status: 200, body: { ungrouped: 0, applications: 0, items: [] } })
      : key.startsWith('GET ') && url.endsWith('/groups/suggestions') ? () => ({ status: 200, body: { items: [] } })
      : key.startsWith('GET ') && url.endsWith('/source-profile') ? () => ({ status: 200, body: { snapshotId: null } }) : undefined);
    const { status, body } = handler ? handler(init) : { status: 404, body: { message: `no mock for ${key}` } };
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }));
  return calls;
}
const project = { id: 'p1', name: 'Payments', description: '', sourceClusterId: 'c1', targetClusterId: null, createdAt: '', updatedAt: '' };
const cluster = { id: 'c1', contextName: 'lab-source', name: 'lab-source', role: 'source', clusterUid: '11111111-aaaa', lastSeenAt: new Date().toISOString(), lastError: null, createdAt: '' };

beforeEach(() => { localStorage.setItem('vks-migration-studio.token', 'tok'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.history.replaceState(null, '', '/'); });

describe('clusters page', () => {
  it('registers a context and explains a missing kubeconfig', async () => {
    window.history.replaceState(null, '', '/clusters');
    let registered = false;
    const calls = mockApi({
      'GET /api/clusters': () => ({ status: 200, body: { items: registered ? [cluster] : [] } }),
      'GET /api/kube/contexts': () => ({ status: 200, body: { items: [{ name: 'lab-source', cluster: 'c', server: 'https://lab:6443', namespace: '', current: true, registered }] } }),
      'POST /api/clusters': () => { registered = true; return { status: 201, body: cluster }; },
    });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add as source' }));
    expect(await screen.findByText(/Reachable/)).toBeTruthy();
    expect(JSON.parse(String(calls.find(c => c.init?.method === 'POST')!.init!.body))).toEqual({ contextName: 'lab-source', role: 'source' });
  });

  it('shows guidance when the engine has no kubeconfig', async () => {
    window.history.replaceState(null, '', '/clusters');
    mockApi({
      'GET /api/clusters': () => ({ status: 200, body: { items: [] } }),
      'GET /api/kube/contexts': () => ({ status: 503, body: { error: 'NoKubeconfig', message: 'No kubeconfig is available to the engine.' } }),
    });
    render(<App />);
    expect(await screen.findByText('No kubeconfig is available to the engine.')).toBeTruthy();
    expect(screen.getByText(/Load demo inventory/)).toBeTruthy();
  });
});

describe('project page', () => {
  const base = {
    'GET /api/projects/p1': () => ({ status: 200, body: project }),
    'GET /api/clusters': () => ({ status: 200, body: { items: [cluster] } }),
    'GET /api/projects/p1/snapshots': () => ({ status: 200, body: { items: [] } }),
  };

  it('starts a collection and shows its progress', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=applications');
    let jobs: unknown[] = [];
    const calls = mockApi({
      ...base,
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: null, findingsBySeverity: {}, estateFindings: 0, items: [] } }),
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: jobs } }),
      'POST /api/projects/p1/collect': () => { jobs = [{ id: 'j1', type: 'collect', state: 'Running', progress: 'Collecting inventory', result: null, error: null }]; return { status: 202, body: { jobId: 'j1' } }; },
    });
    render(<App />);
    const buttons = await screen.findAllByRole('button', { name: 'Collect inventory' });
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);   // no target cluster chosen
    fireEvent.click(buttons[0]!);
    expect(await screen.findByText('Collecting inventory')).toBeTruthy();
    expect(JSON.parse(String(calls.find(c => c.url === '/api/projects/p1/collect')!.init!.body))).toEqual({ side: 'source' });
  });

  it('shows a collection paused on an expired login and resumes it', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=applications');
    let jobs: unknown[] = [{ id: 'j9', type: 'collect', state: 'Paused', progress: null, result: null, error: 'Paused: the login for context lab-source was rejected (expired or revoked).', updatedAt: '' }];
    const calls = mockApi({
      ...base,
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: null, findingsBySeverity: {}, estateFindings: 0, items: [] } }),
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: jobs } }),
      'POST /api/jobs/j9/resume': () => { jobs = [{ id: 'j9', type: 'collect', state: 'Running', progress: 'Collecting inventory', result: null, error: null }]; return { status: 202, body: {} }; },
    });
    render(<App />);
    expect(await screen.findByText(/login for context lab-source was rejected/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();   // a pause is not an error
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(await screen.findByText('Collecting inventory')).toBeTruthy();
    expect(calls.some(c => c.url === '/api/jobs/j9/resume' && c.init?.method === 'POST')).toBe(true);
  });

  it('reports a collection that fails immediately', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=applications');
    let jobs: unknown[] = [];
    mockApi({
      ...base,
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: null, findingsBySeverity: {}, estateFindings: 0, items: [] } }),
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: jobs } }),
      'POST /api/projects/p1/collect': () => { jobs = [{ id: 'j1', type: 'collect', state: 'Failed', progress: null, result: null, error: 'The cluster API server could not be reached from where the engine runs.', updatedAt: new Date(Date.now() + 1000).toISOString() }]; return { status: 202, body: { jobId: 'j1' } }; },
    });
    render(<App />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Collect inventory' }))[0]!);
    expect((await screen.findByRole('alert')).textContent).toContain('could not be reached');
  });

  it('lists workloads, filters them and opens findings', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=applications');
    mockApi({
      ...base,
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: 's', findingsBySeverity: {}, estateFindings: 2, items: [
        { id: 'w1', resource: 'app/Deployment/web', kind: 'Deployment', namespace: 'app', name: 'web', state: 'Blocked', blockers: 1, reviews: 0, updatedAt: '' },
        { id: 'w2', resource: 'app/Deployment/api', kind: 'Deployment', namespace: 'app', name: 'api', state: 'Assessed', blockers: 0, reviews: 1, updatedAt: '' }] } }),
      'GET /api/projects/p1/workloads/w1': () => ({ status: 200, body: { id: 'w1', resource: 'app/Deployment/web', kind: 'Deployment', namespace: 'app', name: 'web', state: 'Blocked', edges: [],
        findings: [{ id: 'F1', resource: 'app/Deployment/web', severity: 'Blocker', category: 'Storage', title: 'Node-local storage', evidence: 'hostPath /data', action: 'Move to a PVC', validation: '' }] } }),
    });
    render(<App />);
    expect(await screen.findByText('web')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Filter by state'), { target: { value: 'Assessed' } });
    await waitFor(() => expect(screen.queryByText('web')).toBeNull());
    fireEvent.change(screen.getByLabelText('Filter by state'), { target: { value: '' } });
    fireEvent.click(await screen.findByText('web'));
    expect(await screen.findByText('Node-local storage')).toBeTruthy();
    expect(screen.getByText(/Move to a PVC/)).toBeTruthy();
  });

  it('keeps platform add-ons apart from applications, and lets the operator reclassify', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=applications');
    let manager: string | null = null;
    const list = () => ({ status: 200, body: { snapshotId: 's', findingsBySeverity: {}, estateFindings: 0, items: [
      { id: 'w1', resource: 'shop/Deployment/web', kind: 'Deployment', namespace: 'shop', name: 'web', state: 'Assessed', blockers: 0, reviews: 1, updatedAt: '', platform: null, platformDetected: null, platformOverride: null },
      { id: 'w2', resource: 'cert-manager/Deployment/cert-manager', kind: 'Deployment', namespace: 'cert-manager', name: 'cert-manager', state: 'Assessed', blockers: 0, reviews: 2, updatedAt: '',
        platform: manager === 'app' ? null : 'cert-manager add-on (namespace cert-manager)', platformDetected: 'cert-manager add-on (namespace cert-manager)', platformOverride: manager }] } });
    const calls = mockApi({
      ...base,
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/workloads': list,
      'GET /api/projects/p1/workloads/w2': () => ({ status: 200, body: { id: 'w2', resource: 'cert-manager/Deployment/cert-manager', kind: 'Deployment', namespace: 'cert-manager', name: 'cert-manager', state: 'Assessed', edges: [], findings: [] } }),
      'PUT /api/projects/p1/workloads/w2/classification': () => { manager = 'app'; return { status: 200, body: {} }; },
      'GET /api/projects/p1/workloads/w2/pilot': () => ({ status: 200, body: { workload: '', state: '', containers: [], plan: null, planInputs: null, runs: [], target: null } }),
    });
    render(<App />);
    expect(await screen.findByText('web')).toBeTruthy();
    expect(screen.queryByLabelText('Open cert-manager/cert-manager')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Platform add-ons (1)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Platform add-ons (1)' }));
    fireEvent.click(await screen.findByLabelText('Open cert-manager/cert-manager'));
    fireEvent.click(await screen.findByText('Treat as an application'));
    await waitFor(() => expect(JSON.parse(String(calls.find(c => c.url.endsWith('/w2/classification'))?.init?.body ?? '{}'))).toEqual({ as: 'app' }));
    expect(await screen.findByRole('tab', { name: 'Applications (2)' })).toBeTruthy();
  });
});

describe('audit export', () => {
  it('downloads the trail with the token, and reports a failure', async () => {
    window.history.replaceState(null, '', '/audit');
    let fail = false;
    const calls = mockApi({
      'GET /api/audit?limit=200': () => ({ status: 200, body: { items: [] } }),
      'GET /api/audit/export?format=csv': () => fail ? { status: 400, body: { message: 'since and until must be valid dates' } } : { status: 200, body: 'seq,at' },
    });
    const created = vi.fn(() => 'blob:export');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    const call = calls.find(c => c.url === '/api/audit/export?format=csv')!;
    expect(new Headers(call.init?.headers).get('authorization')).toBe('Bearer tok');
    expect(created).toHaveBeenCalledTimes(1);
    fail = true;
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect((await screen.findByRole('alert')).textContent).toContain('valid dates');
    click.mockRestore();
  });
});

describe('stateful data', () => {
  it('shows each volume with its recommended method and records a decision', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=data');
    const row = { id: 'app/PersistentVolumeClaim/pg-data', kind: 'PersistentVolumeClaim', namespace: 'app', name: 'pg-data', request: '100Gi', gib: 100, accessModes: ['ReadWriteOnce'], volumeMode: 'Filesystem',
      sourceClass: 'vsan', driver: 'csi.vsphere.vmware.com', consumers: ['app/Deployment/pg'], application: { name: 'PostgreSQL', how: 'replication', evidence: 'image postgres:16' },
      method: 'app-replication', label: 'Application replication', strategy: 'Application replication', downtime: 'Minimal', reasons: ['PostgreSQL (image postgres:16): use replication.'], cautions: [], prerequisites: ['A replica on the target'], alternatives: ['fcd-adoption'],
      targetClass: { name: 'vsan', provisioner: 'csi.vsphere.vmware.com', why: 'same name as the source' }, copyHours: null, decision: {}, status: 'No decision', missing: [], blockers: [], unknowns: [] };
    let saved: unknown;
    const calls = mockApi({
      'GET /api/projects/p1': () => ({ status: 200, body: { id: 'p1', name: 'P', description: '', sourceClusterId: null, targetClusterId: null, createdAt: '', updatedAt: '' } }),
      'GET /api/clusters': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/snapshots': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: 's', findingsBySeverity: {}, estateFindings: 0, items: [{ id: 'w1', resource: 'app/Deployment/pg', kind: 'Deployment', namespace: 'app', name: 'pg', state: 'Assessed', blockers: 0, reviews: 0, updatedAt: '', platform: null, platformDetected: null, platformOverride: null }] } }),
      'GET /api/projects/p1/storage?copyMiBps=100': () => ({ status: 200, body: { sourceSnapshotId: 's', targetSnapshotId: 't', copyMiBps: 100, strategies: ['Application replication', 'Rsync volume copy'], targetClasses: [{ name: 'vsan', provisioner: 'csi.vsphere.vmware.com', default: true }],
        totals: { 'app-replication': { volumes: 1, gib: 100 } }, gaps: [], groups: [], rows: [saved ? { ...row, decision: saved, status: 'Plan incomplete' } : row] } }),
      'PUT /api/projects/p1/storage': init => { saved = JSON.parse(String(init?.body)).decision; return { status: 200, body: {} }; },
    });
    render(<App />);
    fireEvent.click(await screen.findByLabelText('Open app/pg-data'));
    expect(await screen.findByText(/PostgreSQL \(image postgres:16\)/)).toBeTruthy();
    expect((screen.getByLabelText('Method') as HTMLSelectElement).value).toBe('Application replication');
    expect((screen.getByLabelText('Source and target vCenter') as HTMLSelectElement).value).toBe('unknown');
    expect((screen.getByLabelText('Target StorageClass') as HTMLSelectElement).value).toBe('vsan');
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: 'db team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save decision' }));
    await waitFor(() => expect(saved).toMatchObject({ owner: 'db team', strategy: 'Application replication', targetClass: 'vsan' }));
    expect(JSON.parse(String(calls.find(c => c.init?.method === 'PUT')!.init!.body)).claimId).toBe('app/PersistentVolumeClaim/pg-data');
    expect(await screen.findByText('Plan incomplete')).toBeTruthy();
  });

  it('shows the source platform and what will not carry over, grouped with a count', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=platform');
    mockApi({
      'GET /api/projects/p1': () => ({ status: 200, body: { id: 'p1', name: 'P', description: '', sourceClusterId: null, targetClusterId: null, createdAt: '', updatedAt: '' } }),
      'GET /api/clusters': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/snapshots': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: 's', findingsBySeverity: {}, estateFindings: 0, items: [{ id: 'w1', resource: 'shop/Deployment/web', kind: 'Deployment', namespace: 'shop', name: 'web', state: 'Assessed', blockers: 0, reviews: 0, updatedAt: '', platform: null, platformDetected: null, platformOverride: null }] } }),
      'GET /api/projects/p1/storage?copyMiBps=100': () => ({ status: 200, body: { sourceSnapshotId: 's', targetSnapshotId: null, copyMiBps: 100, vcenter: null, strategies: [], targetClasses: [], totals: {}, gaps: [], groups: [], rows: [] } }),
      'GET /api/projects/p1/source-profile': () => ({ status: 200, body: { snapshotId: 's', collectedAt: '2026-12-20T00:00:00Z',
        platform: { id: 'openshift', label: 'Red Hat OpenShift on AWS (ROSA or self-managed)', confidence: 'high', evidence: ['The cluster serves OpenShift APIs.', 'Nodes run on AWS.'], infrastructure: 'AWS', kubernetesVersion: 'v1.27.6+f67aeb3', platformVersion: '4.14' },
        summary: { blockers: 3, reviews: 1, info: 0, findings: 4 },
        groups: [
          { key: 'ocp-route', severity: 'Blocker', area: 'Traffic', title: 'Route has no equivalent object on VKS', action: 'Replace with an Ingress.', count: 3, namespaces: ['shop'], resources: [{ resource: 'shop/Route/web', detail: 'host shop.example.com · TLS edge' }, { resource: 'shop/Route/api', detail: 'no TLS' }] },
          { key: 'ocp-buildconfig', severity: 'Review', area: 'Builds', title: 'Image builds run on OpenShift', action: 'Move the build to your CI.', count: 1, namespaces: ['shop'], resources: [{ resource: 'shop/BuildConfig/web', detail: 'Source build' }] },
        ],
        byNamespace: { shop: { blockers: 3, reviews: 1, info: 0 } }, coverage: ['Secrets and ConfigMaps are not read.'], truncated: false } }),
    });
    render(<App />);
    expect(await screen.findByText(/3 to replace, 1 to review/)).toBeTruthy();
    expect(screen.getByText(/recognised with confidence · version 4\.14 · Kubernetes v1\.27\.6\+f67aeb3/)).toBeTruthy();
    expect(screen.getByText('Route has no equivalent object on VKS')).toBeTruthy();
    expect(screen.getByText('3 places')).toBeTruthy();
    expect(screen.getByText('shop/Route/web')).toBeTruthy();
    expect(screen.getByText('and 1 more')).toBeTruthy();
    expect(screen.getByText('Secrets and ConfigMaps are not read.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Area'), { target: { value: 'Builds' } });
    expect(screen.queryByText('Route has no equivalent object on VKS')).toBeNull();
    expect(screen.getByText('Image builds run on OpenShift')).toBeTruthy();
  });

  it('writes the adoption runbook for a volume decided as zero-copy, or says why not', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=data');
    const row = { id: 'app/PersistentVolumeClaim/data', kind: 'PersistentVolumeClaim', namespace: 'app', name: 'data', request: '5Gi', gib: 5, accessModes: ['ReadWriteOnce'], volumeMode: 'Filesystem',
      sourceClass: 'vsan', driver: 'csi.vsphere.vmware.com', consumers: ['app/Deployment/web'], application: null,
      method: 'fcd-adoption', label: 'Zero-copy adoption', strategy: 'vSphere volume adoption (FCD)', downtime: 'Minutes', reasons: ['VKS volume backed by a vSphere disk.'], cautions: [], prerequisites: [], alternatives: ['rsync-copy'],
      targetClass: { name: 'vsan', provisioner: 'csi.vsphere.vmware.com', why: 'same name as the source' }, copyHours: null, decision: { strategy: 'vSphere volume adoption (FCD)', targetClass: 'vsan' }, status: 'Plan incomplete', missing: [], blockers: [], unknowns: [] };
    let refuse = false;
    const calls = mockApi({
      'GET /api/projects/p1': () => ({ status: 200, body: { id: 'p1', name: 'P', description: '', sourceClusterId: null, targetClusterId: null, createdAt: '', updatedAt: '' } }),
      'GET /api/clusters': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/snapshots': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: 's', findingsBySeverity: {}, estateFindings: 0, items: [{ id: 'w1', resource: 'app/Deployment/web', kind: 'Deployment', namespace: 'app', name: 'web', state: 'Assessed', blockers: 0, reviews: 0, updatedAt: '', platform: null, platformDetected: null, platformOverride: null }] } }),
      'GET /api/projects/p1/storage?copyMiBps=100': () => ({ status: 200, body: { sourceSnapshotId: 's', targetSnapshotId: 't', copyMiBps: 100, vcenter: 'same', strategies: ['vSphere volume adoption (FCD)', 'Rsync volume copy'], targetClasses: [{ name: 'vsan', provisioner: 'csi.vsphere.vmware.com', default: true }],
        totals: { 'fcd-adoption': { volumes: 1, gib: 5 } }, gaps: [], groups: [], rows: [row] } }),
      'POST /api/projects/p1/storage/adoption': () => ({ status: 200, body: refuse
        ? { claimId: row.id, ok: false, reasons: ['The source is not a VKS cluster.'], reference: 'https://example.test/procedure', decided: row.decision.strategy, facts: null }
        : { claimId: row.id, ok: true, reasons: [], reference: 'https://example.test/procedure', decided: row.decision.strategy, filename: 'adopt-app-data.sh', script: '#!/usr/bin/env bash\n',
          facts: { namespace: 'app', claim: 'data', volume: 'pvc-1', supervisorClaim: 'sup-claim-1', size: '5Gi', fsType: 'ext4', consumers: ['app/Deployment/web'] },
          cautions: ['There is no second copy of the data.'], settings: { sourceContext: 's', targetContext: 't', supervisorContext: 'sup', supervisorNamespace: 'tenant-a', snapshotClass: 'volumesnapshotclass-delete', targetNamespace: 'app', targetClaim: 'data' },
          stages: [{ stage: 'discover', title: 'Read the chain and check it', detail: 'Changes nothing.', command: 'bash adopt-app-data.sh discover' }, { stage: 'remove-source', title: 'Remove the source claim', detail: 'Asks first.', command: 'bash adopt-app-data.sh remove-source' }] } }),
    });
    render(<App />);
    fireEvent.click(await screen.findByLabelText('Open app/data'));
    expect(await screen.findByText('Adopt the disk (zero-copy)')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Supervisor context (optional)'), { target: { value: ' sup ' } });
    fireEvent.change(screen.getByLabelText('Supervisor namespace of both clusters (optional)'), { target: { value: 'tenant-a' } });
    fireEvent.click(screen.getByRole('button', { name: 'Write the runbook' }));
    expect(await screen.findByRole('button', { name: 'Download adopt-app-data.sh' })).toBeTruthy();
    expect(JSON.parse(String(calls.find(c => c.init?.method === 'POST')!.init!.body))).toEqual({ claimId: row.id, supervisorContext: 'sup', supervisorNamespace: 'tenant-a' });
    expect(screen.getByText('bash adopt-app-data.sh remove-source')).toBeTruthy();
    expect(screen.getByText('There is no second copy of the data.')).toBeTruthy();
    expect(screen.getByText(/Supervisor claim sup-claim-1/)).toBeTruthy();
    refuse = true;
    fireEvent.click(screen.getByRole('button', { name: 'Write the runbook' }));
    expect(await screen.findByText('The source is not a VKS cluster.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Download adopt-app-data.sh' })).toBeNull();
  });

  it('creates a suggested group, and keeps a one-namespace group to its namespace', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=groups');
    const w = (namespace: string, name: string) => ({ id: `${namespace}-${name}`, resource: `${namespace}/Deployment/${name}`, kind: 'Deployment', namespace, name, state: 'Assessed', blockers: 0, reviews: 0, updatedAt: '', platform: null, platformDetected: null, platformOverride: null });
    const member = (resource: string) => { const [namespace, kind, name] = resource.split('/'); return { resource, namespace, kind, name, present: true, workloadId: null, state: 'Assessed', blockers: 0, reviews: 0, plan: null, run: null }; };
    let groups: Record<string, unknown>[] = [];
    const sent: { method: string; body: Record<string, unknown> }[] = [];
    const view = (id: string, b: Record<string, unknown>) => { const members = (b.members as string[]).map(member); return { id, name: b.name, scope: b.scope, namespace: b.namespace ?? null, namespaces: [...new Set(members.map(m => m.namespace))].sort(), members,
      summary: { workloads: members.length, missing: 0, blocked: 0, review: 0, states: {} }, volumes: { count: 0, gib: 0, decided: 0, byMethod: {}, copies: {}, items: [] }, logins: [], lastAction: null }; };
    mockApi({
      'GET /api/projects/p1': () => ({ status: 200, body: { id: 'p1', name: 'P', description: '', sourceClusterId: null, targetClusterId: null, createdAt: '', updatedAt: '' } }),
      'GET /api/clusters': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/snapshots': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: 's', findingsBySeverity: {}, estateFindings: 0, items: [w('shop', 'web'), w('shop', 'cart'), w('shop-db', 'pg')] } }),
      'GET /api/projects/p1/groups': () => ({ status: 200, body: { ungrouped: 3 - groups.reduce((n, g) => n + (g.members as unknown[]).length, 0), applications: 3, items: groups } }),
      'GET /api/projects/p1/groups/suggestions': () => ({ status: 200, body: { items: groups.length ? [] : [{ name: 'shop', scope: 'namespace', namespace: 'shop', namespaces: ['shop'], members: ['shop/Deployment/web'], reason: 'Everything else in namespace shop' }] } }),
      'POST /api/projects/p1/groups': init => { const body = JSON.parse(String(init?.body)); sent.push({ method: 'POST', body }); groups = [view('g1', body)]; return { status: 201, body: { id: 'g1' } }; },
      'PUT /api/groups/g1': init => { const body = JSON.parse(String(init?.body)); sent.push({ method: 'PUT', body }); groups = [view('g1', body)]; return { status: 200, body: { id: 'g1' } }; },
    });
    render(<App />);
    expect(await screen.findByText(/3 of 3 applications not in a group/)).toBeTruthy();
    fireEvent.click(await screen.findByLabelText('Create group shop'));
    expect(await screen.findByText('One namespace: shop')).toBeTruthy();
    expect(sent[0]).toEqual({ method: 'POST', body: { name: 'shop', scope: 'namespace', namespace: 'shop', members: ['shop/Deployment/web'] } });

    // A group is worked on from its own page; its definition is behind Edit group.
    fireEvent.click(screen.getByLabelText('Open group shop'));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit group' }));
    expect(window.location.search).toBe('?project=p1&group=g1');
    // One namespace: only that namespace's workloads are offered.
    expect(await screen.findByLabelText(/^shop\/cart Deployment/)).toBeTruthy();
    expect(screen.queryByLabelText(/^shop-db\/pg Deployment/)).toBeNull();
    fireEvent.click(screen.getByLabelText('Several namespaces'));
    fireEvent.click(screen.getByLabelText(/^shop-db\/pg Deployment/));
    // Back to one namespace with a member outside it: saving is held until it is removed.
    fireEvent.click(screen.getByLabelText('One namespace'));
    expect(screen.getByText(/1 member is outside namespace shop/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save group' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Several namespaces'));
    fireEvent.click(screen.getByRole('button', { name: 'Save group' }));
    expect(await screen.findByText('Several namespaces: shop, shop-db')).toBeTruthy();
    expect(sent[1]).toEqual({ method: 'PUT', body: { name: 'shop', scope: 'multi', namespace: null, members: ['shop/Deployment/web', 'shop-db/Deployment/pg'] } });
  });

  it('prepares a copy, runs it, and asks for the claim before the final copy', async () => {
    window.history.replaceState(null, '', '/estate?project=p1&tab=data');
    const row = { id: 'app/PersistentVolumeClaim/uploads', kind: 'PersistentVolumeClaim', namespace: 'app', name: 'uploads', request: '20Gi', gib: 20, accessModes: ['ReadWriteOnce'], volumeMode: 'Filesystem',
      sourceClass: 'nfs', driver: 'nfs.csi.k8s.io', consumers: [], application: null, method: 'rsync-copy', label: 'Direct copy', strategy: 'Rsync volume copy', downtime: 'Short', reasons: ['File volume.'], cautions: [], prerequisites: [], alternatives: [],
      targetClass: { name: 'vsan', provisioner: 'csi.vsphere.vmware.com', why: 'default' }, copyHours: 0.1, decision: { strategy: 'Rsync volume copy', targetClass: 'vsan' }, status: 'Plan incomplete', missing: [], blockers: [], unknowns: [] };
    const base = { id: 'k1', projectId: 'p1', claimId: row.id, namespace: 'app', claim: 'uploads', targetClass: 'vsan', options: { nonRoot: true, strategy: 'loadbalancer' }, detail: null, attempts: 0, seededAt: null, createdAt: '', updatedAt: '',
      logins: [{ side: 'source', context: 's-data-app', present: true, command: 'scripts/data-kubeconfig.sh s app source' }, { side: 'target', context: 't-data-app', present: true, command: 'scripts/data-kubeconfig.sh t app target' }], log: [], history: [] };
    let copy: Record<string, unknown> | null = null;
    const sent: Record<string, unknown> = {};
    mockApi({
      'GET /api/projects/p1': () => ({ status: 200, body: { id: 'p1', name: 'P', description: '', sourceClusterId: null, targetClusterId: null, createdAt: '', updatedAt: '' } }),
      'GET /api/clusters': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/snapshots': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/jobs': () => ({ status: 200, body: { items: [] } }),
      'GET /api/projects/p1/workloads': () => ({ status: 200, body: { snapshotId: 's', findingsBySeverity: {}, estateFindings: 0, items: [{ id: 'w1', resource: 'app/Deployment/pg', kind: 'Deployment', namespace: 'app', name: 'pg', state: 'Assessed', blockers: 0, reviews: 0, updatedAt: '', platform: null, platformDetected: null, platformOverride: null }] } }),
      'GET /api/projects/p1/storage?copyMiBps=100': () => ({ status: 200, body: { sourceSnapshotId: 's', targetSnapshotId: 't', copyMiBps: 100, vcenter: null, strategies: ['Rsync volume copy'], targetClasses: [{ name: 'vsan', provisioner: 'csi.vsphere.vmware.com', default: true }],
        totals: { 'rsync-copy': { volumes: 1, gib: 20 } }, gaps: [], groups: [], rows: [row] } }),
      'GET /api/projects/p1/copies': () => ({ status: 200, body: { items: copy ? [copy] : [] } }),
      'GET /api/copies/k1': () => ({ status: 200, body: copy }),
      'POST /api/projects/p1/copies': init => { sent.create = JSON.parse(String(init?.body)); copy = { ...base, state: 'Ready', actions: ['seed', 'final', 'discard'] }; return { status: 201, body: copy }; },
      'POST /api/copies/k1/seed': () => { copy = { ...base, state: 'Seeded', attempts: 1, seededAt: '2026-12-18T01:00:00Z', actions: ['seed', 'final', 'discard'], log: ['copied'], history: [{ n: 1, phase: 'seed', status: 'Passed', startedAt: '2026-12-18T01:00:00Z', finishedAt: null, reason: null, seconds: 12, targetCreated: true }] }; return { status: 202, body: copy }; },
      'POST /api/copies/k1/final': init => { sent.final = JSON.parse(String(init?.body)); copy = { ...base, state: 'Finalizing', attempts: 2, actions: [], history: [] }; return { status: 202, body: copy }; },
    });
    render(<App />);
    fireEvent.click(await screen.findByLabelText('Open app/uploads'));
    fireEvent.click(await screen.findByLabelText(/^As root, and relax Pod Security/));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare copy' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy now' }));
    expect(sent.create).toEqual({ claimId: row.id, nonRoot: false, relaxPodSecurity: true, strategy: 'loadbalancer' });
    expect(await screen.findByText('First copy done')).toBeTruthy();
    expect(screen.getByText(/created the target claim/)).toBeTruthy();
    const final = screen.getByRole('button', { name: 'Run final copy' }) as HTMLButtonElement;
    expect(final.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Type app/uploads to confirm'), { target: { value: 'app/uploads' } });
    expect(final.disabled).toBe(true);   // the stop must be confirmed too
    fireEvent.click(screen.getByLabelText(/The application is stopped on the source/));
    expect(final.disabled).toBe(false);
    fireEvent.click(final);
    expect(await screen.findByText('Final copy running')).toBeTruthy();
    expect(sent.final).toEqual({ confirmTarget: 'app/uploads', writersStopped: true });
    expect(screen.queryByRole('button', { name: 'Run final copy' })).toBeNull();
  });
});
