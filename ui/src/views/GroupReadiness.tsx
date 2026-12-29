import { useEffect, useState } from 'react';
import { api, type GroupReadinessView, type ReadinessCheck } from '../api';
import { formatTime } from '../time';
import { Command, Item, Tiles, type Tone } from './parts';

const AREAS: ReadinessCheck['area'][] = ['Platform', 'Storage', 'Network', 'Security'];
const AREA_HINT: Record<ReadinessCheck['area'], string> = { Platform: 'what the workloads need to start', Storage: 'where the volumes go', Network: 'how the group is reached', Security: 'the same protections as on the source' };
const WORD: Record<ReadinessCheck['status'], string> = { missing: 'missing', review: 'to confirm', pass: 'fine', note: 'note' };
const TONE: Record<ReadinessCheck['status'], Tone> = { missing: 'danger', review: 'warn', pass: 'ok', note: 'plain' };
const ORDER: ReadinessCheck['status'][] = ['missing', 'review', 'pass', 'note'];
const byStatus = (a: ReadinessCheck, b: ReadinessCheck) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status);

export interface ReadinessMark { missing: number; review: number }

function Check({ c, open, tag }: { c: ReadinessCheck; open?: boolean; tag?: string }) {
  return (
    <Item tone={TONE[c.status]} word={WORD[c.status]} title={c.title} tag={tag} open={open}>
      <p>{c.detail}</p>
      {c.fix && <p className="what-to-do"><strong>What to do:</strong> {c.fix}</p>}
      {c.commands?.map(x => <Command key={x} text={x} />)}
    </Item>
  );
}

/**
 * Is the target ready for this group? What the group needs and whether the target has it, compared
 * from the two inventories. What needs the operator comes first; what is fine is one line until
 * asked for. It asks no cluster anything and changes nothing.
 */
export function GroupReadiness({ groupId, refresh, onSummary }: { groupId: string; /** Changes when an inventory was collected. */ refresh?: string | null; /** Told what the comparison found, for a mark on the tab. */ onSummary?: (mark: ReadinessMark | null) => void }) {
  const [view, setView] = useState<GroupReadinessView>();
  const [failed, setFailed] = useState<string>();
  const [again, setAgain] = useState(0);
  const [all, setAll] = useState(false);
  useEffect(() => {
    let alive = true;
    api<GroupReadinessView>(`/api/groups/${groupId}/readiness`).then(v => { if (alive) { setView(v); setFailed(undefined); } }).catch((e: unknown) => { if (alive) setFailed(e instanceof Error ? e.message : 'The comparison could not be made.'); });
    return () => { alive = false; };
  }, [groupId, refresh, again]);
  const compared = !!view && view.source && view.target, missing = view?.summary.missing ?? 0, review = view?.summary.review ?? 0;
  useEffect(() => { onSummary?.(compared ? { missing, review } : null); }, [compared, missing, review]);
  if (failed) return <section className="card" aria-label="Ready for the target?"><h3>Ready for the target?</h3><div className="alert warn" role="status">{failed}</div></section>;
  if (!view || !view.source) return <section className="card" aria-label="Ready for the target?"><h3>Ready for the target?</h3><p className="hint">{view ? 'There is no source inventory yet. Collect it on the project page.' : 'Comparing…'}</p></section>;
  const recheck = <button className="link" type="button" onClick={() => setAgain(n => n + 1)}>compare again</button>;
  if (!view.target) return (
    <section className="card" aria-label="Ready for the target?">
      <h3>Ready for the target?</h3>
      <p className="hint">There is no inventory of the target yet, so the Studio cannot tell whether it has what this group needs: operators, classes, cluster-wide rights, Pod Security. Collect the target inventory on the project page, then {recheck}.</p>
    </section>
  );
  const s = view.summary;
  const needs = view.checks.filter(c => c.status === 'missing' || c.status === 'review').sort(byStatus);
  const rest = view.checks.filter(c => c.status === 'pass' || c.status === 'note');
  const tile = (area: ReadinessCheck['area']) => {
    const mine = view.checks.filter(c => c.area === area), m = mine.filter(c => c.status === 'missing').length, r = mine.filter(c => c.status === 'review').length;
    return { k: area, v: mine.length === 0 ? 'nothing to check' : m ? `${m} missing` : r ? `${r} to confirm` : 'fine', tone: (mine.length === 0 ? 'plain' : m ? 'danger' : r ? 'warn' : 'ok') as Tone };
  };
  return (
    <section className="card readiness" aria-label="Ready for the target?">
      <div className="section-head">
        <div>
          <h3>Ready for the target?</h3>
          <p className="hint">What this group's {view.workloads} workload{view.workloads === 1 ? ' needs' : 's need'}, from the source inventory, against what the target inventory has. The Studio asks no cluster and changes nothing.</p>
        </div>
        <div className="marks">
          {s.missing > 0 ? <span className="badge danger">{s.missing} missing</span> : <span className="badge ok">nothing missing</span>}{' '}
          {s.review > 0 && <span className="badge warn">{s.review} to confirm</span>}
        </div>
      </div>
      <Tiles items={AREAS.map(tile)} />
      <section aria-label="Needs you">
        <h4>Needs you</h4>
        {needs.length === 0
          ? <p className="callout ok">Nothing is missing on the target for this group, as far as the two inventories show.</p>
          : <ul className="plain items">{needs.map(c => <Check key={c.id} c={c} tag={c.area} open />)}</ul>}
        {needs.length > 0 && <p className="hint">"Missing" is yours to create on the target. "To confirm" is what an inventory cannot show.</p>}
      </section>
      {rest.length > 0 && (
        <section aria-label="Fine or only to know">
          <div className="fold">
            <span><strong>{s.pass} fine</strong>{s.note ? ` · ${s.note} note${s.note === 1 ? '' : 's'}` : ''}</span>
            <button className="link" type="button" aria-expanded={all} onClick={() => setAll(v => !v)}>{all ? 'hide' : 'show'}</button>
          </div>
          {all && AREAS.map(area => rest.some(c => c.area === area) && (
            <section key={area} aria-label={area}>
              <h5>{area} <span className="hint">{AREA_HINT[area]}</span></h5>
              <ul className="plain items">{rest.filter(c => c.area === area).sort(byStatus).map(c => <Check key={c.id} c={c} />)}</ul>
            </section>
          ))}
        </section>
      )}
      <p className="hint foot">Source inventory of {view.sourceAsOf ? formatTime(view.sourceAsOf) : 'unknown time'}, target inventory of {view.targetAsOf ? formatTime(view.targetAsOf) : 'unknown time'}. After you change something on the target, collect its inventory again, then {recheck}. Security here means the same protections as on the source, not a scan for vulnerabilities.</p>
    </section>
  );
}
