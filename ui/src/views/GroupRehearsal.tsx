import { useState } from 'react';
import { api, type AppGroup } from '../api';
import { Command, More } from './parts';

/** How long something took, the way people say it. */
export const took = (seconds: number) => seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;

/**
 * A rehearsal of the cutover, before it: the group is brought up on the target a second time, in side
 * namespaces, on a copy of the synced data and cut off from the network, while the application keeps
 * running on the source. Removing it is the operator's step; the Studio then checks that it is gone.
 */
export function GroupRehearsal({ group, busy, run }: { group: AppGroup; busy: boolean; run: (work: () => Promise<unknown>, done?: () => void) => Promise<void> }) {
  const [understood, setUnderstood] = useState(false);
  const r = group.rehearsal ?? null, open = !!r && r.state !== 'Ended';
  const last = group.lastAction ?? null, mine = !!last && last.kind.startsWith('rehearsal-'), running = last?.state === 'Running';
  const idle = !busy && !running;
  const post = (path: string, body?: object) => api(`/api/groups/${group.id}/rehearsal${path}`, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
  const sides = (r?.namespaces ?? []).join(', ');
  return (
    <section aria-label="Rehearsal" className="stage-part">
      <h3>Rehearse it first <span className="tag">optional</span> <span className="tag">no downtime</span></h3>
      {!open && (
        <>
          <p className="lead">Does the application come up on the target, and how long does that take? The Studio brings the group up a second time on the target, in namespaces of its own ({group.namespaces.map(n => `${n}-rehearsal`).join(', ')}), on a copy of the synced data and cut off from the network. The application keeps running on the source.</p>
          {r && (r.ready
            ? <p role="status"><span className="badge ok">passed</span> The last rehearsal came up{r.ready.seconds != null ? <> in <strong>{took(r.ready.seconds)}</strong></> : ''}{r.closedAt ? ` · ${new Date(r.closedAt).toLocaleString()}` : ''}. The cutover's bring-up should take about as long.</p>
            : r.nothingLeft
              ? <div className="alert warn" role="status">The last rehearsal was not started: {r.reason} Nothing was created on the target.</div>
              : <p role="status"><span className="badge warn">did not pass</span> The last rehearsal did not come up{r.closedAt ? ` · ${new Date(r.closedAt).toLocaleString()}` : ''}{r.waiting || r.reason ? `: ${r.waiting ?? r.reason}` : '.'}</p>)}
          <More title="What a rehearsal does, leaves out and needs">
          <ul className="plain hint">
            <li><strong>Not touched:</strong> the application on the source, and the group's real namespaces and volumes on the target.</li>
            <li><strong>Cut off from the network.</strong> The rehearsed application has the real configuration and Secrets, so before a single Pod starts, a NetworkPolicy lets its Pods reach each other and DNS and nothing else. This needs a network plug-in that enforces NetworkPolicies, as Antrea and Calico do.</li>
            <li><strong>Not brought along:</strong> Ingresses, HTTPProxies, Gateway and mesh routes, certificates and the source's own NetworkPolicies. What the application reaches outside its namespaces (another database, a queue, an API) will not answer, and it may say so in its logs.</li>
            <li><strong>The data</strong> is as of the last sync pass, copied while the application was running: a database runs its crash recovery when it starts, and a copy taken file by file from a running database is not guaranteed to recover. If the rehearsal fails for that reason, it says nothing about the cutover, which copies again after the application has stopped.</li>
            <li><strong>Needs:</strong> a group that covers its whole namespaces, volumes that are kept in sync, Velero on both clusters, and a VolumeSnapshotClass on the target. No volume data is uploaded to S3.</li>
          </ul>
          </More>
          <label className="check"><input type="checkbox" checked={understood} onChange={e => setUnderstood(e.target.checked)} /> A second copy of this application may start on the target, cut off from the network</label>
          <div className="actions"><button className="btn outline" type="button" disabled={!idle || !understood} onClick={() => void run(() => post('', { confirmGroup: group.name, secondCopyUnderstood: true }), () => setUnderstood(false))}>Start a rehearsal</button><span className="hint">It changes nothing on the source apart from one Velero backup of the objects, and deletes nothing anywhere.</span></div>
        </>
      )}
      {r && open && r.state === 'Starting' && <p role="status"><strong>The rehearsal is starting.</strong> {mine && last?.note ? last.note : 'Capturing the objects, copying the claims from snapshots, then bringing the application up.'} This page follows it.</p>}
      {r && open && r.state !== 'Starting' && (
        <>
          {r.state === 'Ready' && <div className="alert stack info" role="status"><p><strong>The rehearsal passed.</strong> {r.workloads ?? 'All'} workload{r.workloads === 1 ? '' : 's'} came up in {sides}{r.ready?.seconds != null ? <>, <strong>{took(r.ready.seconds)}</strong> after the restore began</> : ''}. The cutover's bring-up should take about as long.</p></div>}
          {r.state === 'NotReady' && <div className="alert stack warn" role="status"><p><strong>The rehearsal is up but not ready.</strong> {r.waiting} That is what a rehearsal is for: look at the Pods, and remember that it cannot reach anything outside its own namespaces.</p></div>}
          {r.state === 'Failed' && <div className="alert stack error" role="alert"><p><strong>The rehearsal could not be brought up.</strong> {r.reason} What was created until then is still in {sides || 'the side namespaces'}.</p></div>}
          {mine && last && (last.state === 'Refused' || last.state === 'Failed') && last.kind !== 'rehearsal-up' && <div className="alert warn" role="status">{last.note}</div>}
          {r.look.length > 0 && (<><p><strong>Look at it</strong> <span className="hint">with your own login; the Studio reads no logs.</span></p><Command text={r.look.join('\n')} label="Copy the commands to look at it" /></>)}
          {r.state === 'NotReady' && <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => void run(() => post('/check'))}>Look again</button></div>}
          <p><strong>End the rehearsal</strong> <span className="hint">Run this yourself: the Studio deletes nothing. The cutover can begin once the side namespaces are gone.</span></p>
          <Command text={r.cleanup.join('\n')} label="Copy the commands to end the rehearsal" />
          <div className="actions"><button className="btn" type="button" disabled={!idle} onClick={() => void run(() => post('/ended'))}>I removed it: check</button></div>
        </>
      )}
    </section>
  );
}
