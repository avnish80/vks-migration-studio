import type { AppGroup } from './api';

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
  const now: StageKey = finished ? 'done' : cut === 'Open' ? 'cutover' : !pilotDone && !dataDone ? 'pilot' : !dataDone ? 'data' : 'cutover';
  const state = (key: StageKey, done: boolean): Stage['state'] => finished || done ? 'done' : key === now ? 'now' : 'later';
  const step = g.cutover?.steps.filter(s => s.status === 'done' || s.status === 'not-needed').length ?? 0;
  return [
    { key: 'plan', label: 'Plan', state: 'done', note: g.summary.blocked ? `${g.summary.blocked} blocked` : g.summary.review ? `${g.summary.review} to review` : 'Assessed' },
    { key: 'pilot', label: 'Pilot', state: finished && !pilotDone ? 'later' : state('pilot', pilotDone), note: pilotDone ? 'Passed' : finished ? 'Skipped' : pilotBusy ? 'Running' : piloted.some(k => PILOT_TROUBLE.includes(k)) ? 'Needs attention' : piloted.some(k => PILOT_PASSED.includes(k)) || (g.pilotsPassed ?? 0) > 0 ? 'Partly passed' : 'Not run' },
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

/** What happens next for a group, and whether it waits on the operator rather than the engine. */
export function nextAction(g: AppGroup): { text: string; mine: boolean } {
  if (g.lastAction?.state === 'Running') return { text: 'An action is running', mine: false };
  const c = g.cutover;
  if (c?.state === 'Completed') return { text: `Completed${c.closedAt ? ` ${new Date(c.closedAt).toLocaleDateString()}` : ''}`, mine: false };
  if (c?.state === 'Open') {
    const next = c.steps.find(s => s.status === 'ready');
    if (!next) return c.steps.some(s => s.key === 'data' && s.status === 'blocked') ? { text: 'Move the volumes', mine: false } : { text: 'Waiting', mine: false };
    const mine = next.key === 'frozen' || next.key === 'complete' || (next.key === 'bringup' && c.source !== 'velero');
    const text: Record<string, string> = { capture: 'Capture the objects', frozen: 'You: stop the application on the source', bringup: mine ? 'You: deploy it on the target' : 'Bring up on the target', check: 'Check the target', complete: 'You: switch traffic to the target' };
    return { text: text[next.key] ?? next.title, mine };
  }
  const now = currentStage(g);
  if (g.sync && now !== 'cutover') return g.sync.state === 'Paused' || g.sync.volumes.some(v => v.stuck) ? { text: 'You: look at the paused sync', mine: true } : g.sync.asOf ? { text: 'You: begin the cutover when ready', mine: true } : { text: 'First pass of the sync', mine: false };
  return { text: now === 'pilot' ? 'Run the pilots' : now === 'data' ? 'Prepare and move the volumes' : 'Begin the cutover', mine: false };
}
