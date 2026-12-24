import { useEffect, useRef, useState } from 'react';
import { api, type AppGroup } from '../api';

type Member = AppGroup['members'][number];
type Step = 'plan' | 'validate' | 'deploy' | 'inspect' | 'cleanup';
const BUSY = ['Validating', 'Deploying', 'Observing', 'Inspecting', 'Cleaning'];
const BUSY_WORDS: Record<string, string> = { Validating: 'checking the target…', Deploying: 'starting on the target…', Observing: 'watching it…', Inspecting: 'looking at the target…', Cleaning: 'removing it from the target…' };
const DOING: Record<Step, string> = { plan: 'planning', validate: 'checking the target', deploy: 'starting it on the target', inspect: 'looking at what runs on the target', cleanup: 'removing it from the target' };

/** Where one workload's pilot stands, in the words shown for it. */
export function pilotWord(m: Member): { key: 'none' | 'blocked' | 'planned' | 'busy' | 'checked' | 'up' | 'inspected' | 'pending' | 'attention' | 'passed'; text: string } {
  const s = m.run?.state;
  if (!s) {
    if (m.state === 'PilotPassed') return { key: 'passed', text: 'passed, removed from the target' };
    if (!m.plan) return { key: 'none', text: 'not run yet' };
    return m.plan.blockers ? { key: 'blocked', text: `cannot run: ${m.plan.blockers} thing${m.plan.blockers === 1 ? '' : 's'} to solve on the workload` } : { key: 'planned', text: 'planned, not started' };
  }
  if (BUSY.includes(s)) return { key: 'busy', text: BUSY_WORDS[s] ?? 'working…' };
  if (s === 'Validated') return { key: 'checked', text: 'checks passed, not started' };
  if (s === 'PilotPassed') return { key: 'up', text: 'passed, still on the target' };
  if (s === 'Inspected') return { key: 'inspected', text: 'passed, still on the target' };
  if (s === 'CleanupPending') return { key: 'pending', text: 'being removed from the target' };
  return { key: 'attention', text: s === 'NeedsRecovery' ? 'did not come up: needs a look' : 'needs a look' };
}

/** The step a whole run of the pilot takes next, or 'wait' while something works, or null when it has nothing left to do. */
export function pilotNext(mode: 'run' | 'cleanup', members: Member[]): Step | 'wait' | null {
  const keys = members.filter(m => m.present).map(m => pilotWord(m).key);
  if (keys.includes('busy')) return 'wait';
  if (mode === 'run') return keys.includes('none') ? 'plan' : keys.includes('planned') ? 'validate' : keys.includes('checked') ? 'deploy' : null;
  return keys.some(k => k === 'up' || k === 'attention' || k === 'pending') ? 'inspect' : keys.includes('inspected') ? 'cleanup' : null;
}

/**
 * The pilot of a group as one action: plan, check and start are taken one after another for every
 * workload, and the run stops by itself when a step changes nothing, which means something needs
 * the operator. Cleaning up is its own action, because it removes things from the target.
 */
