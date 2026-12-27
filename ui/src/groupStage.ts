import type { AppGroup } from './api';
import { behind } from './views/SyncPanel';

export type StageKey = 'plan' | 'pilot' | 'data' | 'cutover' | 'done';
export interface Stage { key: StageKey; label: string; state: 'done' | 'now' | 'later'; note: string }
const PILOT_BUSY = ['Validating', 'Deploying', 'Observing', 'Inspecting', 'Cleaning'];
const PILOT_PASSED = ['PilotPassed', 'Inspected', 'Cleaning', 'CleanupPending', 'Cleaned'];
const PILOT_TROUBLE = ['ValidationFailed', 'NeedsRecovery', 'NeedsReview', 'Plan blocked'];

/**
 * Where a group stands on the way to the target: assessed, piloted, data moved, cut over. Read from
 * what the engine reports for the group; nothing here is stored. The pilot is a recommendation, not
 * a gate: a group can be cut over without one.
 */
export function stagesOf(g: AppGroup): Stage[] {
  const pilots = g.pilots ?? {}, piloted = Object.keys(pilots);
  const present = g.members.filter(m => m.present).length;
  const pilotDone = (piloted.length > 0 && piloted.every(k => PILOT_PASSED.includes(k))) || (present > 0 && (g.pilotsPassed ?? 0) >= present);
  const pilotBusy = piloted.some(k => PILOT_BUSY.includes(k) && !PILOT_PASSED.includes(k));
  const moved = g.volumes.copies['Copied'] ?? 0;
  const dataDone = g.volumes.count === 0 || moved >= g.volumes.count;
  const cut = g.cutover?.state ?? null, finished = cut === 'Completed';
  // Once copying has begun, a pilot that was not run was skipped: the group is at its data.
  const started = !!g.sync || Object.keys(g.volumes.copies).some(k => k !== 'No copy');
  const now: StageKey = finished ? 'done' : cut === 'Open' ? 'cutover' : !pilotDone && !dataDone && !started ? 'pilot' : !dataDone ? 'data' : 'cutover';
  const state = (key: StageKey, done: boolean): Stage['state'] => finished || done ? 'done' : key === now ? 'now' : 'later';
  const step = g.cutover?.steps.filter(s => s.status === 'done' || s.status === 'not-needed').length ?? 0;
  return [
    { key: 'plan', label: 'Plan', state: 'done', note: g.summary.blocked ? `${g.summary.blocked} blocked` : g.summary.review ? `${g.summary.review} to review` : 'Assessed' },
    { key: 'pilot', label: 'Pilot', state: finished && !pilotDone ? 'later' : state('pilot', pilotDone), note: pilotDone ? 'Passed' : finished || (started && !pilotBusy && piloted.every(k => k === 'No plan' || k === 'Planned')) ? 'Skipped' : pilotBusy ? 'Running' : piloted.some(k => PILOT_TROUBLE.includes(k)) ? 'Needs attention' : piloted.some(k => PILOT_PASSED.includes(k)) || (g.pilotsPassed ?? 0) > 0 ? 'Partly passed' : 'Not run' },
    { key: 'data', label: 'Data', state: state('data', dataDone), note: g.volumes.count === 0 ? 'No volumes' : g.sync && !dataDone && moved === 0 ? (g.sync.state === 'Paused' ? 'Sync paused' : g.sync.volumes.some(v => v.stuck) ? 'Sync needs you' : g.sync.asOf ? 'Kept in sync' : 'First pass running') : `${moved} of ${g.volumes.count} moved` },
    { key: 'cutover', label: 'Cutover', state: state('cutover', finished), note: finished ? 'Completed' : cut === 'Open' ? `Step ${Math.min(step + 1, g.cutover?.steps.length ?? 1)} of ${g.cutover?.steps.length ?? 0}` : cut === 'RolledBack' ? 'Rolled back' : 'Not begun' },
    { key: 'done', label: 'Done', state: finished ? 'done' : 'later', note: '' },
  ];
}

/** The stage a group's page opens on. */
export function currentStage(g: AppGroup): 'pilot' | 'data' | 'cutover' {
  const now = stagesOf(g).find(s => s.state === 'now')?.key;
  return now === 'pilot' || now === 'data' ? now : 'cutover';
}

/** Copy states in plain words. */
export const COPY_WORDS: Record<string, string> = { Ready: 'ready to copy', Seeding: 'copying now', Seeded: 'copied, kept up to date', SeedFailed: 'copy failed', Finalizing: 'final copy running', Copied: 'moved', FinalFailed: 'final copy failed', Verifying: 'comparing', Discarded: 'discarded' };
export const METHOD_WORDS: Record<string, string> = { 'rsync-copy': 'Keep in sync, then switch', 'velero-kopia': 'Velero with S3', 'fcd-adoption': 'Zero-copy adoption', 'vmotion-adoption': 'vMotion, then adoption', 'app-replication': 'Application replication' };

