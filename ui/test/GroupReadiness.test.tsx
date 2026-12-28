import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GroupReadiness } from '../src/views/GroupReadiness';
import type { GroupReadinessView, ReadinessCheck } from '../src/api';

const check = (over: Partial<ReadinessCheck>): ReadinessCheck => ({ id: 'x', area: 'Platform', title: 'Operators', status: 'pass', detail: 'No workload of this group is created by an operator.', ...over });
const view = (checks: ReadinessCheck[], over: Partial<GroupReadinessView> = {}): GroupReadinessView => {
  const summary = { pass: 0, missing: 0, review: 0, note: 0 };
  for (const c of checks) summary[c.status]++;
  return { source: true, target: true, namespaces: ['shop'], workloads: 2, checks, summary, ready: summary.missing === 0, sourceAsOf: '2026-12-27T08:00:00Z', targetAsOf: '2026-12-27T07:00:00Z', ...over };
};
let answer: unknown, status = 200, calls = 0;
const mock = () => vi.stubGlobal('fetch', vi.fn(async () => { calls++; return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } }); }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); status = 200; calls = 0; });

describe('ready for the target', () => {
  it('opens with what is missing first, says how to get it, and groups the rest by area', async () => {
    answer = view([
      check({ id: 'operators' }),
      check({ id: 'op', title: 'Operator for ClickHouseInstallation', status: 'missing', detail: 'The target does not have ClickHouseInstallation.', fix: 'Install the operator that provides ClickHouseInstallation on the target.' }),
      check({ id: 'sc', area: 'Storage', title: 'StorageClass on the target', detail: 'Every volume\'s chosen class is on the target: vsan.' }),
      check({ id: 'ps', area: 'Security', title: 'Pod Security in shop', status: 'review', detail: 'The Pods need the baseline level.', fix: 'Label the namespace on the target.', commands: ['kubectl --context tgt label namespace shop pod-security.kubernetes.io/enforce=baseline --overwrite'] }),
      check({ id: 'img', title: 'Image registries', status: 'note', detail: 'Images come from harbor.lab.example.' }),
    ]);
    mock();
    render(<GroupReadiness groupId="g1" />);
    expect(await screen.findByText('1 missing')).toBeTruthy();
    expect(screen.getByText('1 to confirm')).toBeTruthy();
    expect(screen.getByText(/2 fine · 1 note/)).toBeTruthy();
    expect((screen.getByLabelText('Ready for the target?') as HTMLDetailsElement).open).toBe(true);
    // Within an area, what is missing comes before what is fine.
    const platform = screen.getByRole('region', { name: 'Platform' });
    expect([...platform.querySelectorAll('li strong')].map(e => e.textContent)).toEqual(['Operator for ClickHouseInstallation', 'Operators', 'Image registries']);
    expect(screen.getByText('Install the operator that provides ClickHouseInstallation on the target.')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Security' }).textContent).toContain('enforce=baseline');
    // Only a command looks like one; advice is ordinary text.
    expect([...document.querySelectorAll('.mono')].map(e => e.textContent)).toEqual(['kubectl --context tgt label namespace shop pod-security.kubernetes.io/enforce=baseline --overwrite']);
    expect(screen.getByText(/What this group's 2 workloads need, from the source inventory/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Network' })).toBeNull();
    // Nothing here acts on a cluster: the only control compares again.
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['compare again']);
    fireEvent.click(screen.getByRole('button', { name: 'compare again' }));
    await waitFor(() => expect(calls).toBe(2));
  });

  it('stays folded when nothing is missing', async () => {
    answer = view([check({ id: 'operators' }), check({ id: 'ps', area: 'Security', title: 'Pod Security in shop', status: 'review', detail: 'd' })], { workloads: 1 });
    mock();
    render(<GroupReadiness groupId="g1" />);
    expect(await screen.findByText('nothing missing')).toBeTruthy();
    expect(screen.getByText(/What this group's 1 workload needs, from the source inventory/)).toBeTruthy();
    expect((screen.getByLabelText('Ready for the target?') as HTMLDetailsElement).open).toBe(false);
  });

  it('asks for the target inventory when there is none, and says when the comparison failed', async () => {
    answer = view([], { target: false, targetAsOf: null });
    mock();
    const { unmount } = render(<GroupReadiness groupId="g1" />);
    expect(await screen.findByText(/There is no inventory of the target yet/)).toBeTruthy();
    unmount();
    answer = { message: 'An inventory could not be read for the comparison. Collect it again.' }; status = 422;
    render(<GroupReadiness groupId="g1" />);
    expect(await screen.findByText('An inventory could not be read for the comparison. Collect it again.')).toBeTruthy();
  });
});
