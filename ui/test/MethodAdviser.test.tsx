import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MethodAdviser, slowerChoice, span, type Way, type Ways } from '../src/views/MethodAdviser';

const way = (method: string, label: string, over: Partial<Way>): Way => ({ method, label, fits: 3, fitsAll: true, aheadMinutes: 0, downtimeMinutes: null, passes: 0, notes: [`${label} note`], ...over });
const ways = (decided: Record<string, number>): Ways => ({ copyMiBps: 10, parallel: 2, volumes: 3, gib: 45, shortestDowntime: 'rsync-copy', leastCopying: 'fcd-adoption', decided, methods: [
  way('fcd-adoption', 'Zero-copy adoption', { downtimeMinutes: 15 }),
  way('rsync-copy', 'Direct copy', { aheadMinutes: 77, downtimeMinutes: 4, downtimePlus: 'the changes since the first copy', passes: 1 }),
  way('velero-kopia', 'Velero with S3', { downtimeMinutes: 231, passes: 3 }),
  way('app-replication', 'Application replication', { fits: 2, fitsAll: false }),
] });

beforeEach(() => { localStorage.setItem('vks-migration-studio.token', 'tok'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('method adviser', () => {
  it('writes times the way people say them', () => {
    expect([span(null), span(0), span(4), span(60), span(231)]).toEqual(['unknown', 'none', '4 min', '1 h 00 min', '3 h 51 min']);
  });

  it('points out a decided method that stops the application much longer than one that fits', () => {
    expect(slowerChoice(ways({ 'velero-kopia': 3 }))).toMatchObject({ chosen: { method: 'velero-kopia' }, better: { method: 'rsync-copy' } });
    expect(slowerChoice(ways({ 'rsync-copy': 3 }))).toBeNull();
    expect(slowerChoice(ways({}))).toBeNull();
    // A few minutes more is not worth a warning.
    expect(slowerChoice(ways({ 'fcd-adoption': 3 }))).toBeNull();
  });

  it('shows each way with what is copied before and during the stop', async () => {
    const fetch = vi.fn(async (_url: string) => new Response(JSON.stringify(ways({ 'velero-kopia': 3 })), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    render(<MethodAdviser groupId="g1" />);
    expect(await screen.findByText('Ways to move the data of this group')).toBeTruthy();
    expect(String(fetch.mock.calls[0]?.[0])).toBe('/api/groups/g1/methods?copyMiBps=100');
    expect(screen.getByText(/about 3 h 51 min with the application stopped/)).toBeTruthy();
    expect(screen.getByText('about 4 min, plus the changes since the first copy')).toBeTruthy();
    expect(screen.getByText('1 h 17 min')).toBeTruthy();
    expect(screen.getByText('shortest stop')).toBeTruthy();
    expect(screen.getByText('least copying')).toBeTruthy();
    expect(screen.getByText('decided for 3')).toBeTruthy();
    expect(screen.getByText('fits 2 of 3 volumes')).toBeTruthy();
  });
});
