import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type VolumeCopy as Copy, type VolumePlan } from '../api';
import { formatTime } from '../time';

const STATE_LABEL: Record<string, string> = {
  Ready: 'Not started', Seeding: 'Copying (application running)', Seeded: 'First copy done', SeedFailed: 'Copy failed',
  Finalizing: 'Final copy running', Verifying: 'Comparing source and target', Copied: 'Copied', FinalFailed: 'Final copy failed', Discarded: 'Discarded',
};
const BUSY = ['Seeding', 'Finalizing', 'Verifying'];

function Verification({ copy }: { copy: Copy }) {
  const v = copy.verification;
  if (!v) return <p className="hint">Not compared since the last copy: the copy itself does not prove the data is identical.</p>;
  const size = v.source?.files !== undefined ? ` · ${v.source.files} files, ${v.source.bytes ?? '?'} bytes on the source; ${v.target?.files ?? '?'} files, ${v.target?.bytes ?? '?'} bytes on the target` : '';
  return v.status === 'Passed'
    ? <p><span className="badge method-fcd-adoption">Contents match</span> <span className="hint">{formatTime(v.at)}{size}{v.ownershipMatches === null || v.ownershipMatches === undefined ? ' · owners and modes not compared (copy without root)' : v.ownershipMatches ? ' · owners and modes match' : ''}{v.warning ? ` · ${v.warning}` : ''}</span></p>
    : <div className="alert warn" role="status">Comparison {formatTime(v.at)}: {v.reason ?? 'the comparison failed.'}</div>;
}

/**
 * Runs the direct copy (pv-migrate) for one claim: a first copy while the application runs, then a
 * confirmed final copy once it is stopped. Shown when the recorded decision is a direct copy.
 */
