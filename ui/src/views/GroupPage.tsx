import { useState } from 'react';
import { api, type Workload } from '../api';
import { COPY_WORDS, METHOD_WORDS, nextStep, pilotSkipped, skipPilot, type NextStep } from '../groupStage';
import { Groups, type GroupPageStage } from './Groups';
import { StageStrip, useGroups } from './Overview';
import { GroupReadiness, type ReadinessMark } from './GroupReadiness';
import { GroupNetwork, type NetworkMark } from './GroupNetwork';
import { Tabs, type Tone } from './parts';
import { MethodAdviser } from './MethodAdviser';

const ACTION: Record<string, string> = { sync: 'Syncing turned on', prepare: 'Copies made ready', seed: 'Copy', final: 'Final copy', velero: 'Volumes moved with Velero', 'pilot-plan': 'Pilot planned', 'pilot-validate': 'Pilot: target checked', 'pilot-deploy': 'Pilot started on the target',
  'rehearsal-up': 'Rehearsal', 'rehearsal-check': 'Rehearsal looked at again', 'rehearsal-ended': 'Rehearsal ended', 'pilot-inspect': 'Pilot looked at', 'pilot-cleanup': 'Pilot cleaned up', 'cutover-capture': 'Objects captured', 'cutover-frozen': 'Stopped check', 'cutover-bringup': 'Brought up on the target', 'cutover-check': 'Target check', 'cutover-deployed': 'You deployed it on the target', 'cutover-complete': 'Cutover completed' };
const RESULT: Record<string, string> = { Running: 'running…', Done: 'done', Refused: 'refused', Failed: 'failed' };

type Tab = 'steps' | 'readiness' | 'network' | 'activity';

const WHO: Record<NextStep['who'], string> = { you: 'Your turn', studio: 'The Studio is working', done: 'Done' };

/**
 * The one next step of a group, above everything else on its page. It takes the step itself when the
 * step needs no further choice; otherwise it leads to the stage where the step is taken, and shows no
 * button when that stage is already open, where the step's own button is the main one.
 */
export function NextBanner({ step, shown, busy, error, onAct, onGo, onSkip }: { step: NextStep; shown: string; busy: boolean; error?: string; onAct: (path: string) => void; onGo: () => void; onSkip: () => void }) {
  const act = step.act;
  return (
    <section className={`card next-step ${step.who}`} aria-label="Next step">
      <div className="next-step-text">
        <span className={`badge ${step.who === 'you' ? 'warn' : step.who === 'done' ? 'ok' : ''}`}>{WHO[step.who]}</span>
        <h3>{step.title}</h3>
        <p className="hint">{step.detail}</p>
        {error && <div className="alert error" role="alert">{error}</div>}
      </div>
      <div className="actions">
        {act ? <button className="btn" type="button" disabled={busy} onClick={() => onAct(act.path)}>{act.label}</button>
          : step.go && shown !== step.stage ? <button className="btn" type="button" onClick={onGo}>{step.go}</button> : null}
        {step.skippable && <button className="btn outline" type="button" onClick={onSkip}>Skip the pilot</button>}
      </div>
    </section>
  );
}

/**
 * One group's page: its stages across the top, the open stage's work below, and what the group
 * holds beside it. The stage that is next opens first; the others stay one click away.
 */
