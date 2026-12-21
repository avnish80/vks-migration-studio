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
  it('begins a cutover with the chosen way of bringing the target up', async () => {
    render(<GroupCutover group={base} busy={false} run={run} />);
    fireEvent.click(screen.getByLabelText(/GitOps deploys it/));
    fireEvent.click(screen.getByRole('button', { name: 'Begin cutover' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/cutover', body: { source: 'gitops' } }]));
  });

  it('offers only the next step, says why the others wait, and lets the stopped check be repeated', async () => {
    const group = { ...base, cutover: cutover({ next: 'bringup', steps: [
      step('capture', 'Capture the objects', 'done', { detail: 'Backup studio-cut-1-objects, 17 objects' }), step('frozen', 'Application stopped on the source', 'done'), step('data', 'Volumes moved', 'done', { detail: '2 of 2 volumes moved' }),
      step('bringup', 'Bring up on the target', 'ready'), step('check', 'Target ready', 'blocked', { blocked: 'Bring the target up first.' }), step('complete', 'Traffic switched', 'blocked', { blocked: 'Check the target after it was brought up first.' })] }) } as AppGroup;
    render(<GroupCutover group={group} busy={false} run={run} />);
    expect(screen.getByText('Backup studio-cut-1-objects, 17 objects')).toBeTruthy();
    expect(screen.getByText('Bring the target up first.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Capture the objects' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check the target' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Complete the cutover' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Check that it is stopped again' })).toBeTruthy();
    // Nothing was restored yet: the cutover can be abandoned, once the group's name is typed.
    const abandon = screen.getByRole('button', { name: 'Abandon this cutover' }) as HTMLButtonElement;
    expect(abandon.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Bring up on the target' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/cutover/bringup', body: undefined }]));
  });

  it('shows where traffic can go, completes only when confirmed, and gives the rollback commands without running them', async () => {
    const group = { ...base, cutover: cutover({ next: 'complete', rollback: ['kubectl --context lab-target -n shop delete deployments -l velero.io/restore-name=r1', 'kubectl --context lab-source -n shop scale deployment/web --replicas=3'],
      addresses: [{ namespace: 'shop', kind: 'Service', name: 'web', hosts: [], addresses: ['192.0.2.50'], ports: [443] }],
      steps: [step('frozen', 'Application stopped on the source', 'done'), step('data', 'Volumes moved', 'not-needed'), step('bringup', 'Bring up on the target', 'done'), step('check', 'Target ready', 'done'), step('complete', 'Traffic switched', 'ready')] }) } as AppGroup;
    render(<GroupCutover group={group} busy={false} run={run} />);
    expect(screen.getByText(/192\.0\.2\.50 · ports 443/)).toBeTruthy();
    expect(screen.getByText(/scale deployment\/web --replicas=3/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Abandon this cutover' })).toBeNull();
    const complete = screen.getByRole('button', { name: 'Complete the cutover' }) as HTMLButtonElement, rollback = screen.getByText('Record the rollback') as HTMLButtonElement;
    expect(complete.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Type shop to confirm the steps below'), { target: { value: 'shop' } });
    expect(complete.disabled).toBe(true);
    expect(rollback.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Traffic now goes to the target/));
    expect(complete.disabled).toBe(false);
    fireEvent.click(complete);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/groups/g1/cutover/complete', body: { confirmGroup: 'shop', trafficSwitched: true } }]));
  });

  it('for a GitOps cutover asks the operator to say when it is deployed, and runs nothing while an action is running', () => {
    const steps = [step('frozen', 'Application stopped on the source', 'done'), step('data', 'Volumes moved', 'done'), step('bringup', 'Bring up on the target', 'ready'), step('check', 'Target ready', 'blocked'), step('complete', 'Traffic switched', 'blocked')];
    const { unmount } = render(<GroupCutover group={{ ...base, cutover: cutover({ source: 'gitops', steps }) } as AppGroup} busy={false} run={run} />);
    expect(screen.queryByRole('button', { name: 'Bring up on the target' })).toBeNull();
    expect(screen.getByRole('button', { name: 'I deployed it on the target' })).toBeTruthy();
    unmount();
    render(<GroupCutover group={{ ...base, lastAction: { state: 'Running' }, cutover: cutover({ steps: [step('capture', 'Capture the objects', 'ready')] }) } as unknown as AppGroup} busy={false} run={run} />);
    expect((screen.getByRole('button', { name: 'Capture the objects' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows how the last cutover ended and offers a new one', () => {
    render(<GroupCutover group={{ ...base, cutover: cutover({ state: 'RolledBack', closedAt: '2026-12-21T02:00:00Z' }) } as AppGroup} busy={false} run={run} />);
    expect(screen.getByText(/Last cutover: rolled back/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Begin cutover' })).toBeTruthy();
  });
});
