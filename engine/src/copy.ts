import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import type { Core } from './core.js';
import type { DB } from './db/index.js';
import { getBlob } from './blobs.js';
import { record } from './audit.js';
import { JobFailure, type JobHandler } from './jobs.js';
import { kubeEnv, listContexts } from './kube.js';

/*
 * Volume copies (data movement, method "direct copy"): the engine records each copy and runs
 * dist/data-runner.py, which checks both clusters and runs pv-migrate. A seed copy may run while the
 * application is live; the final copy needs the application stopped and the operator's confirmation.
 * The engine never scales, changes or deletes anything on the source.
 */

export type Phase = 'seed' | 'final' | 'verify';
export type CopyState = 'Verifying' | 'Ready' | 'Seeding' | 'Seeded' | 'SeedFailed' | 'Finalizing' | 'Copied' | 'FinalFailed' | 'Discarded';
const BUSY: CopyState[] = ['Seeding', 'Finalizing', 'Verifying'];
const BUSY_STATE: Record<Phase, CopyState> = { seed: 'Seeding', final: 'Finalizing', verify: 'Verifying' };
/** A comparison can follow any copy, including a finished one. */
const VERIFIABLE: CopyState[] = ['Seeded', 'SeedFailed', 'FinalFailed', 'Copied'];
const RESTING: CopyState[] = ['Ready', 'Seeded', 'SeedFailed', 'FinalFailed'];
export const RSYNC_STRATEGY = 'Rsync volume copy';

export class CopyError extends Error { constructor(public status: number, message: string, /** A command for the operator that settles it, shown in a box of its own. */ public command?: string) { super(message); } }

/** A node name as Kubernetes allows it. */
export const NODE_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

export interface CopyOptions { nonRoot: boolean; /** Relax both namespaces' Pod Security to baseline for each attempt, then put it back. */ relaxPodSecurity?: boolean; strategy: 'loadbalancer' | 'nodeport'; /** Target nodes the receiving copy Pod must not run on. */ avoidTargetNodes?: string[] }
const journalFile = (config: Config, copyId: string, attempt: number) => path.join(config.dataDir, 'copies', copyId, String(attempt), 'podsecurity.json');
interface Receipt { status?: string; reason?: string; warning?: string; sourceClaimUid?: string; targetClaimUid?: string | null; targetCreated?: boolean; [k: string]: unknown }

/** The data login for a namespace is found by name: "<cluster context>-data-<namespace>". */
export const dataContext = (clusterContext: string, namespace: string) => `${clusterContext}-data-${namespace}`;

export async function projectClusters(db: DB, projectId: string) {
  const p = await db.selectFrom('projects').select(['id', 'source_cluster_id', 'target_cluster_id']).where('id', '=', projectId).executeTakeFirst();
  if (!p) throw new CopyError(404, 'No project with that id.');
  if (!p.source_cluster_id || !p.target_cluster_id) throw new CopyError(409, 'Choose the project\'s source and target clusters first.');
  const rows = await db.selectFrom('clusters').select(['id', 'context_name', 'observed_uid']).where('id', 'in', [p.source_cluster_id, p.target_cluster_id]).where('retired_at', 'is', null).execute();
  const source = rows.find(r => r.id === p.source_cluster_id), target = rows.find(r => r.id === p.target_cluster_id);
  if (!source?.observed_uid || !target?.observed_uid) throw new CopyError(409, 'Check both clusters on the Clusters page first: their identity is not known yet.');
  return { source: { context: source.context_name, uid: source.observed_uid }, target: { context: target.context_name, uid: target.observed_uid } };
}

