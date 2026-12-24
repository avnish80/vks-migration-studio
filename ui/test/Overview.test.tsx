import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/App';
import type { AppGroup, GroupCutoverView } from '../src/api';
import { currentStage, nextAction, stagesOf } from '../src/groupStage';
import { deleteQuestion, nothingDone, showLast } from '../src/views/Groups';

const group = (over: Record<string, unknown>): AppGroup => ({ id: 'g1', name: 'shop', scope: 'namespace', namespace: 'shop', namespaces: ['shop'],
  members: [{ resource: 'shop/Deployment/web', namespace: 'shop', kind: 'Deployment', name: 'web', present: true, workloadId: 'w1', state: 'Assessed', blockers: 0, reviews: 0 }],
  pilots: { 'No plan': 1 }, summary: { workloads: 1, missing: 0, blocked: 0, review: 0, states: {} }, volumes: { count: 0, gib: 0, decided: 0, byMethod: {}, copies: {}, items: [] }, logins: [], cutover: null, lastAction: null, ...over }) as unknown as AppGroup;
const volumes = (copies: Record<string, number>) => ({ count: 2, gib: 30, decided: 2, byMethod: {}, copies, items: [] });
const step = (key: string, status: 'done' | 'ready' | 'blocked' | 'not-needed') => ({ key, title: key, status, blocked: null, detail: '', at: null });
const cutover = (over: Partial<GroupCutoverView>): GroupCutoverView => ({ id: 'c1', state: 'Open', source: 'velero', startedAt: '2026-12-21T00:00:00Z', closedAt: null, problem: null, next: null, steps: [], addresses: [], rollback: [], ...over });
const states = (g: AppGroup) => stagesOf(g).map(s => `${s.key}:${s.state}`).join(' ');

beforeEach(() => { localStorage.setItem('vks-migration-studio.token', 'tok'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.history.replaceState(null, '', '/'); });

describe('group stages', () => {
  it('starts at the pilot, moves to data once pilots pass, and to cutover once the volumes are moved', () => {
    const fresh = group({ volumes: volumes({ 'No copy': 2 }) });
    expect(states(fresh)).toBe('plan:done pilot:now data:later cutover:later done:later');
    expect(nextAction(fresh)).toEqual({ text: 'Run the pilots', mine: false });
    const piloted = group({ pilots: { Cleaned: 1 }, volumes: volumes({ Seeded: 1, Copied: 1 }) });
    expect(states(piloted)).toBe('plan:done pilot:done data:now cutover:later done:later');
    expect(stagesOf(piloted)[2]?.note).toBe('1 of 2 moved');
    const moved = group({ pilots: { Cleaned: 1 }, volumes: volumes({ Copied: 2 }) });
    expect(currentStage(moved)).toBe('cutover');
    expect(nextAction(moved).text).toBe('Begin the cutover');
  });

  it('does not hold a group without volumes at the pilot: the pilot is advice, not a gate', () => {
    expect(states(group({}))).toBe('plan:done pilot:later data:done cutover:now done:later');
  });

  it('follows an open cutover and marks the steps that wait on the operator', () => {
    const at = (steps: ReturnType<typeof step>[], source: 'velero' | 'gitops' = 'velero') => nextAction(group({ cutover: cutover({ source, steps }) }));
    expect(at([step('capture', 'done'), step('frozen', 'ready'), step('data', 'blocked')])).toEqual({ text: 'You: stop the application on the source', mine: true });
    expect(at([step('capture', 'done'), step('frozen', 'done'), step('data', 'blocked'), step('bringup', 'blocked')])).toEqual({ text: 'Move the volumes', mine: false });
    expect(at([step('data', 'done'), step('bringup', 'ready')])).toEqual({ text: 'Bring up on the target', mine: false });
    expect(at([step('data', 'done'), step('bringup', 'ready')], 'gitops')).toEqual({ text: 'You: deploy it on the target', mine: true });
    expect(at([step('check', 'done'), step('complete', 'ready')])).toEqual({ text: 'You: switch traffic to the target', mine: true });
    expect(currentStage(group({ pilots: { 'No plan': 1 }, volumes: volumes({}), cutover: cutover({ steps: [step('capture', 'ready')] }) }))).toBe('cutover');
    const done = group({ volumes: volumes({ Copied: 2 }), cutover: cutover({ state: 'Completed', closedAt: '2026-12-21T02:00:00Z' }) });
    expect(states(done)).toBe('plan:done pilot:later data:done cutover:done done:done');
    expect(stagesOf(done)[1]?.note).toBe('Skipped');
    expect(states({ ...done, pilotsPassed: 1 })).toBe('plan:done pilot:done data:done cutover:done done:done');
    expect(nextAction(done).mine).toBe(false);
  });
});

describe('project overview', () => {
  it('lists each group with its next action and opens the group on its current stage', async () => {
    window.history.replaceState(null, '', '/estate?project=p1');
    const waiting = group({ volumes: volumes({ Copied: 2 }), cutover: cutover({ steps: [step('capture', 'done'), step('frozen', 'ready'), step('data', 'blocked'), step('bringup', 'blocked'), step('check', 'blocked'), step('complete', 'blocked')] }) });
    const body = { ungrouped: 1, applications: 2, items: [waiting] };
    const w = (name: string) => ({ id: name, resource: `shop/Deployment/${name}`, kind: 'Deployment', namespace: 'shop', name, state: 'Assessed', blockers: 0, reviews: 0, updatedAt: '', platform: false });
    const routes: Record<string, unknown> = {
      '/api/version': { version: 't', coreModules: [] },
      '/api/projects/p1': { id: 'p1', name: 'P', description: '', sourceClusterId: null, targetClusterId: null, createdAt: '', updatedAt: '' },
      '/api/clusters': { items: [] }, '/api/projects/p1/snapshots': { items: [] }, '/api/projects/p1/jobs': { items: [] },
      '/api/projects/p1/workloads': { snapshotId: 's', findingsBySeverity: {}, estateFindings: 0, items: [w('web'), w('cart')] },
      '/api/projects/p1/groups': body, '/api/projects/p1/groups/suggestions': { items: [] },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(routes[url] ?? { message: 'no mock' }), { status: url in routes ? 200 : 404, headers: { 'content-type': 'application/json' } })));
    render(<App />);
    expect(await screen.findByText('You: stop the application on the source')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText(/1 application is not in a group yet/)).toBeTruthy();
    // The long page is gone: the application table and the cluster cards are on their own tab.
    expect(screen.queryByText('Source cluster')).toBeNull();

    fireEvent.click(screen.getByLabelText('Open group shop'));
    expect(window.location.search).toBe('?project=p1&group=g1');
    expect(await screen.findByRole('heading', { name: 'shop' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Cutover/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getAllByText('shop/Deployment/web').length).toBeGreaterThan(0);
    // Only the open stage's work is on the page; the group's definition is behind Edit group.
    expect(await screen.findByText('Cut over this group')).toBeTruthy();
    expect(screen.queryByLabelText('Name')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit group' }));
    expect(await screen.findByLabelText('Name')).toBeTruthy();
    expect(screen.queryByText('Cut over this group')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'P' }));
    expect(window.location.search).toBe('?project=p1&tab=groups');
  });
});

