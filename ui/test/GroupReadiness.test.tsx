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
const region = (name: string) => screen.getByRole('region', { name, hidden: true });
const titles = (el: Element) => [...el.querySelectorAll('li.item summary strong')].map(e => e.textContent);

describe('ready for the target', () => {
  it('puts what needs the operator first, and keeps what is fine to one line until asked', async () => {
    answer = view([
      check({ id: 'operators' }),
      check({ id: 'ps', area: 'Security', title: 'Pod Security in shop', status: 'review', detail: 'The Pods need the baseline level.', fix: 'Label the namespace on the target.', commands: ['kubectl --context tgt label namespace shop pod-security.kubernetes.io/enforce=baseline --overwrite'] }),
      check({ id: 'op', title: 'Operator for ClickHouseInstallation', status: 'missing', detail: 'The target does not have ClickHouseInstallation.', fix: 'Install the operator that provides ClickHouseInstallation on the target.' }),
      check({ id: 'sc', area: 'Storage', title: 'StorageClass on the target', detail: 'Every volume\'s chosen class is on the target: vsan.' }),
      check({ id: 'img', title: 'Image registries', status: 'note', detail: 'Images come from harbor.lab.example.' }),
    ]);
    mock();
    const told = vi.fn();
    render(<GroupReadiness groupId="g1" onSummary={told} />);
    expect(await screen.findByText('1 missing', { selector: '.marks .badge' })).toBeTruthy();
    expect(screen.getByText('1 to confirm', { selector: '.marks .badge' })).toBeTruthy();
    // The tab above is told what was found.
    await waitFor(() => expect(told).toHaveBeenLastCalledWith({ missing: 1, review: 1 }));
    // One tile per area, with the worst of it.
    expect([...document.querySelectorAll('.tile')].map(t => [t.querySelector('.k')?.textContent, t.querySelector('.v')?.textContent, t.className.replace('tile ', '')])).toEqual([['Platform', '1 missing', 'danger'], ['Storage', 'fine', 'ok'], ['Network', 'nothing to check', 'plain'], ['Security', '1 to confirm', 'warn']]);
    // What is missing comes before what is to confirm, across areas, each open and tagged with its area.
    const needs = region('Needs you');
    expect(titles(needs)).toEqual(['Operator for ClickHouseInstallation', 'Pod Security in shop']);
    expect([...needs.querySelectorAll('.tag')].map(e => e.textContent)).toEqual(['Platform', 'Security']);
    expect([...needs.querySelectorAll('details')].every(d => (d as HTMLDetailsElement).open)).toBe(true);
    expect(needs.textContent).toContain('What to do: Install the operator that provides ClickHouseInstallation on the target.');
    // Only a command looks like one, and it can be copied; advice is ordinary text.
    expect([...document.querySelectorAll('.mono')].map(e => e.textContent)).toEqual(['kubectl --context tgt label namespace shop pod-security.kubernetes.io/enforce=baseline --overwrite']);
    expect(screen.getByRole('button', { name: /^Copy command: kubectl --context tgt label namespace shop/ })).toBeTruthy();
    expect(screen.getByText(/What this group's 2 workloads need, from the source inventory/)).toBeTruthy();
    // The rest is one line until it is asked for.
    const rest = region('Fine or only to know');
    expect(rest.textContent).toContain('2 fine · 1 note');
    expect(titles(rest)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'show' }));
    expect(titles(region('Platform'))).toEqual(['Operators', 'Image registries']);
    expect(titles(region('Storage'))).toEqual(['StorageClass on the target']);
    expect(screen.queryByRole('region', { name: 'Security', hidden: true })).toBeNull();
    expect((region('Platform').querySelector('details') as HTMLDetailsElement).open).toBe(false);
    // Nothing here acts on a cluster.
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Copy', 'hide', 'compare again']);
    fireEvent.click(screen.getByRole('button', { name: 'compare again' }));
    await waitFor(() => expect(calls).toBe(2));
  });

  it('says so when nothing needs the operator', async () => {
    answer = view([check({ id: 'operators' })], { workloads: 1 });
    mock();
    const told = vi.fn();
    render(<GroupReadiness groupId="g1" onSummary={told} />);
    expect(await screen.findByText('nothing missing')).toBeTruthy();
    expect(screen.getByText(/What this group's 1 workload needs, from the source inventory/)).toBeTruthy();
    expect(region('Needs you').textContent).toContain('Nothing is missing on the target for this group');
    await waitFor(() => expect(told).toHaveBeenLastCalledWith({ missing: 0, review: 0 }));
  });

  it('asks for the target inventory when there is none, and says when the comparison failed', async () => {
    answer = view([], { target: false, targetAsOf: null });
    mock();
    const told = vi.fn();
    const { unmount } = render(<GroupReadiness groupId="g1" onSummary={told} />);
    expect(await screen.findByText(/There is no inventory of the target yet/)).toBeTruthy();
    expect(told).toHaveBeenLastCalledWith(null);
    unmount();
    answer = { message: 'An inventory could not be read for the comparison. Collect it again.' }; status = 422;
    render(<GroupReadiness groupId="g1" />);
    expect(await screen.findByText('An inventory could not be read for the comparison. Collect it again.')).toBeTruthy();
  });
});
