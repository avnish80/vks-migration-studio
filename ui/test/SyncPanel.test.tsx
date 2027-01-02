import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { behind, finalCopyNote, nodeList, nodesLine, progressLine, slowLine, syncLine, SyncPanel } from '../src/views/SyncPanel';
import { GroupCutover } from '../src/views/GroupCutover';
import { GoneWorkloads } from '../src/views/Project';
import { nextStep, stagesOf } from '../src/groupStage';
import { api, ApiError, type AppGroup, type GroupCutoverView, type GroupSync, type Workload } from '../src/api';

const NOW = Date.parse('2026-12-24T10:00:00Z');
const id = 'shop/PersistentVolumeClaim/data';
const volume = (over: Partial<GroupSync['volumes'][number]> = {}): GroupSync['volumes'][number] => ({ claimId: id, copy: 'Seeded', running: false, asOf: '2026-12-24T09:56:00Z', seconds: 42, failures: 0, stuck: false, nextAt: '2026-12-24T10:11:00Z', problem: null, ...over });
const sync = (over: Partial<GroupSync> = {}): GroupSync => ({ state: 'On', intervalMinutes: 15, note: null, held: null, asOf: '2026-12-24T09:56:00Z', volumes: [volume()], ...over });
const group = (over: Record<string, unknown> = {}): AppGroup => ({ id: 'g1', name: 'shop', scope: 'namespace', namespace: 'shop', namespaces: ['shop'], members: [{ resource: 'shop/Deployment/web', present: true }], pilots: { Cleaned: 1 }, summary: { workloads: 1, missing: 0, blocked: 0, review: 0, states: {} },
  volumes: { count: 1, gib: 5, decided: 1, byMethod: { 'rsync-copy': 1 }, copies: { Seeded: 1 }, items: [{ id, namespace: 'shop', name: 'data', gib: 5, method: 'rsync-copy', decided: true, copy: 'Seeded' }] }, logins: [], cutover: null, lastAction: null, ...over }) as unknown as AppGroup;