export function GroupPilot({ group, busy, run }: { group: AppGroup; busy: boolean; run: (work: () => Promise<unknown>, done?: () => void) => Promise<void> }) {
  const [auto, setAuto] = useState<'run' | 'cleanup' | null>(null);
  const [prereq, setPrereq] = useState(false);
  const [external, setExternal] = useState(false);
  const [stopped, setStopped] = useState<string>();
  const tried = useRef('');
  const taken = useRef<Record<string, number>>({});
  const members = group.members.filter(m => m.present);
  const sig = JSON.stringify(members.map(m => [m.resource, m.plan?.id ?? null, m.plan?.blockers ?? 0, m.run?.id ?? null, m.run?.state ?? null, m.state]));
  const post = (step: Step) => api(`/api/groups/${group.id}/pilots/${step}`, { method: 'POST', body: JSON.stringify(step === 'validate' ? { acknowledgePrerequisites: true } : step === 'deploy' ? { confirmGroup: group.name } : step === 'cleanup' ? { confirmGroup: group.name, acknowledgeExternalState: true } : {}) });
  useEffect(() => {
    if (!auto || busy) return;
    const step = pilotNext(auto, members);
    if (step === 'wait') return;
    if (!step) { setAuto(null); tried.current = ''; return; }
    const key = `${step}:${sig}`;
    // The same step on the same state changed nothing the last time: going on would only repeat it.
    // Nor is a step taken over and over when a run keeps ending the same way.
    const count = taken.current[step] ?? 0;
    if (tried.current === key || count >= (step === 'inspect' ? 3 : 1)) { setAuto(null); tried.current = ''; setStopped(`The pilot stopped while ${DOING[step]}. The reason is with the last action below, or with the workload on the Applications tab. Solve it, then continue.`); return; }
    tried.current = key; taken.current[step] = count + 1;
    void run(() => post(step));
  }, [auto, busy, sig]);

  if (!members.length) return <p className="hint">None of this group's workloads is on the source any more, so there is nothing to pilot.</p>;
  const words = members.map(m => ({ m, w: pilotWord(m) }));
  const has = (...keys: string[]) => words.some(x => keys.includes(x.w.key));
  const onTarget = has('up', 'inspected', 'pending', 'attention'), working = has('busy') || !!auto;
  const passed = words.every(x => x.w.key === 'passed' || x.w.key === 'up' || x.w.key === 'inspected');
  const toRun = has('none', 'planned', 'checked');
  const at = auto ? pilotNext(auto, members) : null, doing = at && at !== 'wait' ? DOING[at] : 'working';
  const begin = (mode: 'run' | 'cleanup') => { setStopped(undefined); tried.current = ''; taken.current = {}; setAuto(mode); };
  return (
    <section aria-label="Pilot of this group">
      <h3>Pilot of this group</h3>
      <p className="hint">A pilot starts one copy of each workload on the target, without its data, without traffic and under its own name, to find problems before the real move. It changes nothing on the source. It is advice, not a gate: a group can be cut over without one.</p>
      <ul className="plain">{words.map(({ m, w }) => <li key={m.resource}><span className="mono">{m.namespace}/{m.name}</span> <span className={w.key === 'attention' || w.key === 'blocked' ? 'text-danger' : 'hint'}>{w.text}</span></li>)}</ul>
      {working && <p role="status">The pilot is {doing}… This page follows it.</p>}
      {stopped && <div className="alert warn" role="status">{stopped}</div>}
      {has('blocked') && <div className="alert warn" role="status">A workload whose pilot cannot run has something to solve first, such as an image without a fixed digest. Open the workload on the Applications tab; the others run without it.</div>}
      {has('attention') && <div className="alert warn" role="status">A pilot that needs a look may have left objects on the target. Clean up the pilot to have the Studio look again and remove them.</div>}
      {!working && passed && !toRun && <p role="status"><strong>The pilot passed for every workload.</strong>{onTarget ? ' Its copies still run on the target: clean them up before the cutover, which uses the same names.' : ''}</p>}
      {!working && toRun && (
        <>
          <label className="check"><input type="checkbox" checked={prereq} onChange={e => setPrereq(e.target.checked)} /> What each workload needs on the target is there (namespaces, StorageClasses, registry access; listed in each workload's plan)</label>
          <div className="actions"><button className="btn" type="button" disabled={busy || !prereq} onClick={() => begin('run')}>{has('planned', 'checked') ? 'Continue the pilot' : 'Run the pilot'}</button><span className="hint">Plans, checks the target and starts each workload there, one step after another. It stops if a step needs you.</span></div>
        </>
      )}
      {!working && onTarget && (
        <>
          <label className="check"><input type="checkbox" checked={external} onChange={e => setExternal(e.target.checked)} /> What the pilot did outside the cluster (data written, messages sent) has been reviewed with the owners</label>
          <div className="actions"><button className={toRun ? 'btn outline' : 'btn'} type="button" disabled={busy || !external} onClick={() => begin('cleanup')}>Clean up the pilot</button><span className="hint">Removes only what the pilot created on the target, after looking at it once more.</span></div>
        </>
      )}
      {!working && !toRun && !onTarget && has('passed') && <p className="hint">To pilot a workload once more, open it on the Applications tab.</p>}
    </section>
  );
}