/** Records a copy for a claim whose recorded decision is a direct copy with a target StorageClass. */
export async function createCopy(db: DB, core: Core, projectId: string, claimId: string, options: CopyOptions): Promise<string> {
  await projectClusters(db, projectId);
  const snap = await db.selectFrom('snapshots').select('blob_hash').where('project_id', '=', projectId).where('side', '=', 'source').orderBy('stored_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
  if (!snap) throw new CopyError(409, 'Collect or import a source inventory first.');
  const mover = core.modules.datamover as { recommend: (raw: unknown, target: unknown, options: unknown) => { rows: { id: string; kind: string; namespace: string; name: string; volumeMode: string }[] } };
  const row = mover.recommend(await getBlob(db, snap.blob_hash), null, {}).rows.find(r => r.id === claimId);
  if (!row) throw new CopyError(404, 'That volume is not in the latest source inventory.');
  if (row.kind !== 'PersistentVolumeClaim') throw new CopyError(409, 'A copy moves one PersistentVolumeClaim. For a StatefulSet, copy each of its claims.');
  if (row.volumeMode === 'Block') throw new CopyError(409, 'A raw block volume cannot be moved with a file copy.');
  const stored = await db.selectFrom('storage_decisions').select('decision').where('project_id', '=', projectId).where('claim_id', '=', claimId).executeTakeFirst();
  const decision = stored ? JSON.parse(stored.decision) as Record<string, string> : {};
  if (decision.strategy !== RSYNC_STRATEGY) throw new CopyError(409, `Record the decision for this volume first: method "${RSYNC_STRATEGY}".`);
  if (!decision.targetClass) throw new CopyError(409, 'Record the target StorageClass in this volume\'s decision first.');
  const id = crypto.randomUUID(), now = new Date().toISOString();
  try {
    await db.insertInto('copies').values({ id, project_id: projectId, claim_id: claimId, namespace: row.namespace, claim: row.name, target_class: decision.targetClass, options: JSON.stringify(options), state: 'Ready', detail: null, source_claim_uid: null, target_claim_uid: null, seeded_at: null, created_at: now, updated_at: now }).execute();
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) throw new CopyError(409, 'This volume already has an open copy.');
    throw e;
  }
  await record(db, 'copy.created', `project/${projectId}`, { copy: id, claim: claimId, targetClass: decision.targetClass, ...options });
  return id;
}

export interface StepBody { confirmTarget?: string; writersStopped?: boolean }

/** Starts a seed or final copy: checks the state, the confirmation and the logins, then marks the copy busy. */
export async function requestCopy(db: DB, config: Config, copyId: string, phase: Phase, body: StepBody, options: { /** One of the repeated passes that keep a group in sync: only its failures are audited. */ sync?: boolean } = {}): Promise<{ attemptId: string; projectId: string }> {
  const copy = await db.selectFrom('copies').selectAll().where('id', '=', copyId).executeTakeFirst();
  if (!copy) throw new CopyError(404, 'No copy with that id.');
  if (phase === 'verify' ? !VERIFIABLE.includes(copy.state as CopyState) : !RESTING.includes(copy.state as CopyState)) throw new CopyError(409, phase === 'verify' ? `This copy is ${copy.state}; there is nothing to compare yet.` : `This copy is ${copy.state}; it cannot start a ${phase} copy now.`);
  if (phase === 'final') {
    if (body.confirmTarget !== `${copy.namespace}/${copy.claim}`) throw new CopyError(400, `Type the claim (${copy.namespace}/${copy.claim}) to confirm the final copy.`);
    if (body.writersStopped !== true) throw new CopyError(400, 'Confirm that the application is stopped on the source and will not be started there again.');
  }
  const clusters = await projectClusters(db, copy.project_id);
  const contexts = new Set((await listContexts(config)).map(c => c.name));
  for (const side of ['source', 'target'] as const) {
    const name = dataContext(clusters[side].context, copy.namespace);
    if (!contexts.has(name)) throw new CopyError(409, `The ${side} data login "${name}" is not in the engine's kubeconfig. Create it with: scripts/data-kubeconfig.sh ${clusters[side].context} ${copy.namespace} ${side}`);
  }
  // A namespace whose Pod Security an earlier attempt could not put back is settled first: otherwise this attempt
  // would take the relaxed level for the namespace's own and nothing would ever restore it.
  const sameNamespace = await db.selectFrom('copies').select('id').where('namespace', '=', copy.namespace).execute();
  for (const journal of pendingJournals(config, sameNamespace.map(c => c.id))) {
    if (!(await restoreJournal(config, journal))) throw new CopyError(409, `Pod Security on namespace ${copy.namespace} could not be put back after an earlier copy. Check the pod-security.kubernetes.io/enforce label on both clusters; the engine tries again on the next attempt.`);
  }
  const attemptId = crypto.randomUUID(), now = new Date().toISOString();
  try {
    await db.transaction().execute(async trx => {
    const claimed = await trx.updateTable('copies').set({ state: BUSY_STATE[phase], detail: null, attempts: copy.attempts + 1, updated_at: now })
      .where('id', '=', copyId).where('state', '=', copy.state).where('attempts', '=', copy.attempts).executeTakeFirst();
    if (claimed.numUpdatedRows !== 1n) throw new CopyError(409, 'This copy was just changed by another request. Reload and try again.');
    await trx.insertInto('copy_attempts').values({ id: attemptId, copy_id: copyId, n: copy.attempts + 1, phase, status: 'Running', previous_state: copy.state, receipt: null, started_at: now, finished_at: null }).execute();
  });
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) throw new CopyError(409, 'A newer copy of this claim exists. Compare that one.');
    throw e;
  }
  if (!options.sync) await record(db, `copy.${phase}.requested`, `project/${copy.project_id}`, { copy: copyId, claim: copy.claim_id, attempt: copy.attempts + 1 });
  return { attemptId, projectId: copy.project_id };
}