let calls: { url: string; body: unknown }[];
const run = async (work: () => Promise<unknown>, done?: () => void) => { await work(); done?.(); };

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('keep in sync', () => {
  it('says how far the target is behind', () => {
    expect([behind(null, NOW), behind('2026-12-24T09:59:30Z', NOW), behind('2026-12-24T09:56:00Z', NOW), behind('2026-12-24T07:55:00Z', NOW), behind('2026-12-20T10:00:00Z', NOW)])
      .toEqual(['no pass yet', 'less than a minute behind', '4 min behind', '2 h 05 min behind', '4 days behind']);
    expect(syncLine(sync(), NOW)).toBe('On. The target is 4 min behind.');
    expect(syncLine(sync({ asOf: null }), NOW)).toContain('first pass is still to finish');
    expect(syncLine(sync({ held: 'The application is stopped on the source: the final copy comes next.' }), NOW)).toContain('Waiting.');
    expect(syncLine(sync({ state: 'Paused', note: 'No login.' }), NOW)).toBe('Paused by the engine: No login.');
  });

  it('starts with an interval and a way to run, and is then paused, resumed or stopped', async () => {
    const { unmount } = render(<SyncPanel group={group()} busy={false} run={run} />);
    fireEvent.change(screen.getByLabelText('Copy again'), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start syncing' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/sync', body: { intervalMinutes: 60, nonRoot: false, relaxPodSecurity: true } }]));
    unmount();
    const on = render(<SyncPanel group={group({ sync: sync() })} busy={false} run={run} />);
    expect(screen.getByText('shop/data')).toBeTruthy();
    expect(screen.getByText('42 s')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(calls.slice(1).map(c => c.url)).toEqual(['/api/groups/g1/sync/resume', '/api/groups/g1/sync/pause']));
    on.unmount();
    const stuck = render(<SyncPanel group={group({ sync: sync({ volumes: [volume({ stuck: true, failures: 5, nextAt: null, problem: 'pv-migrate reported a failure. See the log.' })] }) })} busy={false} run={run} />);
    expect(screen.getByText(/Stopped after 5 failed passes: pv-migrate reported a failure/)).toBeTruthy();
    expect(screen.getByText('waits for you')).toBeTruthy();
    stuck.unmount();
    render(<SyncPanel group={group({ sync: sync({ held: 'Every volume has had its final copy.', asOf: null, volumes: [volume({ copy: 'Copied' })] }) })} busy={false} run={run} />);
    expect(screen.getByText('Finished: every volume has had its final copy.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
  });

  it('shows in the stages and leaves the switch to the operator', () => {
    expect(stagesOf(group({ sync: sync() }))[2]).toMatchObject({ state: 'now', note: 'Kept in sync' });
    expect(nextStep(group({ sync: sync() }))).toMatchObject({ who: 'you', title: 'Begin the cutover when you are ready', stage: 'cutover', go: 'Open the cutover' });
    expect(nextStep(group({ sync: sync({ asOf: null }) }))).toMatchObject({ who: 'studio', title: 'The first copy is running', stage: 'data' });
    expect(nextStep(group({ sync: sync({ state: 'Paused' }) }))).toMatchObject({ who: 'you', title: 'The sync needs you', stage: 'data' });
    expect(nextStep(group({ sync: null }))).toMatchObject({ who: 'you', title: 'Start syncing the data', go: 'Set up the sync' });
  });

  it('waits at the switch for a pass that is still running, then offers the final copy', () => {
    const step = (key: string, status: 'done' | 'ready' | 'blocked') => ({ key, title: key, status, blocked: null, detail: `${key} detail`, at: null });
    const cutover = { id: 'c1', state: 'Open', source: 'manual', startedAt: '2026-12-24T09:00:00Z', closedAt: null, problem: null, next: null, steps: [step('frozen', 'done'), step('data', 'blocked')], addresses: [], rollback: [] } as GroupCutoverView;
    const g = group({ sync: sync({ held: 'The application is stopped on the source: the final copy comes next.' }), cutover });
    const copying = { ...g, volumes: { ...g.volumes, items: g.volumes.items.map(v => ({ ...v, copy: 'Seeding' })) } };
    const { unmount } = render(<GroupCutover group={copying} busy={false} run={run} />);
    expect(screen.getByText(/1 volume is still being copied/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run the final copy' })).toBeNull();
    unmount();
    render(<GroupCutover group={g} busy={false} run={run} />);
    expect(screen.getByRole('button', { name: 'Run the final copy' })).toBeTruthy();
    // It says what to plan for, from the pass that was measured: not that the final copy is quick.
    expect(screen.getByText(/Plan the downtime for the final copy at about the time the last pass took \(42 s\), plus the bring-up/)).toBeTruthy();
  });

  it('says how far a running copy is, from what its log reports, and always since when it runs', () => {
    const at = '2026-12-24T09:57:00Z';
    expect(progressLine({ phase: 'seed', startedAt: at, progress: null }, NOW)).toBe('running for 3 min');
    expect(progressLine({ phase: 'seed', startedAt: at, progress: { percent: 19 } }, NOW)).toBe('19% · running for 3 min');
    expect(progressLine({ phase: 'seed', startedAt: at, progress: { percent: 19, bytes: 2_157_327_132, total: 11_354_353_326, bytesPerSecond: 10_990_000, secondsLeft: 187 } }, NOW)).toBe('19% · 2.2 GB of 11 GB · 11 MB/s · about 3 min left · running for 3 min');
    expect(progressLine({ phase: 'final', startedAt: '2026-12-24T09:59:30Z', progress: { percent: 100, secondsLeft: 0 } }, NOW)).toBe('100% · running for 30 s');
    // A pass that was measured is what the downtime is planned with; before one, it is said in general.
    expect(finalCopyNote(sync({ volumes: [volume({ seconds: 660 }), volume({ claimId: 'x', seconds: 42 })] }))).toMatch(/the last pass took \(11 min\)/);
    expect(finalCopyNote(sync({ volumes: [volume({ seconds: null })] }))).toMatch(/for a database, plan for about as long as a pass takes/);
    // In the table, next to "copying now".
    const g = group({ sync: sync({ volumes: [volume({ running: true, copy: 'Seeding' })] }) });
    const withProgress = { ...g, volumes: { ...g.volumes, items: g.volumes.items.map(v => ({ ...v, copy: 'Seeding', running: { phase: 'seed', startedAt: new Date(Date.now() - 125_000).toISOString(), progress: { percent: 42, bytesPerSecond: 23_000_000 } } })) } } as AppGroup;
    render(<SyncPanel group={withProgress} busy={false} run={run} />);
    expect(screen.getByText(/^42% · 23 MB\/s · running for 2 min$/)).toBeTruthy();
  });

  it('names the nodes a copy runs on, says when a pass is slow, and lists the earlier passes', async () => {
    const running = { phase: 'seed', startedAt: new Date(Date.now() - 330_000).toISOString(), progress: { percent: 9, bytes: 1_066_840_860, total: 11_853_787_333, bytesPerSecond: 2_990_000 }, nodes: { source: 'src-np-1', target: 'tgt-np-4' }, slow: { bytesPerSecond: 3_200_000, usualBytesPerSecond: 23_000_000 } };
    expect(nodesLine(running)).toBe('receiving on target node tgt-np-4 · sending from source node src-np-1');
    expect(nodesLine({})).toBe('');
    expect(slowLine({ ...running, slow: null })).toBeNull();
    expect(slowLine(running)).toMatch(/^This pass is averaging 3 MB\/s; the last one that finished averaged 23 MB\/s\. Its receiving Pod is on target node tgt-np-4/);
    expect(nodeList(' tgt-np-4, tgt-np-2\n tgt-np-4 ')).toEqual(['tgt-np-4', 'tgt-np-2']);
    const passes = [{ startedAt: '2026-12-24T09:40:00Z', status: 'Passed', seconds: 660, bytes: 11_000_000_000, sourceNode: 'src-np-1', targetNode: 'tgt-np-2' }, { startedAt: '2026-12-24T09:20:00Z', status: 'Failed', seconds: 30, bytes: null, sourceNode: null, targetNode: null }, { startedAt: '2026-12-24T09:00:00Z', status: 'Passed', seconds: 480, bytes: 11_000_000_000, sourceNode: 'src-np-1', targetNode: 'tgt-np-2' }];
    const g = group({ sync: sync({ avoidTargetNodes: [], volumes: [volume({ running: true, copy: 'Seeding', seconds: 480, typicalSeconds: 660, passes })] }) });
    const shown = { ...g, volumes: { ...g.volumes, items: g.volumes.items.map(v => ({ ...v, copy: 'Seeding', running })) } } as AppGroup;
    render(<SyncPanel group={shown} busy={false} run={run} />);
    expect(screen.getByText('receiving on target node tgt-np-4 · sending from source node src-np-1')).toBeTruthy();
    expect(screen.getByText('shop/data is copying slowly.')).toBeTruthy();
    // The downtime is planned with the longest of the last passes, not the quickest.
    expect(screen.getByText(/at about the time the longest of the last passes took \(11 min\)/)).toBeTruthy();
    const rows = [...screen.getByText('Earlier passes').closest('details')!.querySelectorAll('tbody tr')].map(r => [...r.querySelectorAll('td')].map(c => c.textContent));
    expect(rows.map(r => [r[2], r[3], r[4], r[5], r[6]])).toEqual([['finished', '11 min', '11 GB', '17 MB/s', 'tgt-np-2'], ['failed', '30 s', '', '', ''], ['finished', '8 min', '11 GB', '23 MB/s', 'tgt-np-2']]);
    // The slow pass opens the place where the node is kept off; what is typed is sent as a list.
    const field = screen.getByLabelText('Target nodes the receiving copy Pod must not run on') as HTMLInputElement;
    expect(field.closest('details')!.open).toBe(true);
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: 'Not A Node' } });
    expect(screen.getByRole('alert').textContent).toContain('Not a node name');
    fireEvent.change(field, { target: { value: 'tgt-np-4, tgt-np-3' } });
    fireEvent.click(save);
    await waitFor(() => expect(calls.at(-1)).toEqual({ url: '/api/groups/g1/sync/placement', body: { avoidTargetNodes: ['tgt-np-4', 'tgt-np-3'] } }));
  });

  it('carries the command of a refusal apart from its message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Conflict', message: 'The data logins are not ready.', command: 'scripts/group-logins.sh a b shop' }), { status: 409, headers: { 'content-type': 'application/json' } })));
    const refused = await api('/api/groups/g1/sync', { method: 'POST', body: '{}' }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 409, message: 'The data logins are not ready.', command: 'scripts/group-logins.sh a b shop' });
  });

  it('takes nodes to keep off when the sync is started', async () => {
    render(<SyncPanel group={group({ sync: null })} busy={false} run={run} />);
    fireEvent.change(screen.getByLabelText('Target nodes the receiving copy Pod must not run on'), { target: { value: 'tgt-np-4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start syncing' }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ url: '/api/groups/g1/sync', body: { intervalMinutes: 15, nonRoot: false, relaxPodSecurity: true, avoidTargetNodes: ['tgt-np-4'] } }));
  });

  it('says that the final copy runs instead of offering it again, and names what failed', () => {
    const step = (key: string, status: 'done' | 'ready' | 'blocked') => ({ key, title: key, status, blocked: null, detail: `${key} detail`, at: null });
    const cutover = { id: 'c1', state: 'Open', source: 'manual', startedAt: '2026-12-24T09:00:00Z', closedAt: null, problem: null, next: null, steps: [step('frozen', 'done'), step('data', 'blocked')], addresses: [], rollback: [] } as GroupCutoverView;
    const at = (copy: string) => { const g = group({ cutover }); return { ...g, volumes: { ...g.volumes, items: g.volumes.items.map(v => ({ ...v, copy })) } }; };
    const { unmount } = render(<GroupCutover group={at('Finalizing')} busy={false} run={run} />);
    expect(screen.getByText(/Final copy running: 1 volume still to finish/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run the final copy' })).toBeNull();
    unmount();
    render(<GroupCutover group={at('FinalFailed')} busy={false} run={run} />);
    expect(screen.getByText(/The final copy failed for shop\/data/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Run the final copy' })).toBeTruthy();
  });

  it('lists workloads that are gone apart, and removes them only when confirmed', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response(JSON.stringify({ removed: 1, kept: [{ resource: 'ch/Deployment/op', reason: 'in group ch' }] }), { status: 200, headers: { 'content-type': 'application/json' } }); }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const items = [{ id: 'w1', namespace: 'old', name: 'writer', kind: 'Deployment', gone: true }, { id: 'w2', namespace: 'ch', name: 'op', kind: 'Deployment', gone: true }] as unknown as Workload[];
    const removed = vi.fn();
    render(<GoneWorkloads projectId="p1" items={items} onOpen={() => undefined} onRemoved={removed} />);
    expect(screen.getByText('No longer on the source (2)')).toBeTruthy();
    fireEvent.click(screen.getByText('Remove all 2'));
    expect(calls).toEqual([]);
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByLabelText('Remove old/writer'));
    await waitFor(() => expect(removed).toHaveBeenCalled());
    expect(calls).toEqual([{ url: '/api/projects/p1/workloads/remove-gone', body: { ids: ['w1'] } }]);
    expect(await screen.findByText(/1 removed\. Kept: ch\/Deployment\/op \(in group ch\)/)).toBeTruthy();
    confirm.mockRestore();
  });
});
