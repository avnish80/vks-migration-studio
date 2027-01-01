import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GroupRehearsal, took } from '../src/views/GroupRehearsal';
import { GroupCutover } from '../src/views/GroupCutover';
import { nextStep } from '../src/groupStage';
import type { AppGroup, GroupRehearsalView } from '../src/api';

const rehearsal = (over: Partial<GroupRehearsalView> = {}): GroupRehearsalView => ({ id: 'r1', state: 'Ready', startedAt: '2026-12-26T02:00:00Z', closedAt: null, namespaces: ['shop-rehearsal'], ready: { at: '2026-12-26T02:06:00Z', seconds: 130 }, waiting: null, reason: null, workloads: 3, nothingLeft: false,
  look: ['kubectl --context lab-target -n shop-rehearsal get pods,pvc'], cleanup: ['kubectl --context lab-target delete namespace shop-rehearsal'], ...over });
const group = (over: Record<string, unknown> = {}): AppGroup => ({ id: 'g1', name: 'shop', scope: 'namespace', namespace: 'shop', namespaces: ['shop'], members: [{ resource: 'shop/Deployment/web', present: true }], pilots: { Cleaned: 1 }, pilotsPassed: 1, summary: { workloads: 1, missing: 0, blocked: 0, review: 0, states: {} },
  volumes: { count: 0, gib: 0, decided: 0, byMethod: {}, copies: {}, items: [] }, logins: [], cutover: null, lastAction: null, rehearsal: null, ...over }) as unknown as AppGroup;
