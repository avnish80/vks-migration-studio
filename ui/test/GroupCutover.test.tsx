import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GroupCutover } from '../src/views/GroupCutover';
import type { AppGroup, GroupCutoverView } from '../src/api';

const base = { id: 'g1', name: 'shop', lastAction: null } as unknown as AppGroup;
const step = (key: string, title: string, status: 'done' | 'ready' | 'blocked' | 'not-needed', extra: Partial<GroupCutoverView['steps'][number]> = {}) => ({ key, title, status, blocked: null, detail: `${title} detail`, at: null, ...extra });
const cutover = (over: Partial<GroupCutoverView>): GroupCutoverView => ({ id: 'c1', state: 'Open', source: 'velero', startedAt: '2026-12-21T00:00:00Z', closedAt: null, problem: null, next: null, steps: [], addresses: [], rollback: [], ...over });
let calls: { url: string; body: unknown }[];
const run = async (work: () => Promise<unknown>, done?: () => void) => { await work(); done?.(); };

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }); }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('group cutover', () => {
  const vol = (method: string) => ({ count: 1, gib: 1, decided: 1, byMethod: {}, copies: {}, items: [{ id: 'shop/PersistentVolumeClaim/data', namespace: 'shop', name: 'data', gib: 1, method, decided: true, copy: method === 'rsync-copy' ? 'Seeded' : null }] });
  const ordered = [step('capture', 'Capture the objects', 'done', { detail: 'Backup studio-cut-1-objects, 17 objects' }), step('frozen', 'Application stopped on the source', 'done'),
    step('data', 'Volumes moved', 'blocked', { blocked: 'Stop the application and check that it is stopped; then the volumes are moved from here.', detail: '0 of 1 volumes moved' }),
    step('bringup', 'Bring up on the target', 'blocked', { blocked: 'Move the group\'s volumes first (final copy or Velero move).' }), step('check', 'Target ready', 'blocked', { blocked: 'Bring the target up first.' }), step('complete', 'Traffic switched', 'blocked')];

  it('begins a cutover with the chosen way of bringing the target up', async () => {
    render(<GroupCutover group={base} busy={false} run={run} />);
    fireEvent.click(screen.getByLabelText(/GitOps deploys it/));
    fireEvent.click(screen.getByRole('button', { name: 'Begin cutover' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/cutover', body: { source: 'gitops' } }]));
  });

  it('moves the volumes from the cutover itself, by the decided method, after asking', async () => {
    render(<GroupCutover group={{ ...base, volumes: vol('velero-kopia'), cutover: cutover({ steps: ordered }) } as unknown as AppGroup} busy={false} run={run} />);
    expect(screen.getByText('0 of 1 volumes moved')).toBeTruthy();
    expect(screen.getByText('Bring the target up first.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Capture the objects' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Bring up on the target' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Check that it is stopped again' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Move the volumes with Velero' }));
    expect(calls).toEqual([]);   // nothing is sent before the question is answered
    const dialog = screen.getByRole('alertdialog', { name: 'Move the volumes with Velero' });
    expect(dialog.textContent).toContain('for group shop');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Move the volumes with Velero' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Move the volumes with Velero' })[1]!);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/velero', body: { confirmGroup: 'shop', writersStopped: true } }]));
  });

  it('runs the final copy for direct-copy volumes, and points elsewhere when the methods differ', async () => {
    const { unmount } = render(<GroupCutover group={{ ...base, volumes: vol('rsync-copy'), cutover: cutover({ steps: ordered }) } as unknown as AppGroup} busy={false} run={run} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run the final copy' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Run the final copy' })[1]!);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/copies/final', body: { confirmGroup: 'shop', writersStopped: true } }]));
    unmount();
    const mixed = { ...vol('rsync-copy'), items: [...vol('rsync-copy').items, ...vol('velero-kopia').items] };
    render(<GroupCutover group={{ ...base, volumes: mixed, cutover: cutover({ steps: ordered }) } as unknown as AppGroup} busy={false} run={run} />);
    expect(screen.getByText(/have different methods, or one that is run a volume at a time/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run the final copy' })).toBeNull();
  });

  it('shows progress and a refusal at the step that started it', () => {
    const steps = [step('capture', 'Capture the objects', 'ready'), step('frozen', 'Application stopped on the source', 'blocked', { blocked: 'Capture the objects first.' })];
    const { unmount } = render(<GroupCutover group={{ ...base, lastAction: { kind: 'cutover-capture', state: 'Running', note: 'Objects backup InProgress' }, cutover: cutover({ steps }) } as unknown as AppGroup} busy={false} run={run} />);
    expect(screen.getByText('Running… Objects backup InProgress')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Capture the objects' }) as HTMLButtonElement).disabled).toBe(true);
    unmount();
    render(<GroupCutover group={{ ...base, lastAction: { kind: 'cutover-capture', state: 'Refused', note: 'The Velero login is not allowed to read Deployments in shop.' }, cutover: cutover({ steps }) } as unknown as AppGroup} busy={false} run={run} />);
    expect(screen.getByText(/Refused, nothing was changed: The Velero login is not allowed to read Deployments in shop\./)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Capture the objects' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows where traffic can go, completes after asking, and gives the rollback commands without running them', async () => {
    const group = { ...base, cutover: cutover({ next: 'complete', rollback: ['kubectl --context lab-target -n shop delete deployments -l velero.io/restore-name=r1', 'kubectl --context lab-source -n shop scale deployment/web --replicas=3'],
      addresses: [{ namespace: 'shop', kind: 'Service', name: 'web', hosts: [], addresses: ['192.0.2.50'], ports: [443] }],
      steps: [step('frozen', 'Application stopped on the source', 'done'), step('data', 'Volumes moved', 'not-needed'), step('bringup', 'Bring up on the target', 'done'), step('check', 'Target ready', 'done'), step('complete', 'Traffic switched', 'ready')] }) } as AppGroup;
    render(<GroupCutover group={group} busy={false} run={run} />);
    expect(screen.getByText(/192\.0\.2\.50 · ports 443/)).toBeTruthy();
    expect(screen.getByText(/scale deployment\/web --replicas=3/)).toBeTruthy();
    expect(screen.queryByText('Abandon this cutover')).toBeNull();
    // The way back is on the page all the time, not folded away.
    expect(screen.getByText('Record the rollback').closest('details')).toBeNull();
    expect(screen.getByRole('region', { name: 'Going back' }).textContent).toContain('If you need to go back');
    // One step is open at a time.
    expect(document.querySelectorAll('ol.checklist > li[aria-current="step"]').length).toBe(1);
    expect(document.querySelector('ol.checklist > li[aria-current="step"]')?.textContent).toContain('Traffic switched');
    fireEvent.click(screen.getByRole('button', { name: 'Complete the cutover' }));
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Traffic goes to the target: complete' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/cutover/complete', body: { confirmGroup: 'shop', trafficSwitched: true } }]));
  });

  it('for a GitOps cutover asks the operator to say when it is deployed', async () => {
    const steps = [step('frozen', 'Application stopped on the source', 'done'), step('data', 'Volumes moved', 'done'), step('bringup', 'Bring up on the target', 'ready'), step('check', 'Target ready', 'blocked'), step('complete', 'Traffic switched', 'blocked')];
    render(<GroupCutover group={{ ...base, cutover: cutover({ source: 'gitops', steps }) } as AppGroup} busy={false} run={run} />);
    expect(screen.queryByRole('button', { name: 'Bring up on the target' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'I deployed it on the target' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'I deployed it on the target' })[1]!);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/cutover/deployed', body: { confirmGroup: 'shop' } }]));
  });

  it('shows how the last cutover ended, keeps its rollback commands for reference, and offers to start over', () => {
    render(<GroupCutover group={{ ...base, cutover: cutover({ state: 'Completed', closedAt: '2026-12-21T02:00:00Z', rollback: ['kubectl --context lab-source -n shop scale deployment/web --replicas=3'] }) } as AppGroup} busy={false} run={run} />);
    expect(screen.getByText(/Last cutover: completed/)).toBeTruthy();
    expect(screen.getByText('Rollback commands of the last cutover, for reference')).toBeTruthy();
    expect(screen.getByText(/scale deployment\/web --replicas=3/)).toBeTruthy();
    expect(screen.queryByText('Record the rollback')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Begin cutover' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Start over' })).toBeTruthy();
    // Starting over says what comes first, and that the target namespaces stay.
    expect(screen.getByText(/Leave the namespaces on the target in place/)).toBeTruthy();
    expect(screen.queryByText('Take the data logins away')).toBeNull();
  });

  it('offers the command that takes the data logins away once the group is cut over', () => {
    const remove = 'scripts/group-logins.sh lab-source lab-target shop --remove';
    const { unmount } = render(<GroupCutover group={{ ...base, loginRemoveCommand: remove, cutover: cutover({ state: 'Completed', closedAt: '2026-12-21T02:00:00Z' }) } as AppGroup} busy={false} run={run} />);
    expect(screen.getByText('Take the data logins away')).toBeTruthy();
    expect(screen.getByText(remove)).toBeTruthy();
    expect(screen.getByRole('button', { name: `Copy command: ${remove}` })).toBeTruthy();
    unmount();
    // Not while the cutover is still open: the final copy needs them.
    render(<GroupCutover group={{ ...base, loginRemoveCommand: remove, cutover: cutover({ steps: [step('frozen', 'Application stopped on the source', 'ready')] }) } as AppGroup} busy={false} run={run} />);
    expect(screen.queryByText('Take the data logins away')).toBeNull();
  });

  it('gives the commands to stop the source at the step that needs them, and lists a Service that is reachable inside the cluster only', () => {
    const steps = [step('frozen', 'Application stopped on the source', 'ready'), step('check', 'Target ready', 'blocked')];
    const { unmount } = render(<GroupCutover group={{ ...base, cutover: cutover({ source: 'gitops', steps, stop: ['kubectl --context src -n shop scale deployment/web --replicas=0'] }) } as AppGroup} busy={false} run={run} />);
    expect(screen.getByText('Commands to stop it on the source')).toBeTruthy();
    expect(screen.getByText('kubectl --context src -n shop scale deployment/web --replicas=0')).toBeTruthy();
    unmount();
    const done = [step('frozen', 'Application stopped on the source', 'done'), step('check', 'Target ready', 'done')];
    render(<GroupCutover group={{ ...base, cutover: cutover({ steps: done, stop: [], addresses: [{ namespace: 'shop', kind: 'Service', name: 'web', hosts: [], addresses: [], ports: [80], internal: 'ClusterIP' }] }) } as AppGroup} busy={false} run={run} />);
    expect(screen.queryByText('Commands to stop it on the source')).toBeNull();
    expect(screen.getByText('ClusterIP: inside the cluster only · ports 80')).toBeTruthy();
  });

  it('after a failed Velero move offers the direct copy, and asks for prepared copies before a final copy', async () => {
    const failed = { id: 'a1', kind: 'velero', state: 'Failed', at: '2026-12-24T00:00:00Z', finishedAt: null, note: 'The upload of 1 volume failed in Velero.', items: [] };
    const { unmount } = render(<GroupCutover group={{ ...base, lastAction: failed, volumes: vol('velero-kopia'), cutover: cutover({ steps: ordered }) } as unknown as AppGroup} busy={false} run={run} />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to the direct copy' }));
    // The question is asked at the step, inside its list item.
    expect(screen.getByRole('alertdialog', { name: 'Switch this group to the direct copy' }).closest('li')?.textContent).toContain('Volumes moved');
    fireEvent.click(screen.getAllByRole('button', { name: 'Switch to the direct copy' })[1]!);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/method', body: { method: 'rsync-copy' } }]));
    unmount();
    const unprepared = { ...vol('rsync-copy'), items: vol('rsync-copy').items.map(v => ({ ...v, copy: null })) };
    render(<GroupCutover group={{ ...base, lastAction: failed, volumes: unprepared, cutover: cutover({ steps: ordered }) } as unknown as AppGroup} busy={false} run={run} />);
    // A volume that was never synced is made ready and copied in one step, from here.
    expect(screen.getByText(/1 volume was not synced before, so it is copied in full now/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Switch to the direct copy' })).toBeNull();
    calls = [];
    fireEvent.change(screen.getByLabelText('How the copy Pods run'), { target: { value: 'nonRoot' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run the final copy' }));
    expect(calls).toEqual([]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Run the final copy' })[1]!);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/copies/prepare', body: { nonRoot: true, relaxPodSecurity: false } }, { url: '/api/groups/g1/copies/final', body: { confirmGroup: 'shop', writersStopped: true } }]));
  });

  it('says what manages the group, keeps monitoring endpoints apart, and explains the clean-up order afterwards', () => {
    const managed = [{ resource: 'ch/StatefulSet/chi-a', by: 'operator' as const, kind: 'ClickHouseInstallation', name: 'clickhouse', namespace: 'ch' }];
    const steps = [step('frozen', 'Application stopped on the source', 'ready'), step('bringup', 'Bring up on the target', 'blocked'), step('check', 'Target ready', 'blocked')];
    const { unmount } = render(<GroupCutover group={{ ...base, volumes: vol('velero-kopia'), cutover: cutover({ source: 'manual', steps, managed, stop: ['# ClickHouseInstallation/clickhouse: an operator runs the workloads below'] }) } as unknown as AppGroup} busy={false} run={run} />);
    expect(screen.getByText(/A line that starts with # names what manages part of this group/)).toBeTruthy();
    unmount();
    const up = [step('frozen', 'Application stopped on the source', 'done'), step('data', 'Volumes moved', 'done'), step('bringup', 'Bring up on the target', 'ready'), step('check', 'Target ready', 'blocked')];
    const second = render(<GroupCutover group={{ ...base, volumes: vol('velero-kopia'), cutover: cutover({ source: 'manual', steps: up, managed }) } as unknown as AppGroup} busy={false} run={run} />);
    expect(screen.getByText(/On the source ClickHouseInstallation is run by an operator: install that operator on the target first/)).toBeTruthy();
    expect(screen.getByText(/An add-on or Helm form may default to another namespace/)).toBeTruthy();
    second.unmount();
    const addresses = [{ namespace: 'ch', kind: 'Service', name: 'clickhouse', hosts: [], addresses: [], ports: [8123], internal: 'ClusterIP' }, { namespace: 'ch', kind: 'Service', name: 'operator-metrics', hosts: [], addresses: [], ports: [8888], internal: 'ClusterIP', monitoring: true }];
    const third = render(<GroupCutover group={{ ...base, cutover: cutover({ source: 'manual', steps: [step('check', 'Target ready', 'done')], addresses }) } as unknown as AppGroup} busy={false} run={run} />);
    expect(screen.getByText('ch/Service/clickhouse')).toBeTruthy();
    expect(screen.queryByText('ch/Service/operator-metrics')).toBeNull();
    expect(screen.getByText('Also there, for monitoring only: ch/operator-metrics.')).toBeTruthy();
    third.unmount();
    render(<GroupCutover group={{ ...base, cutover: cutover({ source: 'manual', state: 'Completed', closedAt: '2026-12-24T08:00:00Z', steps: [], managed }) } as unknown as AppGroup} busy={false} run={run} />);
    expect(screen.getByText('Cleaning up the source afterwards')).toBeTruthy();
    expect(screen.getByText(/Remove the application first and wait until it is gone, and only then an operator that manages it/)).toBeTruthy();
  });
});