/** Whether the operator chose to go on without a pilot for this group. Kept in the browser only. */
export function pilotSkipped(groupId: string): boolean {
  try { return localStorage.getItem(`vks-migration-studio.skip-pilot.${groupId}`) === '1'; } catch { return false; }
}
export function skipPilot(groupId: string, skip: boolean): void {
  try { if (skip) localStorage.setItem(`vks-migration-studio.skip-pilot.${groupId}`, '1'); else localStorage.removeItem(`vks-migration-studio.skip-pilot.${groupId}`); } catch { /* the choice then lasts for this page only */ }
}

/**
 * The one thing that happens next for a group: who does it, what it is, and where on the group's
 * page. `act` is a step that needs no further choice, so it can be taken from wherever this is shown;
 * otherwise `go` names the button that leads to the place where it is done.
 */
export interface NextStep { who: 'you' | 'studio' | 'done'; title: string; detail: string; stage: 'pilot' | 'data' | 'cutover'; act?: { label: string; path: string }; go?: string; skippable?: boolean }
const RUNNING: Record<string, string> = { sync: 'A sync pass', prepare: 'Preparing the copies', seed: 'A copy', final: 'The final copy', velero: 'The move with Velero', 'cutover-capture': 'Capturing the objects', 'cutover-frozen': 'The check that the source is stopped',
  'cutover-bringup': 'Bringing up the target', 'cutover-check': 'The check of the target', 'rehearsal-up': 'Starting the rehearsal', 'rehearsal-check': 'Looking at the rehearsal', 'rehearsal-ended': 'The check that the rehearsal is gone', 'pilot-plan': 'Planning the pilot', 'pilot-validate': 'The pilot\'s checks', 'pilot-deploy': 'Starting the pilot', 'pilot-inspect': 'Looking at the pilot', 'pilot-cleanup': 'Cleaning up the pilot' };