/** Puts a copy back at rest when its job could not be queued. */
export async function abandonAttempt(db: DB, copyId: string, attemptId: string): Promise<void> {
  const a = await db.selectFrom('copy_attempts').select(['phase', 'previous_state', 'status']).where('id', '=', attemptId).executeTakeFirst();
  if (a?.status === 'Running') await settle(db, copyId, attemptId, a.phase as Phase, a.previous_state as CopyState, { status: 'Refused', reason: 'The copy could not be queued. Try again.' });
}

/** Closes a copy record that is not running. Nothing is deleted on either cluster. */
export async function discardCopy(db: DB, copyId: string): Promise<void> {
  const copy = await db.selectFrom('copies').select(['id', 'project_id', 'claim_id', 'state']).where('id', '=', copyId).executeTakeFirst();
  if (!copy) throw new CopyError(404, 'No copy with that id.');
  const r = await db.updateTable('copies').set({ state: 'Discarded', updated_at: new Date().toISOString() }).where('id', '=', copyId).where('state', 'in', RESTING).executeTakeFirst();
  if (r.numUpdatedRows !== 1n) throw new CopyError(409, `This copy is ${copy.state}; it cannot be discarded.`);
  await record(db, 'copy.discarded', `project/${copy.project_id}`, { copy: copyId, claim: copy.claim_id });
}

/** Journals of relaxed Pod Security that were not settled, for these copies (or for all copies). */
export function pendingJournals(config: Config, copyIds?: string[]): string[] {
  const root = path.join(config.dataDir, 'copies'), found: string[] = [];
  let ids: string[] = [];
  try { ids = copyIds ?? fs.readdirSync(root); } catch { return found; }
  for (const id of ids) {
    let attempts: string[] = [];
    try { attempts = fs.readdirSync(path.join(root, id)); } catch { continue; }
    for (const n of attempts) { const f = path.join(root, id, n, 'podsecurity.json'); if (fs.existsSync(f)) found.push(f); }
  }
  return found;
}

/** Asks the runner to put back what a journal records. True when the journal is settled (and gone). */
export async function restoreJournal(config: Config, journal: string): Promise<boolean> {
  const out = `${journal}.restore.json`;
  fs.rmSync(out, { force: true });
  await runRunner(config, ['restore-pod-security', '--journal', journal, '--out', out], 180_000, () => false).catch(() => undefined);
  return !fs.existsSync(journal);
}