describe('landing page and putting groups away', () => {
  it('shows each project with its clusters and how far it is', async () => {
    window.history.replaceState(null, '', '/estate');
    const projects = [{ id: 'p1', name: 'Payments', description: '', sourceClusterId: 'a', targetClusterId: 'b', createdAt: '2026-12-01T00:00:00Z', updatedAt: '',
      summary: { source: 'old-cluster', target: 'vks-prod', groups: 4, archived: 1, cutOver: 1, cutoversOpen: 2, inventoryAt: '2026-12-20T00:00:00Z', resources: 656 } },
      { id: 'p2', name: 'Fresh', description: '', sourceClusterId: null, targetClusterId: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '' }];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url === '/api/projects' ? { items: projects } : { version: 't', coreModules: [] }), { status: 200, headers: { 'content-type': 'application/json' } })));
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Payments' })).toBeTruthy();
    expect(screen.getByText('old-cluster')).toBeTruthy();
    expect(screen.getByText('vks-prod')).toBeTruthy();
    expect(screen.getByRole('img', { name: '1 of 4 groups cut over' })).toBeTruthy();
    expect(screen.getByText(/2 cutovers in progress · 1 archived/)).toBeTruthy();
    // A project from an older engine, or one just created, still shows.
    expect(screen.getByText('No source cluster')).toBeTruthy();
    expect(screen.getByText('Next: choose the clusters and collect an inventory.')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Payments' }));
    expect(window.location.search).toBe('?project=p1');
  });

  it('keeps a pilot that passed counting after its clean-up, and shows a last action only with its own stage', () => {
    const cleaned = group({ pilots: { Planned: 1 }, pilotsPassed: 1, volumes: volumes({ 'No copy': 2 }) });
    expect(stagesOf(cleaned)[1]).toMatchObject({ state: 'done', note: 'Passed' });
    expect(nothingDone({ state: 'Done', items: [{ outcome: 'skipped' }] })).toBe(true);
    expect(nothingDone({ state: 'Done', items: [{ outcome: 'skipped' }, { outcome: 'started' }] })).toBe(false);
    expect(showLast('cutover-frozen', 'cutover')).toBe(false);   // the cutover reports at its own steps
    expect(showLast('cutover-frozen', 'pilot')).toBe(false);
    expect(showLast('pilot-cleanup', 'pilot')).toBe(true);
    expect(showLast('velero', 'data')).toBe(true);
    expect(showLast('cutover-frozen', undefined)).toBe(true);
  });

  it('says what deleting a group removes, and points to archiving when there is a cutover on record', () => {
    expect(deleteQuestion(group({}))).not.toContain('Archive');
    const text = deleteQuestion(group({ cutover: cutover({ state: 'Completed' }) }));
    expect(text).toContain('cutover on record (completed)');
    expect(text).toContain('Archive the group instead');
    expect(text).toContain('nothing changes on a cluster');
  });
});
