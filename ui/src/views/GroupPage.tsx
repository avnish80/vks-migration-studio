import { useState } from 'react';
import type { Workload } from '../api';
import { currentStage } from '../groupStage';
import { Groups, type GroupPageStage } from './Groups';
import { StageStrip, useGroups } from './Overview';
import { MethodAdviser } from './MethodAdviser';

const ACTION: Record<string, string> = { sync: 'Kept in sync', prepare: 'Copies prepared', seed: 'First copy', final: 'Final copy', velero: 'Volumes moved with Velero', 'pilot-plan': 'Pilots planned', 'pilot-validate': 'Pilots validated', 'pilot-deploy': 'Pilots deployed',
  'pilot-inspect': 'Pilots inspected', 'pilot-cleanup': 'Pilots cleaned up', 'cutover-capture': 'Objects captured', 'cutover-frozen': 'Stopped check', 'cutover-bringup': 'Brought up on the target', 'cutover-check': 'Target check', 'cutover-deployed': 'You deployed it on the target', 'cutover-complete': 'Cutover completed' };
const RESULT: Record<string, string> = { Running: 'running…', Done: 'done', Refused: 'refused', Failed: 'failed' };

/**
 * One group's page: its stages across the top, the open stage's work below, and what the group
 * holds beside it. The stage that is next opens first; the others stay one click away.
 */
export function GroupPage({ projectId, projectName, snapshotId, groupId, applications, onBack }: { projectId: string; projectName: string; snapshotId: string | null; groupId: string; applications: Workload[]; onBack: () => void }) {
  const { list, failed, reload } = useGroups(projectId, snapshotId);
  const [chosen, setChosen] = useState<GroupPageStage>();
  if (!list) return failed ? <p className="hint">The group could not be read.</p> : null;
  const group = list.items.find(g => g.id === groupId);
  if (!group) return <div className="card empty"><p>This group no longer exists.</p><button className="btn outline" type="button" onClick={onBack}>Back to the project</button></div>;
  const stage = chosen ?? currentStage(group), last = group.lastAction;
  // Older engines report only the last action.
  const activity = group.history?.length ? group.history : last ? [{ id: last.id, kind: last.kind, state: last.state, at: last.at, note: last.note }] : [];
  // The final copy's action is over once its checks passed and the copies were started; what counts is the copies.
  const result = (a: { kind: string; state: string }, i: number) => a.kind === 'final' && a.state === 'Done' && activity.findIndex(x => x.kind === 'final') === i
    ? group.volumes.copies['Finalizing'] ? 'copying…' : group.volumes.copies['FinalFailed'] ? 'failed' : 'done' : RESULT[a.state] ?? a.state;
  return (
    <>
      <p className="crumbs"><button className="link" type="button" onClick={onBack}>{projectName}</button> <span className="hint">/ Groups /</span> {group.name}</p>
      <div className="page-head">
        <div>
          <h2>{group.name}</h2>
          <p className="hint"><span>{group.scope === 'namespace' ? `One namespace: ${group.namespace}` : `Several namespaces: ${group.namespaces.join(', ')}`}</span> · {group.summary.workloads} workload{group.summary.workloads === 1 ? '' : 's'} · {group.volumes.count === 0 ? 'no volumes' : `${group.volumes.count} volume${group.volumes.count === 1 ? '' : 's'}, ${group.volumes.gib} GiB`}</p>
        </div>
        <button className="btn outline" type="button" aria-pressed={stage === 'edit'} onClick={() => setChosen(stage === 'edit' ? undefined : 'edit')}>{stage === 'edit' ? 'Done editing' : 'Edit group'}</button>
      </div>
      {group.archivedAt && <div className="alert info" role="status">This group was archived on {new Date(group.archivedAt).toLocaleDateString()}. Its record is kept; restore it from Edit group to work on it again.</div>}
      <div className="card"><StageStrip group={group} selected={stage} onSelect={setChosen} /></div>
      <div className="split">
        <div className="split-main">
          {stage === 'data' && <MethodAdviser groupId={groupId} refresh={JSON.stringify(group.volumes.byMethod)} onDecided={reload} />}
          <Groups projectId={projectId} snapshotId={snapshotId} applications={applications} page={{ groupId, stage }} onClose={onBack} signal={JSON.stringify([group.volumes.items.map(v => [v.decided, v.method, v.copy]), group.sync ?? null, group.cutover?.state ?? null])} /></div>
        <aside className="split-side">
          <div className="card">
            <h3>In this group</h3>
            <ul className="plain">{group.members.map(m => <li key={m.resource}><span className="mono">{m.resource}</span>{m.present ? '' : <span className="hint"> · no longer on the source</span>}</li>)}</ul>
            {group.volumes.items.length > 0 && <><h4>Volumes</h4><ul className="plain">{group.volumes.items.map(v => <li key={v.id}><span className="mono">{v.namespace}/{v.name}</span> <span className="hint">{v.gib ?? '?'} GiB{v.copy ? ` · ${v.copy}` : ''}</span></li>)}</ul></>}
          </div>
          <div className="card">
            <h3>Activity</h3>
            {activity.length === 0 && <p className="hint">Nothing has been run for this group yet.</p>}
            <ul className="plain activity">{activity.map((a, i) => <li key={a.id}><strong>{ACTION[a.kind] ?? a.kind}</strong> · {result(a, i)}<div className="hint">{new Date(a.at).toLocaleString()}{a.note ? ` · ${a.note}` : ''}</div></li>)}</ul>
          </div>
        </aside>
      </div>
    </>
  );
}
