import { useState, type ReactNode } from 'react';
import { api, type AppGroup } from '../api';

const SOURCES: { value: 'velero' | 'gitops' | 'manual'; label: string; hint: string }[] = [
  { value: 'velero', label: 'Velero restores the objects', hint: 'The engine backs up the namespaces\' objects while the application runs and restores them on the target after the data. Secrets and configuration go through your S3 bucket, never through the engine.' },
  { value: 'gitops', label: 'GitOps deploys it', hint: 'You sync the application to the target with Argo CD or Flux. The engine deploys nothing; it checks the result.' },
  { value: 'manual', label: 'I deploy it myself', hint: 'You apply the manifests on the target. The engine deploys nothing; it checks the result.' },
];
const STATE: Record<string, string> = { Open: 'in progress', Completed: 'completed', RolledBack: 'rolled back', Abandoned: 'abandoned' };
const RUN: Record<string, string> = { capture: 'Capture the objects', frozen: 'Check that it is stopped', bringup: 'Bring up on the target', check: 'Check the target' };
interface Ask { title: string; text: string; yes: string; work: () => Promise<unknown> }

/** After a completed cutover, beginning another one is kept out of the way. */
function Again({ closed, children }: { closed: boolean; children: ReactNode }) {
  return closed ? <details><summary>Cut over this group again</summary>{children}</details> : <>{children}</>;
}

/**
 * Cutover of a group: the real move, as one sequence. Each step is run, and reports, where it is
 * listed; steps that change something ask first. The engine stops nothing on the source and
 * switches no traffic.
 */