export function GroupPage({ projectId, projectName, snapshotId, groupId, applications, onBack }: { projectId: string; projectName: string; snapshotId: string | null; groupId: string; applications: Workload[]; onBack: () => void }) {
  const { list, failed, reload } = useGroups(projectId, snapshotId);
  const [chosen, setChosen] = useState<GroupPageStage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [stamp, setStamp] = useState(0);
  const [tab, setTab] = useState<Tab>('steps');
  const [ready, setReady] = useState<ReadinessMark | null>(null);
  const [net, setNet] = useState<NetworkMark | null>(null);
  if (!list) return failed ? <p className="hint">The group could not be read.</p> : null;
  const group = list.items.find(g => g.id === groupId);
  if (!group) return <div className="card empty"><p>This group no longer exists.</p><button className="btn outline" type="button" onClick={onBack}>Back to the project</button></div>;
  const step = nextStep(group, pilotSkipped(group.id));
  const stage = chosen ?? step.stage, last = group.lastAction;
  const act = (path: string) => {
    setBusy(true); setError(undefined);
    api(`/api/groups/${group.id}${path}`, { method: 'POST' }).catch((e: unknown) => setError(e instanceof Error ? e.message : 'The request failed.')).finally(() => { setBusy(false); setStamp(n => n + 1); reload(); });
  };
  const show = (to: GroupPageStage) => { setChosen(to); setTab('steps'); setTimeout(() => document.getElementById('stage-work')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }), 0); };
  const chosenAll = group.volumes.count > 0 && group.volumes.decided >= group.volumes.count, cutOver = group.cutover?.state === 'Completed';
  const adviser = stage === 'data' && group.volumes.count > 0 && !cutOver && <MethodAdviser groupId={groupId} collapsed={chosenAll} measuredSeconds={Math.max(0, ...(group.sync?.volumes ?? []).map(v => v.typicalSeconds ?? v.seconds ?? 0)) || null} refresh={JSON.stringify(group.volumes.byMethod)} onDecided={reload} />;
  // Older engines report only the last action.
  const activity = group.history?.length ? group.history : last ? [{ id: last.id, kind: last.kind, state: last.state, at: last.at, note: last.note }] : [];
  // The final copy's action is over once its checks passed and the copies were started; what counts is the copies.
  const result = (a: { kind: string; state: string }, i: number) => a.kind === 'final' && a.state === 'Done' && activity.findIndex(x => x.kind === 'final') === i
    ? group.volumes.copies['Finalizing'] ? 'copying…' : group.volumes.copies['FinalFailed'] ? 'failed' : 'done' : RESULT[a.state] ?? a.state;
  const mark = (text: string, tone: Tone) => ({ text, tone });
  const tabs: { key: Tab; label: string; mark?: { text: string; tone: Tone } | null }[] = [
    { key: 'steps', label: 'Steps' },
    ...(cutOver ? [] : [{ key: 'readiness' as Tab, label: 'Readiness', mark: !ready ? null : ready.missing ? mark(`${ready.missing} missing`, 'danger') : ready.review ? mark(`${ready.review} to confirm`, 'warn') : mark('ready', 'ok') }]),
    { key: 'network', label: 'Network', mark: !net ? null : net.act ? mark(`${net.act} to settle`, 'warn') : net.entries ? mark(String(net.entries), 'plain') : null },
    { key: 'activity', label: 'Activity', mark: activity.length ? mark(String(activity.length), 'plain') : null },
  ];
  const open: Tab = tab === 'readiness' && cutOver ? 'steps' : tab;
  return (
    <div className="group-page">
      <p className="crumbs"><button className="link" type="button" onClick={onBack}>{projectName}</button> <span className="hint">/ Groups /</span> {group.name}</p>
      <div className="page-head">
        <div>
          <h2>{group.name}</h2>
          <p className="hint"><span>{group.scope === 'namespace' ? `One namespace: ${group.namespace}` : `Several namespaces: ${group.namespaces.join(', ')}`}</span> · {group.summary.workloads} workload{group.summary.workloads === 1 ? '' : 's'} · {group.volumes.count === 0 ? 'no volumes' : `${group.volumes.count} volume${group.volumes.count === 1 ? '' : 's'}, ${group.volumes.gib} GiB`}</p>
        </div>
        <button className="btn outline" type="button" aria-pressed={stage === 'edit'} onClick={() => { setChosen(stage === 'edit' ? undefined : 'edit'); setTab('steps'); }}>{stage === 'edit' ? 'Done editing' : 'Edit group'}</button>
      </div>
      {group.archivedAt && <div className="alert info" role="status">This group was archived on {new Date(group.archivedAt).toLocaleDateString()}. Its record is kept; restore it from Edit group to work on it again.</div>}
      <NextBanner step={step} shown={stage} busy={busy} error={error} onAct={act} onGo={() => show(step.stage)} onSkip={() => { skipPilot(group.id, true); setChosen(undefined); setStamp(n => n + 1); }} />
      <div className="card"><StageStrip group={group} selected={open === 'steps' ? stage : undefined} onSelect={to => { setChosen(to); setTab('steps'); }} /></div>
      <Tabs label="This group" tabs={tabs} value={open} onChange={setTab} />
      {/* Both stay mounted, so that their tabs can say what they hold before they are opened. */}
      {!cutOver && <div role="tabpanel" id="panel-readiness" aria-labelledby="tab-readiness" hidden={open !== 'readiness'}><GroupReadiness groupId={groupId} refresh={JSON.stringify([snapshotId, (group.volumes?.items ?? []).map(v => [v.id, v.method, v.decided])])} onSummary={setReady} /></div>}
      <div role="tabpanel" id="panel-network" aria-labelledby="tab-network" hidden={open !== 'network'}><GroupNetwork groupId={groupId} refresh={JSON.stringify([snapshotId, group.cutover?.state ?? null, group.cutover?.next ?? null])} onSummary={setNet} /></div>
      <div role="tabpanel" id="panel-activity" aria-labelledby="tab-activity" hidden={open !== 'activity'}>
        <div className="card">
          <h3>Activity</h3>
          <p className="hint">What was run for this group, newest first.</p>
          {activity.length === 0 && <p className="hint">Nothing has been run for this group yet.</p>}
          <ul className="plain activity">{activity.map((a, i) => <li key={a.id}><strong>{ACTION[a.kind] ?? a.kind}</strong> · {result(a, i)}<div className="hint">{new Date(a.at).toLocaleString()}{'times' in a && a.times && a.times > 1 ? ` · ${a.times} times, this was the last` : ''}{a.note ? ` · ${a.note}` : ''}</div></li>)}</ul>
        </div>
      </div>
      <div className="split" role="tabpanel" id="panel-steps" aria-labelledby="tab-steps" hidden={open !== 'steps'}>
        <div className="split-main" id="stage-work">
          {!chosenAll && adviser}
          <Groups projectId={projectId} snapshotId={snapshotId} applications={applications} page={{ groupId, stage }} onClose={onBack} signal={JSON.stringify([stamp, group.volumes.items.map(v => [v.decided, v.method, v.copy]), group.sync ?? null, group.cutover?.state ?? null, group.rehearsal?.state ?? null, last?.id ?? null, last?.state ?? null])} />
          {chosenAll && adviser}
        </div>
        <aside className="split-side">
          <div className="card">
            <h3>In this group</h3>
            <ul className="plain">{group.members.map(m => <li key={m.resource}><span className="mono">{m.resource}</span>{m.present ? '' : <span className="hint"> · no longer on the source</span>}</li>)}</ul>
            {group.volumes.items.length > 0 && <><h4>Volumes</h4><ul className="plain">{group.volumes.items.map(v => <li key={v.id}><span className="mono">{v.namespace}/{v.name}</span> <span className="hint">{v.gib ?? '?'} GiB · {v.decided ? METHOD_WORDS[v.method] ?? v.method : 'no method chosen'}{v.copy ? ` · ${COPY_WORDS[v.copy] ?? v.copy}` : ''}</span></li>)}</ul></>}
          </div>
          {activity[0] && (
            <div className="card">
              <h3>Last activity</h3>
              <p><strong>{ACTION[activity[0].kind] ?? activity[0].kind}</strong> · {result(activity[0], 0)}</p>
              <p className="hint">{new Date(activity[0].at).toLocaleString()} · <button className="link" type="button" onClick={() => setTab('activity')}>all activity</button></p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
