import { useState } from 'react';
import { api, type AdoptionRunbook, type VolumePlan } from '../api';

function save(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/x-shellscript' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Zero-copy adoption, assisted: writes the runbook script for one claim. The operator runs it; the
 * engine changes nothing. Shown when the recorded decision is vSphere volume adoption.
 */
export function VolumeAdoption({ projectId, row }: { projectId: string; row: VolumePlan }) {
  const [context, setContext] = useState('');
  const [namespace, setNamespace] = useState('');
  const [snapshotClass, setSnapshotClass] = useState('');
  const [book, setBook] = useState<AdoptionRunbook>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const write = async () => {
    setBusy(true); setError(undefined);
    try {
      setBook(await api<AdoptionRunbook>(`/api/projects/${projectId}/storage/adoption`, { method: 'POST', body: JSON.stringify({
        claimId: row.id, ...(context.trim() ? { supervisorContext: context.trim() } : {}), ...(namespace.trim() ? { supervisorNamespace: namespace.trim() } : {}), ...(snapshotClass.trim() ? { snapshotClass: snapshotClass.trim() } : {}),
      }) }));
    } catch (e) { setBook(undefined); setError(e instanceof Error ? e.message : 'Could not write the runbook.'); }
    finally { setBusy(false); }
  };

  const script = book?.ok ? book.script : undefined, filename = book?.ok ? book.filename : undefined;

  return (
    <section aria-label="Zero-copy adoption">
      <h3>Adopt the disk (zero-copy)</h3>
      <p className="hint">For a VKS volume whose target cluster is in the same Supervisor namespace as the source. The Studio writes a script for this claim; you run it one stage at a time with your own kubeconfig. The Studio itself changes nothing on any cluster. One stage of the script deletes the source claim, after a Supervisor snapshot protects the disk.</p>
      <label htmlFor="adopt-context">Supervisor context (optional)</label>
      <input id="adopt-context" value={context} onChange={e => setContext(e.target.value)} autoComplete="off" />
      <div className="hint">The kubeconfig context of the Supervisor on the machine where you will run the script. You can also set it when you run it.</div>
      <label htmlFor="adopt-namespace">Supervisor namespace of both clusters (optional)</label>
      <input id="adopt-namespace" value={namespace} onChange={e => setNamespace(e.target.value)} autoComplete="off" />
      <label htmlFor="adopt-class">Supervisor snapshot class (optional)</label>
      <input id="adopt-class" value={snapshotClass} onChange={e => setSnapshotClass(e.target.value)} placeholder="volumesnapshotclass-delete" autoComplete="off" />
      <div className="actions"><button className="btn outline" type="button" disabled={busy} onClick={() => void write()}>{busy ? 'Writing…' : 'Write the runbook'}</button></div>
      {error && <div className="alert error" role="alert">{error}</div>}
      {book && !book.ok && (
        <div className="alert stack warn" role="status"><p>No runbook for this claim:</p><ul className="plain">{book.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul></div>
      )}
      {book && script && filename && (
        <>
          {book.facts && <p className="hint">Claim {book.facts.namespace}/{book.facts.claim} · PersistentVolume {book.facts.volume} · Supervisor claim {book.facts.supervisorClaim} · {book.facts.size} · {book.facts.fsType}</p>}
          <div className="alert stack warn"><ul className="plain">{(book.cautions ?? []).map((c, i) => <li key={i}>{c}</li>)}</ul></div>
          <div className="actions"><button className="btn" type="button" onClick={() => save(filename, script)}>Download {filename}</button></div>
          <ol className="findings">{(book.stages ?? []).map(s => <li key={s.stage}><strong>{s.title}</strong><div><code>{s.command}</code></div><p className="hint">{s.detail}</p></li>)}</ol>
          <p className="hint"><a href={book.reference} target="_blank" rel="noreferrer noopener">Validated procedure this script follows</a></p>
        </>
      )}
    </section>
  );
}
