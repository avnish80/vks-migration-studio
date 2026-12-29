import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GroupNetwork } from '../src/views/GroupNetwork';
import type { GroupNetworkView, NetworkEntry } from '../src/api';

const entry = (over: Partial<NetworkEntry>): NetworkEntry => ({ id: 'shop/Ingress/web', namespace: 'shop', kind: 'Ingress', name: 'web', how: 'Ingress', hosts: ['shop.example.com'], ports: [80, 443], tls: ['shop-tls'], class: 'nginx', source: ['10.20.0.8'], target: null, notes: [], ...over });
const view = (over: Partial<GroupNetworkView> = {}): GroupNetworkView => ({ source: true, sourceAsOf: '2026-12-27T08:00:00Z', targetSeenAt: null, namespaces: ['shop'], observed: true, entries: [], records: [], outbound: [], warnings: [{ id: 'outbound', title: 'Outbound addresses change', detail: 'From the target the group\'s own calls come from other addresses.' }], summary: { entries: 0, hosts: 0, outbound: 0, known: 0 }, ...over });
let answer: unknown, status = 200, calls: string[] = [];
const mock = () => vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(url); return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } }); }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); status = 200; calls = []; });

describe('network plan', () => {
  it('lists the entry points and the DNS records, with the target side open until it is known', async () => {
    answer = view({
      entries: [entry({}), entry({ id: 'shop/Service/api', kind: 'Service', name: 'api', how: 'LoadBalancer', hosts: [], ports: [443], tls: [], class: null, source: ['10.20.0.50'], notes: ['asks for the address 10.20.0.50'] })],
      records: [{ host: 'shop.example.com', now: ['10.20.0.8'], then: null, type: 'A', through: 'shop/Ingress/web' }],
      warnings: [{ id: 'fixed:shop/api', title: 'Fixed address on shop/api', detail: 'This LoadBalancer Service asks for 10.20.0.50.' }, { id: 'outbound', title: 'Outbound addresses change', detail: 'd' }],
      summary: { entries: 2, hosts: 1, outbound: 0, known: 0 },
    });
    mock();
    render(<GroupNetwork groupId="g1" />);
    expect(await screen.findByText('2 entry points')).toBeTruthy();
    expect(screen.getByText('1 host name')).toBeTruthy();
    expect(screen.getByText(/known after the cutover's target check/)).toBeTruthy();
    const entries = screen.getByRole('region', { name: 'Entry points', hidden: true });
    expect([...entries.querySelectorAll('tbody tr')].map(r => r.textContent)).toEqual([
      'Ingress shop/webclass nginx · ports 80, 443shop.example.com10.20.0.8after the target check',
      'LoadBalancer shop/apiport 443 · asks for the address 10.20.0.50none10.20.0.50after the target check',
    ]);
    const dns = screen.getByRole('region', { name: 'DNS records to change', hidden: true });
    expect(dns.querySelector('tbody tr')?.textContent).toBe('shop.example.comA10.20.0.8after the target check');
    expect(dns.textContent).toContain('the Studio asks no DNS server');
    expect(screen.getByRole('region', { name: 'To keep in mind', hidden: true }).textContent).toContain('Fixed address on shop/api');
    expect(screen.queryByRole('region', { name: 'Outside destinations', hidden: true })).toBeNull();
    // Nothing here acts on a cluster or on DNS: the table can be saved and read again.
    expect(screen.getAllByRole('button', { hidden: true }).map(b => b.textContent)).toEqual(['Download as CSV', 'Read again']);
    fireEvent.click(screen.getByRole('button', { name: 'Read again', hidden: true }));
    await waitFor(() => expect(calls).toEqual(['/api/groups/g1/network', '/api/groups/g1/network']));
  });

  it('shows the target\'s addresses once the cutover\'s check has seen them', async () => {
    answer = view({ targetSeenAt: '2026-12-27T19:53:00Z', entries: [entry({ target: ['10.30.0.9'] })], records: [{ host: 'shop.example.com', now: ['10.20.0.8'], then: ['10.30.0.9'], type: 'A', through: 'shop/Ingress/web' }], summary: { entries: 1, hosts: 1, outbound: 0, known: 1 } });
    mock();
    render(<GroupNetwork groupId="g1" />);
    expect(await screen.findByText('target addresses known')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'DNS records to change', hidden: true }).querySelector('tbody tr')?.textContent).toBe('shop.example.comA10.20.0.810.30.0.9');
    expect(screen.getByText(/target addresses as the cutover's check saw them/)).toBeTruthy();
  });

  it('says which class on the target serves each Ingress and what its settings become', async () => {
    answer = view({ targetAsOf: '2026-12-27T07:00:00Z', entries: [entry({})], summary: { entries: 1, hosts: 1, outbound: 0, known: 0 }, translation: { classes: [{ name: 'contour', controller: 'projectcontour.io/ingress-controller', isDefault: false }], how: { annotation: 'Annotation on the Ingress', httpproxy: 'Rewrite as an HTTPProxy', service: 'Annotation on the Service', none: 'No counterpart' },
      ingresses: [{ id: 'shop/web', class: 'nginx', status: 'absent', servedBy: null, suggest: 'contour', settings: [{ annotation: 'nginx.ingress.kubernetes.io/rewrite-target', how: 'httpproxy', to: 'pathRewritePolicy' }] }, { id: 'shop/plain', class: null, status: 'default', servedBy: 'contour', suggest: null, settings: [] }] } });
    mock();
    render(<GroupNetwork groupId="g1" />);
    const part = await screen.findByRole('region', { name: 'Ingresses on the target', hidden: true });
    expect([...part.querySelectorAll('li > .badge')].map(b => b.textContent)).toEqual(['not served', 'fine']);
    expect(part.textContent).toContain('Asks for the class nginx, which the target does not have. Set it to contour for the target.');
    expect(part.textContent).toContain('Names no class; the target\'s default class contour serves it.');
    expect(part.querySelector('tbody tr')?.textContent).toBe('nginx.ingress.kubernetes.io/rewrite-targetRewrite as an HTTPProxypathRewritePolicy');
    expect(part.textContent).toContain('The Studio rewrites nothing.');
  });

  it('says so when nothing reaches the group, lists what it reaches outside, and tells an old inventory apart', async () => {
    answer = view({ outbound: [{ namespace: 'shop', name: 'pay', how: 'ExternalName Service', to: 'pay.partner.example' }], summary: { entries: 0, hosts: 0, outbound: 1, known: 0 } });
    mock();
    const first = render(<GroupNetwork groupId="g1" />);
    expect(await screen.findByText('no entry points')).toBeTruthy();
    expect(screen.getByText(/Nothing in this group's namespace is reached from outside/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Outside destinations', hidden: true }).textContent).toContain('pay.partner.example');
    expect(screen.queryByRole('button', { name: 'Download as CSV', hidden: true })).toBeNull();
    first.unmount();
    answer = view({ observed: false, entries: [entry({ source: [] })], summary: { entries: 1, hosts: 1, outbound: 0, known: 0 } });
    const second = render(<GroupNetwork groupId="g1" />);
    expect(await screen.findByText('not in this inventory')).toBeTruthy();
    second.unmount();
    // No source inventory: nothing to show. A failure is said plainly.
    answer = view({ source: false });
    const none = render(<GroupNetwork groupId="g1" />);
    await waitFor(() => expect(calls.length).toBe(3));
    expect(none.container.textContent).toBe('');
    none.unmount();
    answer = { message: 'The source inventory could not be read for the network plan. Collect it again.' }; status = 422;
    render(<GroupNetwork groupId="g1" />);
    expect(await screen.findByText('The source inventory could not be read for the network plan. Collect it again.')).toBeTruthy();
  });
});
