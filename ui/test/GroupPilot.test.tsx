import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GroupPilot, pilotNext, pilotWord } from '../src/views/GroupPilot';
import type { AppGroup } from '../src/api';

type Member = AppGroup['members'][number];
const member = (over: Partial<Member> = {}): Member => ({ resource: 'shop/Deployment/web', namespace: 'shop', kind: 'Deployment', name: 'web', present: true, workloadId: 'w1', state: 'Assessed', blockers: 0, reviews: 0, plan: null, run: null, ...over });
const group = (...members: Member[]) => ({ id: 'g1', name: 'shop', members }) as unknown as AppGroup;
const planned = { plan: { id: 'p1', blockers: 0 } };
let calls: { url: string; body: unknown }[];
const run = async (work: () => Promise<unknown>) => { await work(); };

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('group pilot', () => {
  it('says where each workload stands in plain words, and which step comes next', () => {
    expect(pilotWord(member()).text).toBe('not run yet');
    expect(pilotWord(member({ plan: { id: 'p', blockers: 2 } })).text).toBe('cannot run: 2 things to solve on the workload');
    expect(pilotWord(member({ ...planned, run: { id: 'r', state: 'Deploying' } })).key).toBe('busy');
    expect(pilotWord(member({ ...planned, run: { id: 'r', state: 'NeedsRecovery' } })).key).toBe('attention');
    expect(pilotWord(member({ ...planned, state: 'PilotPassed' })).text).toBe('passed, removed from the target');
    expect(pilotNext('run', [member(), member(planned)])).toBe('plan');
    expect(pilotNext('run', [member(planned), member({ ...planned, run: { id: 'r', state: 'Validated' } })])).toBe('validate');
    expect(pilotNext('run', [member({ ...planned, run: { id: 'r', state: 'Validating' } })])).toBe('wait');
    expect(pilotNext('run', [member({ ...planned, run: { id: 'r', state: 'PilotPassed' } }), member({ plan: { id: 'p', blockers: 1 } })])).toBeNull();
    expect(pilotNext('cleanup', [member({ ...planned, run: { id: 'r', state: 'PilotPassed' } })])).toBe('inspect');
    expect(pilotNext('cleanup', [member({ ...planned, run: { id: 'r', state: 'Inspected' } })])).toBe('cleanup');
    expect(pilotNext('cleanup', [member({ ...planned, state: 'PilotPassed' })])).toBeNull();
    // A workload that is gone from the source takes no part.
    expect(pilotNext('run', [member({ present: false })])).toBeNull();
  });

  it('runs plan, check and start as one action, then stops and offers the clean-up', async () => {
    const { rerender } = render(<GroupPilot group={group(member())} busy={false} run={run} />);
    const start = screen.getByRole('button', { name: 'Run the pilot' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);   // what the target needs is confirmed first
    fireEvent.click(screen.getByLabelText(/What each workload needs on the target is there/));
    fireEvent.click(start);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/pilots/plan', body: {} }]));
    rerender(<GroupPilot group={group(member(planned))} busy={false} run={run} />);
    await waitFor(() => expect(calls[1]).toEqual({ url: '/api/groups/g1/pilots/validate', body: { acknowledgePrerequisites: true } }));
    // While the engine works, nothing more is asked of it.
    rerender(<GroupPilot group={group(member({ ...planned, run: { id: 'r1', state: 'Validating' } }))} busy={false} run={run} />);
    expect(screen.getByRole('status').textContent).toContain('This page follows it.');
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<GroupPilot group={group(member({ ...planned, run: { id: 'r1', state: 'Validated' } }))} busy={false} run={run} />);
    await waitFor(() => expect(calls[2]).toEqual({ url: '/api/groups/g1/pilots/deploy', body: { confirmGroup: 'shop' } }));
    rerender(<GroupPilot group={group(member({ ...planned, run: { id: 'r1', state: 'PilotPassed' } }))} busy={false} run={run} />);
    expect(await screen.findByText('The pilot passed for every workload.')).toBeTruthy();
    expect(calls).toHaveLength(3);

    // Cleaning up removes things from the target, so it is asked for on its own: it looks first, then removes.
    const clean = screen.getByRole('button', { name: 'Clean up the pilot' }) as HTMLButtonElement;
    expect(clean.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/has been reviewed with the owners/));
    fireEvent.click(clean);
    await waitFor(() => expect(calls[3]).toEqual({ url: '/api/groups/g1/pilots/inspect', body: {} }));
    rerender(<GroupPilot group={group(member({ ...planned, run: { id: 'r1', state: 'Inspected' } }))} busy={false} run={run} />);
    await waitFor(() => expect(calls[4]).toEqual({ url: '/api/groups/g1/pilots/cleanup', body: { confirmGroup: 'shop', acknowledgeExternalState: true } }));
    rerender(<GroupPilot group={group(member({ ...planned, state: 'PilotPassed' }))} busy={false} run={run} />);
    expect(await screen.findByText('passed, removed from the target')).toBeTruthy();
    expect(calls).toHaveLength(5);
  });

  it('stops by itself when a step keeps ending the same way, instead of repeating it', async () => {
    const { rerender } = render(<GroupPilot group={group(member(planned))} busy={false} run={run} />);
    fireEvent.click(screen.getByLabelText(/What each workload needs on the target is there/));
    fireEvent.click(screen.getByRole('button', { name: 'Continue the pilot' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/pilots/validate', body: { acknowledgePrerequisites: true } }]));
    // The checks failed: the run is closed, and the workload is back where it was, with a newer plan.
    rerender(<GroupPilot group={group(member({ plan: { id: 'p2', blockers: 0 } }))} busy={false} run={run} />);
    expect(await screen.findByText(/The pilot stopped while checking the target\./)).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Continue the pilot' })).toBeTruthy();
  });
});
