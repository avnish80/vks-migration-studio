import { useEffect, useState } from 'react';
import { api, type GroupReadinessView, type ReadinessCheck } from '../api';
import { formatTime } from '../time';

const AREAS: ReadinessCheck['area'][] = ['Platform', 'Storage', 'Network', 'Security'];
const AREA_HINT: Record<ReadinessCheck['area'], string> = { Platform: 'what the workloads need to start', Storage: 'where the volumes go', Network: 'how the group is reached', Security: 'the same protections as on the source' };
const WORD: Record<ReadinessCheck['status'], string> = { missing: 'missing', review: 'to confirm', pass: 'fine', note: 'note' };
const ORDER: ReadinessCheck['status'][] = ['missing', 'review', 'pass', 'note'];

/**
 * Is the target ready for this group? A list of what the group needs and whether the target has it,
 * compared from the two inventories. It asks no cluster anything and changes nothing; what is
 * missing is for the operator to create.
 */
export function GroupReadiness({ groupId, refresh }: { groupId: string; /** Changes when an inventory was collected. */ refresh?: string | null }) {
  const [view, setView] = useState<GroupReadinessView>();
  const [failed, setFailed] = useState<string>();
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let alive = true;
    api<GroupReadinessView>(`/api/groups/${groupId}/readiness`).then(v => { if (alive) { setView(v); setFailed(undefined); } }).catch((e: unknown) => { if (alive) setFailed(e instanceof Error ? e.message : 'The comparison could not be made.'); });
    return () => { alive = false; };
  }, [groupId, refresh, again]);
  if (failed) return <section className="card" aria-label="Ready for the target?"><h3>Ready for the target?</h3><div className="alert warn" role="status">{failed}</div></section>;
  if (!view || !view.source) return null;
  const recheck = <button className="link" type="button" onClick={() => setAgain(n => n + 1)}>compare again</button>;
  if (!view.target) return (
    <section className="card" aria-label="Ready for the target?">
      <h3>Ready for the target?</h3>
      <p className="hint">There is no inventory of the target yet, so the Studio cannot tell whether it has what this group needs: operators, classes, cluster-wide rights, Pod Security. Collect the target inventory on the project page, then {recheck}.</p>
    </section>
  );
  const s = view.summary, sorted = (area: ReadinessCheck['area']) => view.checks.filter(c => c.area === area).sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  return (
    <details className="card readiness" aria-label="Ready for the target?" open={s.missing > 0}>
      <summary>
        <strong>Ready for the target?</strong>{' '}
        {s.missing > 0 ? <span className="badge danger">{s.missing} missing</span> : <span className="badge ok">nothing missing</span>}{' '}
        {s.review > 0 && <span className="badge warn">{s.review} to confirm</span>}{' '}
        <span className="hint">{s.pass} fine{s.note ? ` · ${s.note} note${s.note === 1 ? '' : 's'}` : ''}</span>
      </summary>
      <p className="hint">What this group's {view.workloads} workload{view.workloads === 1 ? ' needs' : 's need'}, from the source inventory, against what the target inventory has. The Studio asks no cluster and changes nothing: what is missing is yours to create, and "to confirm" is what an inventory cannot show. Security here means the same protections as on the source, not a scan for vulnerabilities.</p>
      {AREAS.map(area => sorted(area).length > 0 && (
        <section key={area} aria-label={area}>
          <h4>{area} <span className="hint">{AREA_HINT[area]}</span></h4>
          <ul className="plain readiness-list">
            {sorted(area).map(c => (
              <li key={c.id} className={c.status}>
                <span className={`badge ${c.status === 'missing' ? 'danger' : c.status === 'review' ? 'warn' : c.status === 'pass' ? 'ok' : ''}`}>{WORD[c.status]}</span> <strong>{c.title}</strong>
                <p>{c.detail}</p>
                {c.fix && <p className="readiness-fix">{c.fix}</p>}
                {c.commands && c.commands.length > 0 && <pre className="mono readiness-commands">{c.commands.join('\n')}</pre>}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <p className="hint">Source inventory of {view.sourceAsOf ? formatTime(view.sourceAsOf) : 'unknown time'}, target inventory of {view.targetAsOf ? formatTime(view.targetAsOf) : 'unknown time'}. After you change something on the target, collect its inventory again, then {recheck}.</p>
    </details>
  );
}
