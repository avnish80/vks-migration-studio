import fs from 'node:fs';
import type { Config } from './config.js';
import { kubectl } from './kube.js';

/**
 * What a running pilot deploy is doing on the target, for the operator who is waiting on it. Read
 * only: the partial receipt the runner keeps, then the Deployment, its Pod and that Pod's latest
 * event, through the same pilot login. Container logs are never read.
 */
const RUN_LABEL = 'vks-migration-studio.io/pilot-run';
/** What pilots deployed by earlier versions carry; their receipt names no label. */
const OLD_RUN_LABEL = 'migration-studio.openai/pilot-run';
const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/, RUN = /^[a-z0-9-]{1,80}$/;

export interface Observed {
  created: { kind: string; name: string }[];
  deployment?: { ready: number; wanted: number } | null;
  pod?: { name: string; phase: string; waiting: string | null; restarts: number } | null;
  event?: { reason: string; message: string } | null;
}

const span = (seconds: number) => seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
const clean = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max);

export function progressLines(o: Observed, elapsedSeconds: number, rolloutSeconds: number): string[] {
  const lines = [`Deploying the pilot and waiting for it to become ready · ${span(elapsedSeconds)} so far, the rollout may take up to ${span(rolloutSeconds)}`];
  lines.push(o.created.length ? `Created: ${o.created.map(c => `${c.kind}/${c.name}`).join(', ')}` : 'Nothing created yet');
  if (o.deployment) lines.push(`Rollout: ${o.deployment.ready} of ${o.deployment.wanted} replica${o.deployment.wanted === 1 ? '' : 's'} ready`);
  if (o.deployment && o.pod === null) lines.push('Pod: none yet');
  if (o.pod) lines.push(`Pod ${o.pod.name}: ${o.pod.phase}${o.pod.waiting ? `, waiting (${o.pod.waiting})` : ''}${o.pod.restarts ? `, ${o.pod.restarts} restart${o.pod.restarts === 1 ? '' : 's'}` : ''}`);
  if (o.event) lines.push(`Latest event: ${clean(o.event.reason, 60)}: ${clean(o.event.message, 200)}`);
  return lines;
}

type Obj = Record<string, any>;
const json = async (config: Config, args: string[]): Promise<Obj | null> => { try { return JSON.parse(await kubectl(config, args, 15_000)) as Obj; } catch { return null; } };

/** One look at the target. Anything that cannot be read is left out; it never fails the step. */
export async function observe(config: Config, context: string, receiptFile: string): Promise<Observed | null> {
  let receipt: Obj;
  try { receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')) as Obj; } catch { return null; }
  const runId = String(receipt.runId ?? ''), items = Array.isArray(receipt.created) ? receipt.created as Obj[] : [];
  const created = items.filter(c => typeof c?.kind === 'string' && NAME.test(String(c?.name)) && NAME.test(String(c?.namespace))).map(c => ({ kind: String(c.kind), name: String(c.name), namespace: String(c.namespace) }));
  const seen: Observed = { created: created.map(({ kind, name }) => ({ kind, name })) };
  const d = created.find(c => c.kind === 'Deployment');
  if (!d || !RUN.test(runId)) return seen;
  const base = ['--context', context, '--namespace', d.namespace];
  const deployment = await json(config, [...base, 'get', 'deployment', d.name, '-o', 'json']);
  if (deployment) seen.deployment = { ready: Number(deployment.status?.readyReplicas ?? 0), wanted: Number(deployment.spec?.replicas ?? 1) };
  const pods = await json(config, [...base, 'get', 'pods', '-l', `${receipt.labelKey === RUN_LABEL ? RUN_LABEL : OLD_RUN_LABEL}=${runId}`, '-o', 'json']);
  if (!pods) return seen;
  const list = (Array.isArray(pods.items) ? pods.items as Obj[] : []).sort((a, b) => String(b.metadata?.creationTimestamp ?? '').localeCompare(String(a.metadata?.creationTimestamp ?? '')));
  const pod = list[0];
  if (!pod || !NAME.test(String(pod.metadata?.name))) { seen.pod = null; return seen; }
  const statuses = [...(Array.isArray(pod.status?.initContainerStatuses) ? pod.status.initContainerStatuses as Obj[] : []), ...(Array.isArray(pod.status?.containerStatuses) ? pod.status.containerStatuses as Obj[] : [])];
  const waiting = statuses.map(s => s?.state?.waiting?.reason).find(r => typeof r === 'string' && r) as string | undefined;
  seen.pod = { name: String(pod.metadata.name), phase: String(pod.status?.phase ?? 'Unknown'), waiting: waiting ? clean(waiting, 60) : null, restarts: statuses.reduce((n, s) => n + Number(s?.restartCount ?? 0), 0) };
  const events = await json(config, [...base, 'get', 'events', '--field-selector', `involvedObject.kind=Pod,involvedObject.name=${seen.pod.name}`, '-o', 'json']);
  const when = (e: Obj) => String(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? '');
  const sorted = (Array.isArray(events?.items) ? events?.items as Obj[] : []).sort((a, b) => when(a).localeCompare(when(b))), last = sorted[sorted.length - 1];
  if (last) seen.event = { reason: String(last.reason ?? ''), message: String(last.message ?? '') };
  return seen;
}

/** Follows a deploy until stopped, reporting what it sees every few seconds. Returns the function that stops it. */
export function followDeploy(config: Config, context: string, receiptFile: string, rolloutSeconds: number, report: (text: string) => Promise<void>, everyMs = 4000): () => Promise<void> {
  const started = Date.now();
  let busy = false, stopped = false, pending: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    if (busy || stopped) return;   // never stack looks if the cluster is slow
    busy = true;
    pending = observe(config, context, receiptFile).then(async seen => {
      if (!seen || stopped) return;
      await report(progressLines(seen, Math.round((Date.now() - started) / 1000), rolloutSeconds).join('\n'));
    }).catch(() => undefined).finally(() => { busy = false; });
  }, everyMs);
  return async () => { stopped = true; clearInterval(timer); await pending; };
}
