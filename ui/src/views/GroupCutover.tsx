import { useState } from 'react';
import { api, type AppGroup } from '../api';

const SOURCES: { value: 'velero' | 'gitops' | 'manual'; label: string; hint: string }[] = [
  { value: 'velero', label: 'Velero restores the objects', hint: 'The engine backs up the namespaces\' objects while the application runs and restores them on the target after the data. Secrets and configuration go through your S3 bucket, never through the engine.' },
  { value: 'gitops', label: 'GitOps deploys it', hint: 'You sync the application to the target with Argo CD or Flux. The engine deploys nothing; it checks the result.' },
  { value: 'manual', label: 'I deploy it myself', hint: 'You apply the manifests on the target. The engine deploys nothing; it checks the result.' },
];
const STATE: Record<string, string> = { Open: 'in progress', Completed: 'completed', RolledBack: 'rolled back', Abandoned: 'abandoned' };
const RUN: Record<string, string> = { capture: 'Capture the objects', frozen: 'Check that it is stopped', bringup: 'Bring up on the target', check: 'Check the target' };

/**
 * Cutover of a group: the real move. Steps are taken in order; the engine stops nothing on the source
 * and switches no traffic.
 */
export function GroupCutover({ group, busy, run }: { group: AppGroup; busy: boolean; run: (work: () => Promise<unknown>, done?: () => void) => Promise<void> }) {
  const [source, setSource] = useState<'velero' | 'gitops' | 'manual'>('velero');
  const [confirm, setConfirm] = useState('');
  const [switched, setSwitched] = useState(false);
  const [restarted, setRestarted] = useState(false);
  const c = group.cutover ?? null, open = c?.state === 'Open';
  const running = group.lastAction?.state === 'Running';
  const post = (path: string, body?: object) => api(`/api/groups/${group.id}/cutover${path}`, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
  const reset = () => { setConfirm(''); setSwitched(false); setRestarted(false); };
  const step = (key: string) => c?.steps.find(s => s.key === key);
  const named = confirm === group.name;
  const touched = (c?.rollback.length ?? 0) > 0;

  return (
    <section aria-label="Cutover">
      <h3>Cut over this group</h3>
      <p className="hint">The real move, for a group that covers whole namespaces. You stop the application on the source and switch traffic; the engine checks, moves and brings up, and changes nothing on the source apart from one Velero backup.</p>
      {c && !open && <p>Last cutover: {STATE[c.state] ?? c.state}{c.closedAt ? ` · ${new Date(c.closedAt).toLocaleString()}` : ''}</p>}
      {!open && (
        <>
          <fieldset><legend>How the application gets onto the target</legend>
            {SOURCES.map(s => <label key={s.value} className="check"><input type="radio" name="cutover-source" checked={source === s.value} onChange={() => setSource(s.value)} /> {s.label} <span className="hint">{s.hint}</span></label>)}
          </fieldset>
          <div className="actions"><button className="btn outline" type="button" disabled={busy || running} onClick={() => void run(() => post('', { source }), reset)}>Begin cutover</button></div>
        </>
      )}
      {c && open && (
        <>
          {c.problem && <div className="alert warn" role="status">{c.problem}</div>}
          <ol className="findings">
            {c.steps.map(s => (
              <li key={s.key}>
                <strong>{s.title}</strong> <span className={`badge ${s.status === 'done' ? 'ok' : ''}`}>{s.status === 'done' ? 'done' : s.status === 'not-needed' ? 'not needed' : s.status === 'ready' ? 'next' : 'waiting'}</span>
                {s.at && <span className="hint"> {new Date(s.at).toLocaleString()}</span>}
                <p className="hint">{s.status !== 'done' && s.blocked ? s.blocked : s.detail}</p>
                {RUN[s.key] && (s.status === 'ready' || (s.status === 'done' && (s.key === 'frozen' || s.key === 'check'))) && !(s.key === 'bringup' && c.source !== 'velero') && (
                  <div className="actions"><button className="btn outline" type="button" disabled={busy || running} onClick={() => void run(() => post(`/${s.key}`))}>{s.status === 'done' ? `${RUN[s.key]} again` : RUN[s.key]}</button></div>
                )}
              </li>
            ))}
          </ol>
          {c.addresses.length > 0 && (
            <>
              <h4>Where traffic can go on the target</h4>
              <ul className="plain">{c.addresses.map((a, i) => <li key={i}><span className="mono">{a.namespace}/{a.kind}/{a.name}</span> <span className="hint">{[a.hosts.join(', '), a.addresses.join(', ') || 'no address yet', a.ports.length ? `ports ${a.ports.join(', ')}` : ''].filter(Boolean).join(' · ')}</span></li>)}</ul>
            </>
          )}
          <label htmlFor="cutover-confirm">Type {group.name} to confirm the steps below</label>
          <input id="cutover-confirm" value={confirm} onChange={e => setConfirm(e.target.value)} autoComplete="off" />
          {c.source !== 'velero' && step('bringup')?.status === 'ready' && (
            <div className="actions"><button className="btn outline" type="button" disabled={busy || running || !named} onClick={() => void run(() => post('/deployed', { confirmGroup: confirm }))}>I deployed it on the target</button></div>
          )}
          {step('complete')?.status === 'ready' && (
            <>
              <label className="check"><input type="checkbox" checked={switched} onChange={e => setSwitched(e.target.checked)} /> Traffic now goes to the target (DNS or load balancer changed)</label>
              <div className="actions"><button className="btn" type="button" disabled={busy || running || !named || !switched} onClick={() => void run(() => post('/complete', { confirmGroup: confirm, trafficSwitched: true }), reset)}>Complete the cutover</button></div>
            </>
          )}
          {touched ? (
            <details>
              <summary>Roll back</summary>
              <p className="hint">The engine does not delete anything on the target or start anything on the source. Run these yourself, in this order; the volumes restored on the target stay there. Whatever was written on the target since it came up is not on the source.</p>
              <pre className="mono">{c.rollback.join('\n')}</pre>
              <label className="check"><input type="checkbox" checked={restarted} onChange={e => setRestarted(e.target.checked)} /> I removed the application from the target and started it on the source again</label>
              <div className="actions"><button className="btn outline" type="button" disabled={busy || running || !named || !restarted} onClick={() => void run(() => post('/rollback', { confirmGroup: confirm, sourceRestarted: true }), reset)}>Record the rollback</button></div>
            </details>
          ) : (
            <div className="actions"><button className="btn outline" type="button" disabled={busy || running || !named} onClick={() => void run(() => post('/abandon', { confirmGroup: confirm }), reset)}>Abandon this cutover</button></div>
          )}
        </>
      )}
    </section>
  );
}
