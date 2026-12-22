import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { followDeploy, observe, progressLines } from '../src/pilotProgress.js';
import type { Config } from '../src/config.js';

describe('pilot deploy progress', () => {
  it('says what exists, how far the rollout is, and why a pod is waiting', () => {
    expect(progressLines({ created: [] }, 3, 180)).toEqual(['Deploying the pilot and waiting for it to become ready · 3s so far, the rollout may take up to 3m 00s', 'Nothing created yet']);
    const lines = progressLines({ created: [{ kind: 'Service', name: 'web' }, { kind: 'Deployment', name: 'web' }], deployment: { ready: 0, wanted: 1 },
      pod: { name: 'web-abc', phase: 'Pending', waiting: 'ImagePullBackOff', restarts: 0 }, event: { reason: 'Failed', message: `Failed to pull image\n "x": ${'y'.repeat(400)}` } }, 72, 180);
    expect(lines[0]).toContain('1m 12s so far');
    expect(lines.slice(1, 4)).toEqual(['Created: Service/web, Deployment/web', 'Rollout: 0 of 1 replica ready', 'Pod web-abc: Pending, waiting (ImagePullBackOff)']);
    expect(lines[4]?.startsWith('Latest event: Failed: Failed to pull image "x": yyy')).toBe(true);
    expect(lines[4]?.length).toBeLessThan(230);   // an event is trimmed to one short line
    expect(progressLines({ created: [{ kind: 'Deployment', name: 'web' }], deployment: { ready: 0, wanted: 2 }, pod: null }, 5, 60).slice(2)).toEqual(['Rollout: 0 of 2 replicas ready', 'Pod: none yet']);
  });

  it('reads only what the receipt names, and never fails the step when nothing can be read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-'));
    const config = { kubectl: path.join(dir, 'no-kubectl'), kubeconfig: path.join(dir, 'none') } as unknown as Config;
    const file = path.join(dir, 'deploy.json');
    expect(await observe(config, 'ctx', file)).toBeNull();   // the runner has not written yet
    fs.writeFileSync(file, JSON.stringify({ runId: 'r1', created: [{ kind: 'Service', name: 'web', namespace: 'shop' }, { kind: 'Deployment', name: 'web; rm', namespace: 'shop' }] }));
    // A name that is not a Kubernetes name is not passed to kubectl.
    expect(await observe(config, 'ctx', file)).toEqual({ created: [{ kind: 'Service', name: 'web' }] });
    fs.writeFileSync(file, JSON.stringify({ runId: 'r1', created: [{ kind: 'Deployment', name: 'web', namespace: 'shop' }] }));
    // kubectl cannot be run here: what is known from the receipt is still reported.
    expect(await observe(config, 'ctx', file)).toEqual({ created: [{ kind: 'Deployment', name: 'web' }] });
    const seen: string[] = [];
    const stop = followDeploy(config, 'ctx', file, 60, async t => { seen.push(t); }, 20);
    await new Promise(r => setTimeout(r, 200));
    await stop();
    const count = seen.length;
    expect(count).toBeGreaterThan(0);
    expect(seen[0]?.split('\n')[1]).toBe('Created: Deployment/web');
    await new Promise(r => setTimeout(r, 80));
    expect(seen.length).toBe(count);   // nothing more once stopped
  });
});