export function copyDir(config: Config, copyId: string, attempt: number): string {
  const dir = path.join(config.dataDir, 'copies', copyId, String(attempt));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Runs one of the Python runners in dist/ (the receipt it writes decides the outcome). */
export function runPython(config: Config, script: string, args: string[], timeoutMs: number, stopping: () => boolean): Promise<void> {
  return runRunner(config, args, timeoutMs, stopping, script);
}

function runRunner(config: Config, args: string[], timeoutMs: number, stopping: () => boolean, script = 'data-runner.py'): Promise<void> {
  return new Promise((resolve, reject) => {
    // When the engine is shutting down the runner is asked to stop: it stops pv-migrate, which removes its temporary objects.
    const watch = setInterval(() => { if (stopping()) { clearInterval(watch); child.kill('SIGTERM'); } }, 500);
    const child = execFile(config.python, ['-I', '-B', path.join(config.coreDir, script), ...args], { env: kubeEnv(config), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, error => {
      clearInterval(watch);
      const e = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      if (e?.code === 'ENOENT') return reject(new JobFailure('Python 3 is not installed where the engine runs.'));
      resolve();   // the receipt decides the outcome
    });
  });
}

async function settle(db: DB, copyId: string, attemptId: string, phase: Phase, previous: CopyState, receipt: Receipt | null) {
  const now = new Date().toISOString();
  const status = receipt?.status === 'Passed' || receipt?.status === 'Refused' ? receipt.status : 'Failed';
  // A comparison never changes where the copy stands: it only records what it found.
  const state: CopyState = phase === 'verify' ? previous : status === 'Passed' ? (phase === 'seed' ? 'Seeded' : 'Copied') : status === 'Refused' ? previous : phase === 'seed' ? 'SeedFailed' : 'FinalFailed';
  const reason = status === 'Passed' ? null : receipt?.reason ?? 'The copy stopped without a result. Check both namespaces for leftover pv-migrate objects before trying again.';
  // A namespace whose Pod Security could not be put back is always shown, even on a copy that passed.
  const detail = [reason, receipt?.warning].filter(Boolean).join(' ') || null;
  await db.transaction().execute(async trx => {
    await trx.updateTable('copy_attempts').set({ status, receipt: receipt ? JSON.stringify(receipt) : null, finished_at: now }).where('id', '=', attemptId).execute();
    await trx.updateTable('copies').set({
      state, detail, updated_at: now,
      ...(receipt?.sourceClaimUid ? { source_claim_uid: receipt.sourceClaimUid } : {}),
      // The target claim is remembered once the runner has written to it (or created it).
      ...(receipt?.targetClaimUid && (status === 'Passed' || receipt.targetCreated || status === 'Failed') ? { target_claim_uid: receipt.targetClaimUid } : {}),
      ...(status === 'Passed' && phase === 'seed' ? { seeded_at: now } : {}),
      // A new copy makes an earlier comparison out of date; a comparison records its own result.
      ...(phase === 'verify' ? (status === 'Refused' ? {} : { verification: JSON.stringify({ status, at: now, reason: receipt?.reason ?? null, warning: receipt?.warning ?? null, ...((receipt?.verification as object | undefined) ?? {}) }) }) : status === 'Refused' ? {} : { verification: null }),
    }).where('id', '=', copyId).execute();
  });
  return { state, status, detail };
}

type CopyRecord = { id: string; project_id: string; namespace: string; claim: string; target_class: string; options: string; source_claim_uid: string | null; target_claim_uid: string | null };
async function buildRequest(db: DB, config: Config, copy: CopyRecord, phase: Phase, attempt: number, timeoutSeconds: number, mirror = false) {
  const clusters = await projectClusters(db, copy.project_id);
  const opts = JSON.parse(copy.options) as CopyOptions;
  const side = (s: 'source' | 'target') => ({ context: dataContext(clusters[s].context, copy.namespace), namespace: copy.namespace, claim: copy.claim, clusterUid: clusters[s].uid });
  return {
    kind: 'VolumeCopyRequest', phase, copyId: copy.id, operationId: `c${copy.id.replace(/-/g, '').slice(0, 12)}-${attempt}`,
    source: side('source'), target: side('target'), createClass: copy.target_class, strategy: opts.strategy, nonRoot: opts.nonRoot, relaxPodSecurity: opts.relaxPodSecurity === true, ...(mirror ? { mirror: true } : {}), ...(opts.avoidTargetNodes?.length ? { avoidTargetNodes: opts.avoidTargetNodes } : {}),
    valuesFiles: config.pvMigrateValues ? [config.pvMigrateValues] : [], timeoutSeconds, ...(config.verifyImage ? { verifyImage: config.verifyImage } : {}),
    expect: { ...(copy.source_claim_uid ? { sourceClaimUid: copy.source_claim_uid } : {}), ...(copy.target_claim_uid ? { targetClaimUid: copy.target_claim_uid } : {}) },
  };
}

/** The runner's checks for a copy, without starting or changing anything. Used before a group's final copy. */
export async function preflightCopy(db: DB, config: Config, copyId: string, phase: Phase): Promise<{ ok: boolean; reason: string | null }> {
  const copy = await db.selectFrom('copies').selectAll().where('id', '=', copyId).executeTakeFirst();
  if (!copy) return { ok: false, reason: 'No copy with that id.' };
  try {
    const dir = path.join(config.dataDir, 'copies', copyId, 'preflight');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const requestFile = path.join(dir, 'request.json'), out = path.join(dir, 'receipt.json');
    fs.rmSync(out, { force: true });
    fs.writeFileSync(requestFile, JSON.stringify(await buildRequest(db, config, copy, phase, copy.attempts + 1, 60)), { mode: 0o600 });
    await runRunner(config, ['preflight', '--request', requestFile, '--out', out], 300_000, () => false);
    const receipt = JSON.parse(fs.readFileSync(out, 'utf8')) as Receipt;
    return receipt.status === 'Passed' ? { ok: true, reason: null } : { ok: false, reason: receipt.reason ?? 'The checks did not pass.' };
  } catch (e) {
    return { ok: false, reason: e instanceof CopyError || e instanceof JobFailure ? e.message : 'The checks could not be run.' };
  }
}

// Copies that run as root take turns within a namespace: one that relaxes Pod Security puts the level back when it
// ends, which would reject the Pods of another root copy still starting there. Copies without root do not wait.
const namespaceTurns = new Map<string, Promise<void>>();
async function inTurn<T>(key: string | null, work: () => Promise<T>): Promise<T> {
  if (!key) return work();
  const before = namespaceTurns.get(key) ?? Promise.resolve();
  let done!: () => void;
  const mine = before.then(() => new Promise<void>(resolve => { done = resolve; }));
  namespaceTurns.set(key, mine);
  await before;
  try { return await work(); }
  finally { done(); if (namespaceTurns.get(key) === mine) namespaceTurns.delete(key); }
}

const KEEP_PASSES = 30;
/** Passes repeat for days: older ones of this copy are forgotten with their logs. One whose Pod Security journal is unsettled is kept. */
async function pruneSyncHistory(db: DB, config: Config, copyId: string, n: number): Promise<void> {
  const old = await db.selectFrom('copy_attempts').select(['id', 'n']).where('copy_id', '=', copyId).where('phase', '=', 'seed').where('status', '!=', 'Running').where('n', '<=', n - KEEP_PASSES).execute();
  // The last pass that worked says how old the target is, so it stays however long ago it was.
  const good = await db.selectFrom('copy_attempts').select('id').where('copy_id', '=', copyId).where('phase', '=', 'seed').where('status', '=', 'Passed').orderBy('n', 'desc').limit(1).executeTakeFirst();
  const gone = old.filter(a => a.id !== good?.id && !fs.existsSync(journalFile(config, copyId, a.n)));
  if (!gone.length) return;
  for (const a of gone) fs.rmSync(path.join(config.dataDir, 'copies', copyId, String(a.n)), { recursive: true, force: true });
  await db.deleteFrom('copy_attempts').where('id', 'in', gone.map(a => a.id)).execute();
  await db.deleteFrom('jobs').where('type', '=', 'copy').where('state', 'in', ['Succeeded', 'Failed']).where('payload', 'like', `{"copyId":"${copyId}"%"sync":true}`).where('updated_at', '<', new Date(Date.now() - 24 * 3600_000).toISOString()).execute();
}

export function copyHandler(db: DB, config: Config, options: { timeoutSeconds?: number } = {}): JobHandler {
  return {
    retryable: false,
    quiet: payload => (payload as { sync?: boolean }).sync === true,
    async run({ payload, progress, stopping }) {
      const { copyId, attemptId, sync } = payload as { copyId: string; attemptId: string; sync?: boolean };
      const copy = await db.selectFrom('copies').selectAll().where('id', '=', copyId).executeTakeFirst();
      const attempt = await db.selectFrom('copy_attempts').selectAll().where('id', '=', attemptId).executeTakeFirst();
      if (!copy || !attempt || attempt.status !== 'Running' || !BUSY.includes(copy.state as CopyState)) throw new JobFailure('This copy attempt is no longer waiting to run.');
      const phase = attempt.phase as Phase, previous = attempt.previous_state as CopyState;
      try {
        const opts = JSON.parse(copy.options) as CopyOptions;
        const dir = copyDir(config, copyId, attempt.n);
        const timeoutSeconds = options.timeoutSeconds ?? 24 * 3600;
        const request = await buildRequest(db, config, copy, phase, attempt.n, timeoutSeconds, sync === true && phase === 'seed');
        const requestFile = path.join(dir, 'request.json'), out = path.join(dir, 'receipt.json'), log = path.join(dir, 'copy.log');
        fs.writeFileSync(requestFile, JSON.stringify(request), { mode: 0o600 });
        await progress(phase === 'seed' ? 'Copying while the application runs' : phase === 'verify' ? 'Comparing source and target' : 'Final copy');
        // The runner stops pv-migrate itself at the time limit; the engine waits a little longer.
        const receipt = await inTurn(opts.nonRoot ? null : copy.namespace, async () => {
          let receipt: Receipt | null = null;
          await runRunner(config, [phase === 'verify' ? 'verify' : 'copy', '--request', requestFile, '--out', out, '--log', log, '--journal', journalFile(config, copyId, attempt.n), '--pv-migrate', config.pvMigrate], (timeoutSeconds + 600) * 1000, stopping);
          try { receipt = JSON.parse(fs.readFileSync(out, 'utf8')) as Receipt; } catch { /* no receipt: settled as a failure */ }
          // The runner removes its journal once Pod Security is back. One still there (the runner died, or the cluster did
          // not answer) is tried again now; if that fails too, the copy says so and the next attempt is held until it is settled.
          const journal = journalFile(config, copyId, attempt.n);
          if (fs.existsSync(journal) && !(await restoreJournal(config, journal))) {
            const warning = `Pod Security on namespace ${copy.namespace} could not be put back. Check the pod-security.kubernetes.io/enforce label on both clusters.`;
            receipt = receipt ? { ...(receipt as Receipt), warning } : { status: 'Failed', reason: 'The copy stopped without a result.', warning };
          }
          return receipt as Receipt | null;
        });
        const result = await settle(db, copyId, attemptId, phase, previous, receipt);
        if (sync) await pruneSyncHistory(db, config, copyId, attempt.n);
        if (!sync || result.status !== 'Passed' || result.detail) await record(db, `copy.${phase}.${result.status.toLowerCase()}`, `project/${copy.project_id}`, { copy: copyId, claim: copy.claim_id, attempt: attempt.n, ...(result.detail ? { reason: result.detail } : {}) });
        if (result.status !== 'Passed') throw new JobFailure(result.detail ?? 'The copy failed.');
        return { state: result.state };
      } catch (e) {
        if (e instanceof JobFailure) {
          // Failures before the runner produced a receipt still have to leave the copy at rest.
          const still = await db.selectFrom('copy_attempts').select('status').where('id', '=', attemptId).executeTakeFirst();
          if (still?.status === 'Running') await settle(db, copyId, attemptId, phase, previous, { status: 'Refused', reason: e.message });
          throw e;
        }
        // Only while the attempt is still open: a result already stored (for example a passed copy) is never overwritten.
        const open = await db.selectFrom('copy_attempts').select('status').where('id', '=', attemptId).executeTakeFirst();
        if (open?.status === 'Running') await settle(db, copyId, attemptId, phase, previous, e instanceof CopyError ? { status: 'Refused', reason: e.message } : null);
        throw e instanceof CopyError ? new JobFailure(e.message) : e;
      }
    },
  };
}

/** After a restart: copies that were running are marked failed, since their pv-migrate process is gone. */
export async function recoverCopies(db: DB, config?: Config): Promise<number> {
  const now = new Date().toISOString();
  const message = 'The engine stopped while this copy was running. Check both namespaces for leftover pv-migrate objects (helm list), remove them, then run the copy again.';
  await db.updateTable('jobs').set({ state: 'Failed', error: message, lease_owner: null, lease_until: null, updated_at: now }).where('type', '=', 'copy').where('state', '=', 'Running').execute();
  // Every unsettled journal, whichever attempt it belongs to: put Pod Security back before anything else runs.
  if (config) {
    for (const journal of pendingJournals(config)) {
      const ok = await restoreJournal(config, journal);
      await record(db, ok ? 'copy.podsecurity.restored' : 'copy.podsecurity.restore-failed', 'engine', { journal: path.relative(config.dataDir, journal) });
      if (!ok) process.stdout.write(`Pod Security could not be put back for ${path.relative(config.dataDir, journal)}; it is tried again before the next copy in that namespace.\n`);
    }
  }
  const running = await db.selectFrom('copy_attempts').select(['id', 'copy_id', 'phase', 'n']).where('status', '=', 'Running').execute();
  let n = 0;
  for (const a of running) {
    const queued = await db.selectFrom('jobs').select('id').where('type', '=', 'copy').where('state', '=', 'Queued').where('payload', 'like', `%"attemptId":"${a.id}"%`).executeTakeFirst();
    if (queued) continue;
    await db.transaction().execute(async trx => {
      await trx.updateTable('copy_attempts').set({ status: 'Failed', finished_at: now }).where('id', '=', a.id).execute();
      const back = a.phase === 'verify' ? await trx.selectFrom('copy_attempts').select('previous_state').where('id', '=', a.id).executeTakeFirst() : undefined;
      await trx.updateTable('copies').set({ state: back ? back.previous_state : a.phase === 'seed' ? 'SeedFailed' : 'FinalFailed', detail: back ? 'The engine stopped during the comparison. Compare again.' : message, updated_at: now }).where('id', '=', a.copy_id).where('state', 'in', BUSY).execute();
    });
    n++;
  }
  return n;
}

const ACTIONS: Record<CopyState, string[]> = {
  Ready: ['seed', 'final', 'discard'], Seeded: ['seed', 'final', 'verify', 'discard'], SeedFailed: ['seed', 'final', 'verify', 'discard'], FinalFailed: ['seed', 'final', 'verify', 'discard'],
  Seeding: [], Finalizing: [], Verifying: [], Copied: ['verify'], Discarded: [],
};

/**
 * The end of a copy's log as it is shown: its last lines without the progress reports the copy tool
 * writes at debug level, which would otherwise be all of it. Only the end of the file is read.
 */
export function logEnd(file: string, lines = 40): string[] {
  const size = fs.statSync(file).size, fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(size, 512 * 1024));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8').split(/[\r\n]+/).filter(l => l.trim() && !/^\s*(?:\d\d:\d\d:\d\d\s+)?DBG\b/.test(l)).slice(-lines).map(l => l.slice(0, 400));
  } finally { fs.closeSync(fd); }
}

