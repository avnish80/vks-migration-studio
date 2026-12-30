import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GroupNetwork } from '../src/views/GroupNetwork';
import { Tabs } from '../src/views/parts';
import type { GroupNetworkView, NetworkEntry } from '../src/api';

const entry = (over: Partial<NetworkEntry>): NetworkEntry => ({ id: 'shop/Ingress/web', namespace: 'shop', kind: 'Ingress', name: 'web', how: 'Ingress', hosts: ['shop.example.com'], ports: [80, 443], tls: ['shop-tls'], class: 'nginx', via: null, source: ['10.20.0.8'], target: null, notes: [], ...over });
const outbound = { id: 'outbound', title: 'Outbound addresses change', detail: 'From the target the group\'s own calls come from other addresses.', level: 'know' as const };
const view = (over: Partial<GroupNetworkView> = {}): GroupNetworkView => ({ source: true, sourceAsOf: '2026-12-27T08:00:00Z', targetSeenAt: null, namespaces: ['shop'], observed: true, entries: [], records: [], outbound: [], warnings: [outbound], summary: { entries: 0, hosts: 0, outbound: 0, known: 0, own: 0, act: 0 }, ...over });
let answer: unknown, status = 200, calls: string[] = [];
const mock = () => vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(url); return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } }); }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); status = 200; calls = []; });
const region = (name: string) => screen.getByRole('region', { name, hidden: true });
const tiles = () => [...document.querySelectorAll('.tile')].map(t => [t.querySelector('.k')?.textContent, t.querySelector('.v')?.textContent]);