let calls: { url: string; body: unknown }[];
const run = async (work: () => Promise<unknown>, done?: () => void) => { await work(); done?.(); };

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('group rehearsal', () => {
  it('says how long something took the way people do', () => {
    expect([took(40), took(89), took(130), took(600)]).toEqual(['40 s', '89 s', '2 min', '10 min']);
  });

  it('starts only once it is understood that a second copy of the application runs, and says where', async () => {
    render(<GroupRehearsal group={group()} busy={false} run={run} />);
    expect(screen.getByText(/in namespaces of its own \(shop-rehearsal\)/)).toBeTruthy();
    // What is read once is a click away; what it does and where is in view.
    expect((screen.getByText('Cut off from the network.').closest('details') as HTMLDetailsElement).open).toBe(false);
    expect(screen.getByText('What a rehearsal does, leaves out and needs')).toBeTruthy();
    const start = screen.getByRole('button', { name: 'Start a rehearsal' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/A second copy of this application may start on the target/));
    fireEvent.click(start);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/rehearsal', body: { confirmGroup: 'shop', secondCopyUnderstood: true } }]));
  });

  it('shows what a rehearsal found, how to look at it, and leaves removing it to the operator', async () => {
    const { rerender } = render(<GroupRehearsal group={group({ rehearsal: rehearsal() })} busy={false} run={run} />);
    expect(screen.getByText('The rehearsal passed.')).toBeTruthy();
    // One sentence in one paragraph: an alert lays its children out side by side.
    expect(screen.getByText('The rehearsal passed.').parentElement?.tagName).toBe('P');
    expect(screen.getByText('2 min')).toBeTruthy();
    expect(screen.getByText('kubectl --context lab-target -n shop-rehearsal get pods,pvc')).toBeTruthy();
    expect(screen.getByText('kubectl --context lab-target delete namespace shop-rehearsal')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy the commands to end the rehearsal' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start a rehearsal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Look again' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'I removed it: check' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/rehearsal/ended', body: undefined }]));
    // The check found the side namespace still there: it says so, and the rehearsal stays open.
    rerender(<GroupRehearsal group={group({ rehearsal: rehearsal(), lastAction: { id: 'a', kind: 'rehearsal-ended', state: 'Refused', at: '', finishedAt: '', note: 'Still on the target: shop-rehearsal.', items: [] } })} busy={false} run={run} />);
    expect(screen.getByText('Still on the target: shop-rehearsal.')).toBeTruthy();

    // One that is not ready is a finding, and can be looked at again.
    calls = [];
    rerender(<GroupRehearsal group={group({ rehearsal: rehearsal({ state: 'NotReady', ready: null, waiting: 'Not ready yet in the rehearsal: shop-rehearsal/StatefulSet/db (0 of 1 ready).' }) })} busy={false} run={run} />);
    expect(screen.getByText('The rehearsal is up but not ready.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/rehearsal/check', body: undefined }]));
    rerender(<GroupRehearsal group={group({ rehearsal: rehearsal({ state: 'Failed', ready: null, reason: 'Copy of the claims into shop-rehearsal ended as PartiallyFailed (2 errors).' }) })} busy={false} run={run} />);
    expect(screen.getByRole('alert').textContent).toContain('could not be brought up');
    expect(screen.queryByRole('button', { name: 'Look again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'I removed it: check' })).toBeTruthy();
    rerender(<GroupRehearsal group={group({ rehearsal: rehearsal({ state: 'Starting', ready: null }), lastAction: { id: 'a', kind: 'rehearsal-up', state: 'Running', at: '', finishedAt: null, note: 'Snapshot of the claims on the target: in progress', items: [] } })} busy={false} run={run} />);
    expect(screen.getByRole('status').textContent).toContain('Snapshot of the claims on the target: in progress');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps the result of the last rehearsal next to the offer of a new one', () => {
    const { rerender } = render(<GroupRehearsal group={group({ rehearsal: rehearsal({ state: 'Ended', closedAt: '2026-12-26T03:00:00Z', look: [], cleanup: [] }) })} busy={false} run={run} />);
    expect(screen.getByText('passed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start a rehearsal' })).toBeTruthy();
    rerender(<GroupRehearsal group={group({ rehearsal: rehearsal({ state: 'Ended', ready: null, nothingLeft: true, reason: 'Namespace shop-rehearsal already exists on the target.', look: [], cleanup: [] }) })} busy={false} run={run} />);
    expect(screen.getByText(/The last rehearsal was not started: Namespace shop-rehearsal already exists/)).toBeTruthy();
    rerender(<GroupRehearsal group={group({ rehearsal: rehearsal({ state: 'Ended', ready: null, waiting: 'db was not ready.', look: [], cleanup: [] }) })} busy={false} run={run} />);
    expect(screen.getByText('did not pass')).toBeTruthy();
  });

  it('is the next step while it is on the target, and holds the cutover back', () => {
    expect(nextStep(group({ rehearsal: rehearsal({ state: 'Starting', ready: null }) }))).toMatchObject({ who: 'studio', title: 'The rehearsal is starting', stage: 'cutover' });
    const passed = nextStep(group({ rehearsal: rehearsal() }));
    expect(passed).toMatchObject({ who: 'you', title: 'The rehearsal passed: look at it, then end it', stage: 'cutover', go: 'Show the rehearsal' });
    expect(passed.detail).toContain('came up in 2 min');
    expect(nextStep(group({ rehearsal: rehearsal({ state: 'NotReady', ready: null, waiting: 'db is not ready.' }) }))).toMatchObject({ who: 'you', title: 'The rehearsal is up but not ready' });
    expect(nextStep(group({ rehearsal: rehearsal({ state: 'Ended' }) })).title).toBe('Begin the cutover');
    const { rerender } = render(<GroupCutover group={group()} busy={false} run={run} held="A rehearsal of this group is on the target. End it above; then the cutover can begin." />);
    expect(screen.getByText(/End it above; then the cutover can begin/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Begin cutover' })).toBeNull();
    rerender(<GroupCutover group={group()} busy={false} run={run} />);
    expect(screen.getByRole('button', { name: 'Begin cutover' })).toBeTruthy();
  });

  it('starts a cut-over group over only on the operator\'s word that the target is free', async () => {
    const done = { id: 'c1', state: 'Completed', source: 'manual', startedAt: '2026-12-24T09:00:00Z', closedAt: '2026-12-24T10:00:00Z', problem: null, next: null, steps: [], addresses: [], rollback: [] };
    const { rerender } = render(<GroupCutover group={group({ cutover: done })} busy={false} run={run} />);
    // A completed group is not cut over again on top of itself: it is started over first.
    expect(screen.queryByRole('button', { name: 'Begin cutover' })).toBeNull();
    const again = screen.getByRole('button', { name: 'Start over' }) as HTMLButtonElement;
    expect(again.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/The application no longer runs on the target/));
    fireEvent.click(again);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/cutover/start-over', body: { confirmGroup: 'shop', targetRemoved: true } }]));
    rerender(<GroupCutover group={group({ cutover: { ...done, state: 'StartedOver' } })} busy={false} run={run} />);
    expect(screen.getByText(/Last cutover: completed, then started over/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Begin cutover' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
    expect(nextStep(group({ cutover: { ...done, state: 'StartedOver' } })).title).toBe('Begin the cutover');
  });
});