type CopyRow = { id: string; project_id: string; claim_id: string; namespace: string; claim: string; target_class: string; options: string; state: string; detail: string | null; verification?: string | null; attempts: number; seeded_at: string | null; created_at: string; updated_at: string };
export function copySummary(c: CopyRow) {
  return { id: c.id, projectId: c.project_id, claimId: c.claim_id, namespace: c.namespace, claim: c.claim, targetClass: c.target_class, options: JSON.parse(c.options) as CopyOptions,
    state: c.state, detail: c.detail, verification: c.verification ? JSON.parse(c.verification) as Record<string, unknown> : null, attempts: c.attempts, seededAt: c.seeded_at, createdAt: c.created_at, updatedAt: c.updated_at, actions: ACTIONS[c.state as CopyState] ?? [] };
}

/** One copy with its attempts, the current log tail, and whether both data logins are present. */
export async function copyView(db: DB, config: Config, copyId: string) {
  const c = await db.selectFrom('copies').selectAll().where('id', '=', copyId).executeTakeFirst();
  if (!c) return undefined;
  const attempts = await db.selectFrom('copy_attempts').selectAll().where('copy_id', '=', copyId).orderBy('n', 'desc').limit(20).execute();
  let logins: { side: string; context: string; present: boolean; command: string }[] = [];
  try {
    const clusters = await projectClusters(db, c.project_id);
    const contexts = new Set((await listContexts(config)).map(x => x.name));
    logins = (['source', 'target'] as const).map(side => { const context = dataContext(clusters[side].context, c.namespace); return { side, context, present: contexts.has(context), command: `scripts/data-kubeconfig.sh ${clusters[side].context} ${c.namespace} ${side}` }; });
  } catch { /* clusters not chosen or kubeconfig unreadable: shown as no logins */ }
  let log: string[] = [];
  const latest = attempts[0];
  if (latest) {
    try { log = logEnd(path.join(config.dataDir, 'copies', copyId, String(latest.n), 'copy.log')); } catch { /* no log yet */ }
  }
  return {
    ...copySummary(c), logins, log,
    history: attempts.map(a => {
      const r = a.receipt ? JSON.parse(a.receipt) as Receipt : null;
      return { n: a.n, phase: a.phase, status: a.status, startedAt: a.started_at, finishedAt: a.finished_at, reason: r?.reason ?? null, seconds: r?.seconds ?? null, live: r?.live ?? null, targetCreated: r?.targetCreated ?? null, verification: r?.verification ?? null, podSecurity: r?.podSecurity ?? [], deletedExtraneous: r?.deletedExtraneous ?? null, checks: r?.checks ?? [] };
    }),
  };
}