export function nextStep(g: AppGroup, skipped = false): NextStep {
  const c = g.cutover ?? null, items = g.volumes.items ?? [], last = g.lastAction;
  const open = c?.state === 'Open';
  if (last?.state === 'Running') {
    const stage = last.kind.startsWith('cutover-') || last.kind.startsWith('rehearsal-') || (open && (last.kind === 'final' || last.kind === 'velero')) ? 'cutover' : last.kind.startsWith('pilot-') ? 'pilot' : 'data';
    return { who: 'studio', title: `${RUNNING[last.kind] ?? 'An action'} is running`, detail: last.note || 'Nothing is needed from you now. This page follows it.', stage };
  }
  if (c?.state === 'Completed') return { who: 'done', title: 'This group has moved to the target', detail: `The cutover was completed${c.closedAt ? ` on ${new Date(c.closedAt).toLocaleDateString()}` : ''}. What is left is cleaning up the source, when you are sure.`, stage: 'cutover' };
  const reh = g.rehearsal ?? null;
  if (reh && reh.state !== 'Ended' && !open) {
    const where = reh.namespaces.join(', ');
    if (reh.state === 'Starting') return { who: 'studio', title: 'The rehearsal is starting', detail: 'The group is brought up a second time on the target, in side namespaces and cut off from the network. The application keeps running on the source.', stage: 'cutover' };
    if (reh.state === 'Ready') return { who: 'you', title: 'The rehearsal passed: look at it, then end it', detail: `It runs in ${where}${reh.ready?.seconds != null ? ` and came up in ${reh.ready.seconds < 90 ? `${reh.ready.seconds} s` : `${Math.round(reh.ready.seconds / 60)} min`}` : ''}. The cutover can begin once you have removed it.`, stage: 'cutover', go: 'Show the rehearsal' };
    return { who: 'you', title: reh.state === 'NotReady' ? 'The rehearsal is up but not ready' : 'The rehearsal could not be brought up', detail: `${reh.waiting ?? reh.reason ?? ''} Look at it in ${where}, then end it.`.trim(), stage: 'cutover', go: 'Show the rehearsal' };
  }
  const stages = stagesOf(g), pilot = stages[1], moved = g.volumes.copies['Copied'] ?? 0;
  if (c && open) {
    const n = (key: string) => c.steps.findIndex(s => s.key === key) + 1, status = (key: string) => c.steps.find(s => s.key === key)?.status;
    if (items.some(v => v.copy === 'Finalizing')) return { who: 'studio', title: 'The final copy is running', detail: 'Leave the application stopped on the source, and do not start it on the target yet.', stage: 'cutover' };
    const next = c.steps.find(s => s.status === 'ready');
    if (!next) {
      if (status('data') === 'blocked' && status('frozen') === 'done') return { who: 'you', title: 'Move the data to the target', detail: `The application is stopped on the source. Start the move in step ${n('data')} and keep the application stopped until it has finished.`, stage: 'cutover', go: 'Show the step' };
      return { who: 'you', title: 'Look at the cutover', detail: c.problem ?? 'No step is ready. The steps say what each one waits for.', stage: 'cutover', go: 'Show the steps' };
    }
    const own = c.source !== 'velero';
    switch (next.key) {
      case 'capture': return { who: 'you', title: 'Capture the application\'s objects', detail: 'A Velero backup of the objects in the group\'s namespaces, without the volumes, while the application still runs. Nothing changes on the source apart from that backup.', stage: 'cutover', act: { label: 'Capture the objects', path: '/cutover/capture' } };
      case 'frozen': return { who: 'you', title: 'Stop the application on the source', detail: `The downtime starts here. Run the commands in step ${n('frozen')} yourself; the Studio stops nothing. Then let it check that nothing runs any more.`, stage: 'cutover', act: { label: 'Check that it is stopped', path: '/cutover/frozen' } };
      case 'bringup': return own
        ? { who: 'you', title: 'Deploy the application on the target', detail: `The data is there. Deploy with your own tools, then say so in step ${n('bringup')}.`, stage: 'cutover', go: 'Show the step' }
        : { who: 'you', title: 'Bring the application up on the target', detail: 'Velero restores the captured objects on the target. Nothing changes on the source.', stage: 'cutover', act: { label: 'Bring up on the target', path: '/cutover/bringup' } };
      case 'check': return { who: 'you', title: 'Check that the target is ready', detail: 'The Studio looks at the workloads and claims on the target. It changes nothing.', stage: 'cutover', act: { label: 'Check the target', path: '/cutover/check' } };
      case 'complete': return { who: 'you', title: 'Switch traffic to the target', detail: `Point DNS or the load balancer at the target yourself, then complete the cutover in step ${n('complete')}.`, stage: 'cutover', go: 'Show the step' };
      default: return { who: 'you', title: next.title, detail: next.detail ?? '', stage: 'cutover', go: 'Show the step' };
    }
  }
  const dataDone = g.volumes.count === 0 || moved >= g.volumes.count;
  const started = !!g.sync || moved > 0 || items.some(v => v.copy);
  const back = c?.state === 'RolledBack' ? 'The last cutover was rolled back. ' : '';
  // The same rule as the stage strip: a group with nothing to copy is not held at the pilot, though one that runs or failed is shown.
  if (pilot?.state !== 'done' && !skipped && !started && (!dataDone || pilot?.note === 'Running' || pilot?.note === 'Needs attention')) {
    if (pilot?.note === 'Running') return { who: 'studio', title: 'The pilot is running', detail: 'One copy of each workload is tried on the target, without its data and without traffic.', stage: 'pilot' };
    if (pilot?.note === 'Needs attention') return { who: 'you', title: 'The pilot needs you', detail: 'At least one workload did not get through. Its reason is on the pilot.', stage: 'pilot', go: 'Open the pilot', skippable: true };
    return { who: 'you', title: 'Run a pilot first (recommended)', detail: 'A pilot starts one copy of each workload on the target, without its data and without traffic, to find problems before the real move. It can be skipped.', stage: 'pilot', go: 'Open the pilot', skippable: true };
  }
  if (!dataDone) {
    const methods = [...new Set(items.map(v => v.method))];
    const size = `${g.volumes.count} volume${g.volumes.count === 1 ? '' : 's'}, ${g.volumes.gib} GiB`;
    if (g.volumes.decided < g.volumes.count) return { who: 'you', title: 'Choose how to move the data', detail: `${size}. Compare the methods and choose one for the whole group. Choosing copies nothing.`, stage: 'data', go: 'Choose the method' };
    if (g.sync) {
      if (g.sync.state === 'Paused' || g.sync.volumes.some(v => v.stuck)) return { who: 'you', title: 'The sync needs you', detail: g.sync.note ?? 'It is paused, or a volume failed several times in a row.', stage: 'data', go: 'Look at the sync' };
      if (!g.sync.asOf) return { who: 'studio', title: 'The first copy is running', detail: 'It copies everything and takes the longest. The application keeps running on the source.', stage: 'data' };
      return { who: 'you', title: 'Begin the cutover when you are ready', detail: `The target is ${behind(g.sync.asOf)} and is kept up to date. The cutover stops the application only for the last changes.${reh?.ready ? '' : ' You can rehearse it first, without downtime.'}`, stage: 'cutover', go: 'Open the cutover' };
    }
    if (methods.length === 1 && methods[0] === 'rsync-copy') return { who: 'you', title: 'Start syncing the data', detail: `${size} are copied to the target now and again on a schedule, while the application keeps running.`, stage: 'data', go: 'Set up the sync' };
    if (methods.length === 1 && methods[0] === 'velero-kopia') return { who: 'you', title: 'Begin the cutover', detail: `${back}These volumes move with Velero inside the cutover, once the application is stopped. There is nothing to copy before.`, stage: 'cutover', go: 'Open the cutover' };
    return { who: 'you', title: 'Move the volumes', detail: 'The volumes of this group use methods that are run one volume at a time. Open each one on the project\'s Volumes tab.', stage: 'data', go: 'Show the volumes' };
  }
  return { who: 'you', title: 'Begin the cutover', detail: `${back}${g.volumes.count === 0 ? 'This group has no volumes: the cutover stops it on the source and brings it up on the target.' : 'The data is on the target.'}${pilot?.state !== 'done' && !skipped ? ' A pilot first is optional; it is on the Pilot stage.' : ''}`, stage: 'cutover', go: 'Open the cutover' };
}