export function VolumeCopy({ projectId, row }: { projectId: string; row: VolumePlan }) {
  const [copy, setCopy] = useState<Copy | null>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'root' | 'relax' | 'nonRoot'>('root');
  const [strategy, setStrategy] = useState('loadbalancer');
  const [confirm, setConfirm] = useState('');
  const [stopped, setStopped] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async (id?: string) => {
    try {
      let cid = id;
      if (!cid) {
        const list = await api<{ items: Copy[] }>(`/api/projects/${projectId}/copies`);
        const mine = list.items.filter(c => c.claimId === row.id);
        cid = (mine.find(c => c.state !== 'Copied') ?? mine[0])?.id;
      }
      const c = cid ? await api<Copy>(`/api/copies/${cid}`) : null;
      if (alive.current) { setCopy(c); setError(undefined); }
    } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : 'Could not load the copy.'); }
  }, [projectId, row.id]);
  useEffect(() => { void load(); }, [load]);
  // While a copy runs, follow it.
  const running = !!copy && BUSY.includes(copy.state);
  const copyId = copy?.id;
  useEffect(() => {
    if (!running || !copyId) return;
    const t = setInterval(() => { void load(copyId); }, 3000);
    return () => clearInterval(t);
  }, [running, copyId, load]);

  const act = async (path: string, body?: unknown) => {
    setBusy(true); setError(undefined);
    try { const c = await api<Copy>(path, { method: 'POST', body: JSON.stringify(body ?? {}) }); setCopy(c); setConfirm(''); setStopped(false); }
    catch (e) { setError(e instanceof Error ? e.message : 'The request failed.'); }
    finally { setBusy(false); }
  };

  if (copy === undefined && !error) return null;
  const target = `${row.namespace}/${row.name}`;
  const can = (a: string) => !!copy && copy.actions.includes(a) && !busy;
  const missing = copy?.logins.filter(l => !l.present) ?? [];
  return (
    <section aria-label="Copy">
      <h3>Copy</h3>
      {error && <div className="alert error" role="alert">{error}</div>}
      {!copy || copy.state === 'Copied' || copy.state === 'Discarded' ? (
        <>
          {copy?.state === 'Copied' && (
            <>
              <p><span className="badge method-fcd-adoption">Copied</span> <span className="hint">{formatTime(copy.updatedAt)}</span></p>
              <Verification copy={copy} />
              <div className="actions"><button className="btn" type="button" disabled={busy || !copy.actions.includes('verify')} onClick={() => void act(`/api/copies/${copy.id}/verify`)}>Compare source and target</button><span className="hint">Reads every file on both sides (read-only). Do it before starting the application on the target.</span></div>
              <h3>Another copy</h3>
            </>
          )}
          <p className="hint">Copies the files to a claim of the same name on the target with pv-migrate (rsync over SSH, pushed from the source). The source claim is mounted read-only and never changed.</p>
          <fieldset>
            <legend>How the copy Pods run</legend>
            <label className="check"><input type="radio" name="copy-mode" checked={mode === 'root'} onChange={() => setMode('root')} /> As root. Keeps ownership and modes; the namespaces must already allow it (Pod Security baseline or privileged)</label>
            <label className="check"><input type="radio" name="copy-mode" checked={mode === 'relax'} onChange={() => setMode('relax')} /> As root, and relax Pod Security for the copy. The engine relaxes both namespaces (source and target) while each copy runs, restricted to baseline, or to privileged where no level is set, then puts back what was there. During that time root Pods can be started in them. The data logins must be created with --allow-pod-security</label>
            <label className="check"><input type="radio" name="copy-mode" checked={mode === 'nonRoot'} onChange={() => setMode('nonRoot')} /> Without root. Nothing is relaxed, but ownership and modes are not preserved, and files only their owner can read are not copied</label>
          </fieldset>
          <label htmlFor="copy-strategy">How the source reaches the target</label>
          <select id="copy-strategy" value={strategy} onChange={e => setStrategy(e.target.value)}>
            <option value="loadbalancer">Load balancer on the target (recommended)</option>
            <option value="nodeport">Node port on the target</option>
          </select>
          <div className="actions"><button className="btn" type="button" disabled={busy} onClick={() => void act(`/api/projects/${projectId}/copies`, { claimId: row.id, nonRoot: mode === 'nonRoot', relaxPodSecurity: mode === 'relax', strategy })}>{copy?.state === 'Copied' ? 'Prepare another copy' : 'Prepare copy'}</button></div>
        </>
      ) : (
        <>
          <p><span className={`badge ${copy.state.endsWith('Failed') ? 'method-velero-kopia' : ''}`}>{STATE_LABEL[copy.state] ?? copy.state}</span> <span className="hint">to class {copy.targetClass}{copy.options.nonRoot ? ' · without root' : copy.options.relaxPodSecurity ? ' · as root, Pod Security relaxed for the copy' : ' · as root'} · {copy.options.strategy === 'nodeport' ? 'node port' : 'load balancer'}{copy.seededAt ? ` · last first copy ${formatTime(copy.seededAt)}` : ''}</span></p>
          {copy.detail && <div className="alert warn" role="status">{copy.detail}</div>}
          {missing.length > 0 && (
            <div className="alert warn">
              <p>Create the data login{missing.length > 1 ? 's' : ''} and add {missing.length > 1 ? 'them' : 'it'} to the engine's kubeconfig:</p>
              <ul className="plain">{missing.map(l => <li key={l.side}><code>{l.command}</code></li>)}</ul>
            </div>
          )}
          {!running && copy.seededAt && <Verification copy={copy} />}
          {!running && (
            <>
              <div className="actions">
                <button className="btn" type="button" disabled={!can('seed') || missing.length > 0} onClick={() => void act(`/api/copies/${copy.id}/seed`)}>{copy.seededAt ? 'Copy changes again' : 'Copy now'}</button>
                <span className="hint">The application can keep running. Repeat it to shorten the final copy.</span>
              </div>
              <h3>Final copy</h3>
              <p className="hint">Scale the application to zero on the source first and wait for its Pods to end. The final copy refuses to run while any Pod uses the claim.</p>
              <label htmlFor="copy-confirm">Type {target} to confirm</label>
              <input id="copy-confirm" value={confirm} onChange={e => setConfirm(e.target.value)} autoComplete="off" />
              <label className="check"><input type="checkbox" checked={stopped} onChange={e => setStopped(e.target.checked)} /> The application is stopped on the source and will not be started there again</label>
              <div className="actions">
                <button className="btn" type="button" disabled={!can('final') || missing.length > 0 || confirm !== target || !stopped} onClick={() => void act(`/api/copies/${copy.id}/final`, { confirmTarget: confirm, writersStopped: stopped })}>Run final copy</button>
                <button className="btn outline" type="button" disabled={!can('verify') || missing.length > 0} title="Needs the application stopped on the source" onClick={() => void act(`/api/copies/${copy.id}/verify`)}>Compare source and target</button>
                <button className="btn outline" type="button" disabled={!can('discard')} onClick={() => { if (window.confirm('Discard this copy record? Nothing is deleted on either cluster; a claim already created on the target stays.')) void act(`/api/copies/${copy.id}/discard`); }}>Discard</button>
              </div>
            </>
          )}
          {copy.history.length > 0 && (
            <details open={running}>
              <summary>Attempts ({copy.history.length})</summary>
              <ul className="plain">{copy.history.map(h => (
                <li key={h.n} className="hint">#{h.n} {h.phase === 'seed' ? 'copy' : h.phase === 'verify' ? 'comparison' : 'final copy'} · {h.status}{h.seconds !== null ? ` · ${h.seconds} s` : ''} · {formatTime(h.startedAt)}{h.targetCreated ? ' · created the target claim' : ''}{h.phase === 'final' && h.status === 'Passed' ? (h.deletedExtraneous ? ' · removed target files that no longer exist on the source' : ' · files that exist only on the target were kept') : ''}{h.reason ? ` · ${h.reason}` : ''}
                  {(h.podSecurity ?? []).map((p, i) => <div key={i} className={p.restored ? undefined : 'text-danger'}>Pod Security on {p.namespace} ({p.side}): {p.from ?? 'no level'} → {p.to} for the copy, {p.restored ? 'put back' : `NOT put back. ${p.note ?? ''}`}</div>)}
                  {(h.checks ?? []).length > 0 && <ul className="plain">{(h.checks ?? []).map((c, i) => <li key={i}>{c.ok ? '✓' : '✗'} {c.name}{c.detail ? `: ${c.detail}` : ''}</li>)}</ul>}</li>
              ))}</ul>
              {copy.log.length > 0 && <pre className="code" aria-label="Copy log">{copy.log.join('\n')}</pre>}
            </details>
          )}
        </>
      )}
    </section>
  );
}
