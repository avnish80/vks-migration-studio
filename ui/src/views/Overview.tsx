import { useEffect, useRef, useState } from 'react';
import { api, type AppGroup, type GroupList } from '../api';
import { nextStep, pilotSkipped, stagesOf, type NextStep } from '../groupStage';

/** Follows a project's groups, refreshing while one of them has an action running. */
export function useGroups(projectId: string, snapshotId: string | null) {
  const [list, setList] = useState<GroupList>();
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  const [asked, setAsked] = useState(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const load = () => api<GroupList>(`/api/projects/${projectId}/groups`).then(l => { if (alive.current) { setList(l); setFailed(false); } }).catch(() => { if (alive.current) setFailed(true); });
    void load();
    const t = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(t);
  }, [projectId, snapshotId, asked]);
  return { list, failed, reload: () => setAsked(n => n + 1) };
}

export function StageStrip({ group, selected, onSelect }: { group: AppGroup; selected?: string; onSelect?: (key: 'pilot' | 'data' | 'cutover') => void }) {
  return (
    <div className="stages" role={onSelect ? 'tablist' : undefined} aria-label={onSelect ? 'Stages' : undefined}>
      {stagesOf(group).map(s => {
        const pick = onSelect && (s.key === 'pilot' || s.key === 'data' || s.key === 'cutover') ? s.key : null;
        const body = <><span className={`stage-bar ${s.state}`} /><span className="stage-label">{s.label}</span>{onSelect && <span className="hint">{s.note}</span>}</>;
        return pick
          ? <button key={s.key} type="button" role="tab" aria-selected={selected === s.key} className={`stage ${s.state}${selected === s.key ? ' on' : ''}`} onClick={() => onSelect?.(pick)}>{body}</button>
          : <div key={s.key} className={`stage ${s.state}`}>{body}</div>;
      })}
    </div>
  );
}

const COLUMNS: { key: 'ready' | 'data' | 'cutover' | 'done'; title: string; hint: string }[] = [
  { key: 'ready', title: 'Getting ready', hint: 'pilot, or choosing how the data moves' },
  { key: 'data', title: 'Moving data', hint: 'copying while the application runs' },
  { key: 'cutover', title: 'Cutting over', hint: 'ready for, or in, the cutover' },
  { key: 'done', title: 'Moved', hint: 'cut over to the target' },
];

/** The column of the board a group stands in, from its next step. */
export function columnOf(g: AppGroup, step: NextStep): 'ready' | 'data' | 'cutover' | 'done' {
  if (step.who === 'done') return 'done';
  if (step.stage === 'cutover') return 'cutover';
  return step.stage === 'data' && (g.sync || Object.keys(g.volumes.copies).some(k => k !== 'No copy')) ? 'data' : 'ready';
}

/**
 * Project overview: a board of the application groups, one column per stage, each group with its
 * one next step and whose turn it is. Read-only; a group is worked on from its own page.
 */
export function Overview({ projectId, snapshotId, applications, onOpenGroup, onGroups }: { projectId: string; snapshotId: string | null; applications: number; onOpenGroup: (id: string) => void; onGroups: () => void }) {
  const { list, failed } = useGroups(projectId, snapshotId);
  const [onlyMine, setOnlyMine] = useState(false);
  if (!list) return failed ? <p className="hint">The groups could not be read.</p> : null;
  const groups = list.items.filter(g => !g.archivedAt), archived = list.items.length - groups.length;
  const volumes = groups.reduce((n, g) => n + g.volumes.count, 0), moved = groups.reduce((n, g) => n + (g.volumes.copies['Copied'] ?? 0), 0);
  const cards = groups.map(g => { const step = nextStep(g, pilotSkipped(g.id)); return { g, step, column: columnOf(g, step) }; });
  const mine = cards.filter(c => c.step.who === 'you').length;
  return (
    <section aria-label="Overview">
      <div className="tiles">
        <div className="tile"><div className="k">Applications in a group</div><div className="v">{applications - list.ungrouped} of {applications}</div></div>
        <div className="tile"><div className="k">Groups cut over</div><div className="v">{list.items.filter(g => g.cutover?.state === 'Completed').length} of {list.items.length}</div></div>
        <div className="tile"><div className="k">Volumes moved</div><div className="v">{moved} of {volumes}</div></div>
        <div className="tile"><div className="k">Waiting on you</div><div className={`v${mine ? ' text-warn' : ''}`}>{mine}</div></div>
      </div>
      <div className="filters">
        <h3>Groups</h3>
        {groups.length > 0 && <label className="check"><input type="checkbox" checked={onlyMine} onChange={e => setOnlyMine(e.target.checked)} /> Only what waits on me ({mine})</label>}
        {list.ungrouped > 0 && <span className="hint">{list.ungrouped} application{list.ungrouped === 1 ? ' is' : 's are'} not in a group yet · <button className="link" type="button" onClick={onGroups}>create groups</button></span>}
      </div>
      {archived > 0 && <p className="hint">{archived} archived group{archived === 1 ? ' is' : 's are'} not listed here · <button className="link" type="button" onClick={onGroups}>see Groups</button></p>}
      {list.items.length === 0 && (
        <div className="card empty">
          <p>No groups yet. A group is the set of workloads you pilot, move and cut over together.</p>
          <button className="btn outline" type="button" onClick={onGroups}>Create groups</button>
        </div>
      )}
      {groups.length > 0 && (
        <div className="board">
          {COLUMNS.map(col => {
            const all = cards.filter(c => c.column === col.key), shown = all.filter(c => !onlyMine || c.step.who === 'you');
            return (
              <section key={col.key} className="board-col" aria-label={col.title}>
                <h4>{col.title} <span className="hint">{all.length}</span></h4>
                <p className="hint">{col.hint}</p>
                {shown.map(({ g, step }) => (
                  <div key={g.id} className={`board-card ${step.who}`}>
                    <button className="link" type="button" aria-label={`Open group ${g.name}`} onClick={() => onOpenGroup(g.id)}><strong>{g.name}</strong></button>
                    <span className="hint">{g.summary.workloads} workload{g.summary.workloads === 1 ? '' : 's'} · {g.volumes.count === 0 ? 'no volumes' : `${g.volumes.count} volume${g.volumes.count === 1 ? '' : 's'}, ${g.volumes.gib} GiB`}</span>
                    <StageStrip group={g} />
                    <span className="board-next"><span className={`badge ${step.who === 'you' ? 'warn' : step.who === 'done' ? 'ok' : ''}`}>{step.who === 'you' ? 'You' : step.who === 'studio' ? 'Studio' : 'Done'}</span> {step.title}</span>
                  </div>
                ))}
                {shown.length === 0 && <p className="hint board-empty">{all.length ? 'Nothing here waits on you.' : 'No group here.'}</p>}
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}