export function GroupCutover({ group, busy, run }: { group: AppGroup; busy: boolean; run: (work: () => Promise<unknown>, done?: () => void) => Promise<void> }) {
  const [source, setSource] = useState<'velero' | 'gitops' | 'manual'>('velero');
  const [ask, setAsk] = useState<Ask>();
  const c = group.cutover ?? null, open = c?.state === 'Open';
  const last = group.lastAction ?? null, running = last?.state === 'Running';
  const post = (path: string, body?: object) => api(`/api/groups/${group.id}${path}`, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
  const step = (key: string) => c?.steps.find(s => s.key === key);
  const idle = !busy && !running;
  // The volumes move by the method that was decided for them; a group has one way when they all agree.
  const methods = [...new Set((group.volumes?.items ?? []).map(v => v.method))];
  const move = methods.length === 1 && methods[0] === 'velero-kopia' ? { label: 'Move the volumes with Velero', path: '/velero', text: 'One Velero backup of every claim in the group\'s namespaces on the source, moved to S3, and one restore of the claims on the target. This takes minutes per volume.' }
    : methods.length === 1 && methods[0] === 'rsync-copy' ? { label: 'Run the final copy', path: '/copies/final', text: 'The final copy of every prepared volume of the group. Files on the target that are no longer on the source are deleted there.' } : null;
  // What the last action says belongs to the step that started it.
  const mine = (key: string) => last && (last.kind === `cutover-${key}` || (key === 'data' && (last.kind === 'velero' || last.kind === 'final'))) ? last : null;
  const confirmed = () => { const a = ask; setAsk(undefined); if (a) void run(a.work); };

  return (
    <section aria-label="Cutover">
      <h3>Cut over this group</h3>
      <p className="hint">The real move, for a group that covers whole namespaces. You stop the application on the source and switch traffic; the engine checks, moves and brings up, and changes nothing on the source apart from Velero backups.</p>
      {c && !open && <p>Last cutover: {STATE[c.state] ?? c.state}{c.closedAt ? ` · ${new Date(c.closedAt).toLocaleString()}` : ''}</p>}
      {c && !open && c.rollback.length > 0 && (
        <details>
          <summary>Rollback commands of the last cutover, for reference</summary>
          <p className="hint">The engine runs none of these. They remove what runs on the target; Services, ConfigMaps, Secrets and volumes stay there. Whatever was written on the target since it came up is not on the source.</p>
          <pre className="mono">{c.rollback.join('\n')}</pre>
        </details>
      )}
      {!open && (
        <Again closed={c?.state === 'Completed'}>
          <fieldset><legend>How the application gets onto the target</legend>
            {SOURCES.map(s => <label key={s.value} className="check"><input type="radio" name="cutover-source" checked={source === s.value} onChange={() => setSource(s.value)} /> {s.label} <span className="hint">{s.hint}</span></label>)}
          </fieldset>
          <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => void run(() => post('/cutover', { source }))}>Begin cutover</button></div>
        </Again>
      )}
      {c && open && (
        <>
          {c.problem && <div className="alert warn" role="status">{c.problem}</div>}
          <ol className="findings">
            {c.steps.map(s => {
              const act = mine(s.key), isNext = s.status === 'ready';
              const again = s.status === 'done' && (s.key === 'frozen' || s.key === 'check');
              return (
                <li key={s.key}>
                  <strong>{s.title}</strong> <span className={`badge ${s.status === 'done' ? 'ok' : ''}`}>{s.status === 'done' ? 'done' : s.status === 'not-needed' ? 'not needed' : isNext ? 'next' : 'waiting'}</span>
                  {s.at && <span className="hint"> {new Date(s.at).toLocaleString()}</span>}
                  <p className="hint">{s.status !== 'done' && s.blocked && !(s.key === 'data' && move && step('frozen')?.status === 'done') ? s.blocked : s.detail}</p>
                  {act?.state === 'Running' && <p role="status">Running… {act.note}</p>}
                  {act && (act.state === 'Refused' || act.state === 'Failed') && s.status !== 'done' && <div className="alert warn" role="status">{act.state === 'Refused' ? 'Refused, nothing was changed: ' : 'Failed: '}{act.note}</div>}
                  {s.key === 'frozen' && s.status !== 'done' && (c.stop?.length ?? 0) > 0 && (
                    <details open={isNext}>
                      <summary>Commands to stop it on the source</summary>
                      <p className="hint">You run these; the engine does not. Stop a workload that an operator manages through its operator instead, or it is started again.</p>
                      <pre className="mono">{(c.stop ?? []).join('\n')}</pre>
                    </details>
                  )}
                  {s.key === 'bringup' && isNext && c.source !== 'velero' && (
                    <p className="hint">Deploy from your own manifests or Git, not from a plain <span className="mono">kubectl get -o yaml</span> of the source: that carries the source's resourceVersion, uid and cluster IP, and an apply over an existing object is refused. Secrets and ConfigMaps are yours to carry; the engine never reads them.</p>
                  )}
                  {RUN[s.key] && (isNext || again) && !(s.key === 'bringup' && c.source !== 'velero') && (
                    <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => void run(() => post(`/cutover/${s.key}`))}>{again ? `${RUN[s.key]} again` : RUN[s.key]}</button></div>
                  )}
                  {s.key === 'data' && s.status === 'blocked' && step('frozen')?.status === 'done' && (move
                    ? <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => setAsk({ title: move.label, text: `${move.text} The engine checked that the application is stopped on the source; it must stay stopped.`, yes: move.label, work: () => post(move.path, { confirmGroup: group.name, writersStopped: true }) })}>{move.label}</button></div>
                    : <p className="hint">The volumes of this group are decided for different methods. Move them from the copy and Velero blocks of this group, then come back here.</p>)}
                  {s.key === 'bringup' && isNext && c.source !== 'velero' && (
                    <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => setAsk({ title: 'The application is deployed on the target', text: 'Say this once you have synced or applied the application on the target. The engine then checks that it is ready there.', yes: 'I deployed it on the target', work: () => post('/cutover/deployed', { confirmGroup: group.name }) })}>I deployed it on the target</button></div>
                  )}
                  {s.key === 'complete' && isNext && (
                    <div className="actions"><button className="btn" type="button" disabled={!idle} onClick={() => setAsk({ title: 'Complete the cutover', text: 'Say this once DNS or the load balancer points at the target and traffic goes there. The cutover is then closed.', yes: 'Traffic goes to the target: complete', work: () => post('/cutover/complete', { confirmGroup: group.name, trafficSwitched: true }) })}>Complete the cutover</button></div>
                  )}
                  {s.key === 'check' && s.status === 'done' && c.addresses.length > 0 && (
                    <>
                      <p>Where traffic can go on the target:</p>
                      <ul className="plain">{c.addresses.map((a, i) => <li key={i}><span className="mono">{a.namespace}/{a.kind}/{a.name}</span> <span className="hint">{[a.hosts.join(', '), a.addresses.join(', ') || (a.internal ? `${a.internal}: inside the cluster only` : 'no address yet'), a.ports.length ? `ports ${a.ports.join(', ')}` : ''].filter(Boolean).join(' · ')}</span></li>)}</ul>
                    </>
                  )}
                </li>
              );
            })}
          </ol>
          {running && !c.steps.some(s => mine(s.key)) && <p className="hint">Another action for this group is running; the steps wait for it.</p>}
          {c.rollback.length > 0 ? (
            <details>
              <summary>Roll back</summary>
              <p className="hint">The engine does not delete anything on the target or start anything on the source. Run these yourself, in this order. They remove what runs; Services, ConfigMaps, Secrets and the volumes restored on the target stay there until you delete them. Whatever was written on the target since it came up is not on the source.</p>
              <pre className="mono">{c.rollback.join('\n')}</pre>
              <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => setAsk({ title: 'Record the rollback', text: 'Say this once you have removed the application from the target and started it on the source again. The cutover is then closed as rolled back.', yes: 'I rolled it back', work: () => post('/cutover/rollback', { confirmGroup: group.name, sourceRestarted: true }) })}>Record the rollback</button></div>
            </details>
          ) : (
            <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => setAsk({ title: 'Abandon this cutover', text: 'Nothing was restored on the target, so there is nothing to undo there. A captured backup stays in Velero until it expires.', yes: 'Abandon it', work: () => post('/cutover/abandon', { confirmGroup: group.name }) })}>Abandon this cutover</button></div>
          )}
          {ask && (
            <div className="alert stack info" role="alertdialog" aria-label={ask.title}>
              <p><strong>{ask.title}</strong> for group {group.name}</p>
              <p>{ask.text}</p>
              <div className="actions"><button className="btn" type="button" onClick={confirmed}>{ask.yes}</button> <button className="btn outline" type="button" onClick={() => setAsk(undefined)}>Cancel</button></div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