describe('network plan', () => {
  it('reads each entry point from where it is today to where it will be, and lists the DNS records', async () => {
    answer = view({
      entries: [entry({}), entry({ id: 'shop/Service/api', kind: 'Service', name: 'api', how: 'LoadBalancer', hosts: [], ports: [443], tls: [], class: null, source: ['10.20.0.50'], notes: ['asks for the address 10.20.0.50'] })],
      records: [{ host: 'shop.example.com', now: ['10.20.0.8'], then: null, via: null, type: 'A', through: 'shop/Ingress/web' }],
      warnings: [{ id: 'fixed:shop/api', title: 'Fixed address on shop/api', detail: 'This LoadBalancer Service asks for 10.20.0.50.', level: 'act' }, outbound],
      summary: { entries: 2, hosts: 1, outbound: 0, known: 0, own: 2, act: 1 },
    });
    mock();
    const told = vi.fn();
    render(<GroupNetwork groupId="g1" onSummary={told} />);
    await screen.findByRole('region', { name: 'Entry points', hidden: true });
    await waitFor(() => expect(told).toHaveBeenLastCalledWith({ entries: 2, act: 1 }));
    expect(tiles()).toEqual([['Entry points', '2'], ['Host names', '1'], ['Target addresses', 'after the target check'], ['To settle before the cutover', '1']]);
    expect([...region('Entry points').querySelectorAll('li.entry')].map(r => [r.querySelector('.entry-host')?.textContent, r.querySelector('.entry-what .hint')?.textContent, r.querySelector('.entry-flow')?.textContent])).toEqual([
      ['shop.example.com', 'Ingress shop/web · class nginx · ports 80, 443', '10.20.0.8 → after the target check'],
      ['no host name', 'LoadBalancer shop/api · port 443 · asks for the address 10.20.0.50', '10.20.0.50 → after the target check'],
    ]);
    const dns = region('DNS records to change');
    expect(dns.querySelector('tbody tr')?.textContent).toBe('shop.example.comA10.20.0.8after the target check');
    expect(dns.textContent).toContain('the Studio asks no DNS server');
    // What is to settle is apart from what is only to know, and open.
    const settle = region('To settle before the cutover');
    expect(settle.textContent).toContain('Fixed address on shop/api');
    expect((settle.querySelector('details') as HTMLDetailsElement).open).toBe(true);
    expect(region('Good to know').textContent).toContain('Outbound addresses change');
    expect((region('Good to know').querySelector('details') as HTMLDetailsElement).open).toBe(false);
    expect(screen.queryByRole('region', { name: 'Outside destinations', hidden: true })).toBeNull();
    // Nothing here acts on a cluster or on DNS: the table can be saved and read again.
    expect(screen.getAllByRole('button', { hidden: true }).map(b => b.textContent)).toEqual(['Download as CSV', 'Read again']);
    fireEvent.click(screen.getByRole('button', { name: 'Read again', hidden: true }));
    await waitFor(() => expect(calls).toEqual(['/api/groups/g1/network', '/api/groups/g1/network']));
  });

  it('shows the target\'s addresses once the cutover\'s check has seen them', async () => {
    answer = view({ targetSeenAt: '2026-12-27T19:53:00Z', entries: [entry({ target: ['10.30.0.9'] })], records: [{ host: 'shop.example.com', now: ['10.20.0.8'], then: ['10.30.0.9'], via: null, type: 'A', through: 'shop/Ingress/web' }], summary: { entries: 1, hosts: 1, outbound: 0, known: 1, own: 1, act: 0 } });
    mock();
    render(<GroupNetwork groupId="g1" />);
    await screen.findByRole('region', { name: 'Entry points', hidden: true });
    expect(tiles()[2]).toEqual(['Target addresses', 'known']);
    expect(document.querySelector('.entry-flow')?.textContent).toBe('10.20.0.8 → 10.30.0.9');
    expect(region('DNS records to change').querySelector('tbody tr')?.textContent).toBe('shop.example.comA10.20.0.810.30.0.9');
    expect(screen.getByText(/target addresses as the cutover's check saw them/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'To settle before the cutover', hidden: true })).toBeNull();
  });

  it('does not promise an address for an entry point that is reached through a gateway outside the group', async () => {
    const via = 'the mesh\'s ingress gateway';
    answer = view({ entries: [entry({ id: 'shop/Gateway/gw', kind: 'Gateway', name: 'gw', how: 'Mesh gateway', hosts: ['mesh.example.com'], ports: [80], tls: [], class: null, via, source: [] })], records: [{ host: 'mesh.example.com', now: [], then: null, via, type: null, through: 'shop/Gateway/gw' }], summary: { entries: 1, hosts: 1, outbound: 0, known: 0, own: 0, act: 1 },
      warnings: [{ id: 'elsewhere', title: 'Addresses that are not this group\'s', detail: 'd', level: 'act' }, outbound] });
    mock();
    render(<GroupNetwork groupId="g1" />);
    await screen.findByRole('region', { name: 'Entry points', hidden: true });
    expect(document.querySelector('.entry-flow')?.textContent).toBe('address of the mesh\'s ingress gateway, outside this group');
    expect(region('DNS records to change').querySelector('tbody tr')?.textContent).toBe('mesh.example.comaddress of the mesh\'s ingress gateway, outside this groupthat gateway\'s address on the target');
    expect(tiles()[2]).toEqual(['Target addresses', 'none of its own']);
    expect(document.body.textContent).not.toContain('after the target check');
  });

  it('says which class on the target serves each Ingress and what its settings become', async () => {
    const how = { annotation: 'Annotation on the Ingress', httpproxy: 'Rewrite as an HTTPProxy', service: 'Annotation on the Service', none: 'No counterpart' };
    const ingresses = [{ id: 'shop/web', class: 'nginx', status: 'absent' as const, servedBy: null, suggest: 'contour', settings: [{ annotation: 'nginx.ingress.kubernetes.io/rewrite-target', how: 'httpproxy' as const, to: 'pathRewritePolicy' }] }, { id: 'shop/plain', class: null, status: 'default' as const, servedBy: 'contour', suggest: null, settings: [] }];
    answer = view({ targetAsOf: '2026-12-27T07:00:00Z', entries: [entry({})], summary: { entries: 1, hosts: 1, outbound: 0, known: 0, own: 1, act: 0 }, translation: { classes: [{ name: 'contour', controller: 'projectcontour.io/ingress-controller', isDefault: false }], how, ingresses } });
    mock();
    const first = render(<GroupNetwork groupId="g1" />);
    const part = await screen.findByRole('region', { name: 'Ingresses on the target', hidden: true });
    expect([...part.querySelectorAll('li.item summary .badge')].map(b => b.textContent)).toEqual(['not served', 'fine']);
    expect(part.textContent).toContain('Asks for the class nginx, which the target does not have. Set it to contour for the target.');
    expect(part.textContent).toContain('Names no class; the target\'s default class contour serves it.');
    expect(part.querySelector('tbody tr')?.textContent).toBe('nginx.ingress.kubernetes.io/rewrite-targetRewrite as an HTTPProxypathRewritePolicy');
    expect(part.textContent).toContain('The Studio rewrites nothing.');
    first.unmount();
    // A target with no ingress controller at all is said plainly, with what to do.
    answer = view({ entries: [entry({})], summary: { entries: 1, hosts: 1, outbound: 0, known: 0, own: 1, act: 1 }, translation: { classes: [], how, ingresses: [{ id: 'shop/web', class: null, status: 'unnamed', servedBy: null, suggest: null, settings: [] }] } });
    answer = { ...(answer as GroupNetworkView), warnings: [{ id: 'unserved', title: '1 Ingress nobody would serve on the target', detail: 'shop/web (no class). The target has no IngressClass at all.', level: 'act' }, outbound] };
    render(<GroupNetwork groupId="g1" />);
    expect((await screen.findByRole('region', { name: 'Ingresses on the target', hidden: true })).textContent).toContain('Names no class, and the target has no ingress controller at all (no IngressClass). Install one before the cutover; Contour is the one VKS ships.');
    // It is said in full once, where the Ingress is listed; among what is to settle it is only counted.
    const settle = region('To settle before the cutover');
    expect(settle.textContent).toContain('1 Ingress nobody would serve on the target');
    expect(settle.textContent).toContain('Listed under "Ingresses on the target", with what to do.');
    expect(settle.textContent).not.toContain('The target has no IngressClass at all.');
  });

  it('says so when nothing reaches the group, lists what it reaches outside, and tells an old inventory apart', async () => {
    answer = view({ outbound: [{ namespace: 'shop', name: 'pay', how: 'ExternalName Service', to: 'pay.partner.example' }], summary: { entries: 0, hosts: 0, outbound: 1, known: 0, own: 0, act: 0 } });
    mock();
    const told = vi.fn();
    const first = render(<GroupNetwork groupId="g1" onSummary={told} />);
    expect(await screen.findByText(/Nothing in this group's namespace is reached from outside/)).toBeTruthy();
    expect(region('Outside destinations').textContent).toContain('pay.partner.example');
    expect(screen.queryByRole('button', { name: 'Download as CSV', hidden: true })).toBeNull();
    await waitFor(() => expect(told).toHaveBeenLastCalledWith({ entries: 0, act: 0 }));
    first.unmount();
    answer = view({ observed: false, entries: [entry({ source: [] })], summary: { entries: 1, hosts: 1, outbound: 0, known: 0, own: 1, act: 0 } });
    const second = render(<GroupNetwork groupId="g1" />);
    expect(await screen.findByText('not in this inventory')).toBeTruthy();
    second.unmount();
    // No source inventory: it says so. A failure is said plainly.
    answer = view({ source: false });
    const none = render(<GroupNetwork groupId="g1" />);
    expect(await screen.findByText(/There is no source inventory yet/)).toBeTruthy();
    none.unmount();
    answer = { message: 'The source inventory could not be read for the network plan. Collect it again.' }; status = 422;
    render(<GroupNetwork groupId="g1" />);
    expect(await screen.findByText('The source inventory could not be read for the network plan. Collect it again.')).toBeTruthy();
  });
});

describe('tabs', () => {
  it('show a mark on a tab and tell which was chosen', () => {
    const chosen = vi.fn();
    render(<Tabs label="This group" value="steps" onChange={chosen} tabs={[{ key: 'steps', label: 'Steps' }, { key: 'readiness', label: 'Readiness', mark: { text: '1 missing', tone: 'danger' } }, { key: 'network', label: 'Network', mark: null }]} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(t => [t.textContent, t.getAttribute('aria-selected')])).toEqual([['Steps', 'true'], ['Readiness1 missing', 'false'], ['Network', 'false']]);
    const second = tabs[1] as HTMLElement;
    expect(second.querySelector('.badge.danger')?.textContent).toBe('1 missing');
    fireEvent.click(second);
    expect(chosen).toHaveBeenCalledWith('readiness');
  });
});
