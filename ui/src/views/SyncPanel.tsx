import { useState } from 'react';
import { api, type AppGroup, type CopyRunning, type GroupSync, type PassRecord } from '../api';
import { More } from './parts';

const INTERVALS = [{ v: 5, t: 'every 5 minutes' }, { v: 15, t: 'every 15 minutes' }, { v: 30, t: 'every 30 minutes' }, { v: 60, t: 'every hour' }, { v: 240, t: 'every 4 hours' }, { v: 1440, t: 'once a day' }];

/** How far the target is behind the source, in words. */
export function behind(asOf: string | null, now = Date.now()): string {
  if (!asOf) return 'no pass yet';
  const m = Math.max(0, Math.floor((now - Date.parse(asOf)) / 60_000));
  if (m < 1) return 'less than a minute behind';
  if (m < 60) return `${m} min behind`;
  if (m < 48 * 60) return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min behind`;
  return `${Math.floor(m / 1440)} days behind`;
}
const took = (s: number | null) => s === null ? '' : s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;
const size = (b: number) => b >= 1e9 ? `${(b / 1e9).toFixed(b >= 1e10 ? 0 : 1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`;

/** How far a running copy is, in words: what its log reports, and always since when it runs. */
export function progressLine(r: CopyRunning, now = Date.now()): string {
  const since = `running for ${took(Math.max(0, (now - Date.parse(r.startedAt)) / 1000))}`, p = r.progress;
  if (!p) return since;
  return [`${p.percent}%`, p.bytes !== undefined && p.total ? `${size(p.bytes)} of ${size(p.total)}` : '', p.bytesPerSecond ? `${size(p.bytesPerSecond)}/s` : '', p.secondsLeft !== undefined && p.percent < 100 ? `about ${took(p.secondsLeft)} left` : '', since].filter(Boolean).join(' · ');
}

/** Where the copy's Pods run, once the copy tool has said so. */
export function nodesLine(r: { nodes?: { source?: string; target?: string } }): string {
  const n = r.nodes ?? {};
  return [n.target ? `receiving on target node ${n.target}` : '', n.source ? `sending from source node ${n.source}` : ''].filter(Boolean).join(' · ');
}

/** What is said when a pass runs far below the speed of the last one. */
export function slowLine(r: CopyRunning): string | null {
  if (!r.slow) return null;
  return `This pass is averaging ${size(r.slow.bytesPerSecond)}/s; the last one that finished averaged ${size(r.slow.usualBytesPerSecond)}/s.${r.nodes?.target ? ` Its receiving Pod is on target node ${r.nodes.target}: if that node is the cause, keep the copy off it below.` : ''} The copy itself is not at fault: nothing is lost by letting it finish.`;
}

const speed = (p: PassRecord) => p.bytes && p.seconds ? `${size(p.bytes / p.seconds)}/s` : '';
const PASS_WORD: Record<string, string> = { Passed: 'finished', Failed: 'failed', Refused: 'refused' };

/** Names typed into the field for nodes to keep off: commas or spaces between them. */
export const nodeList = (text: string) => [...new Set(text.split(/[\s,]+/).map(n => n.trim()).filter(Boolean))];
const NODE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/**
 * What the final copy will take. A pass reads every file that changed in full, so for an application
 * that writes all over its files (a database) a catch-up pass costs about as much as a full copy.
 */
export function finalCopyNote(s: GroupSync): string {
  const open = s.volumes.filter(v => v.copy !== 'Copied');
  // The longest of the last few passes, not only the last one: one quick pass does not make the next one quick.
  const longest = Math.max(0, ...open.map(v => v.typicalSeconds ?? v.seconds ?? 0)), several = open.some(v => (v.passes ?? []).filter(p => p.status === 'Passed').length > 1);
  return longest ? `Plan the downtime for the final copy at about the time ${several ? 'the longest of the last passes' : 'the last pass'} took (${took(longest)}), plus the bring-up: the final copy sends only what changed, but it reads every changed file in full, and a database changes most of its files.` : 'The final copy sends only what changed, but it reads every changed file in full: for a database, plan for about as long as a pass takes.';
}

/** The one line that says how the sync of a group stands. */
export function syncLine(s: GroupSync, now = Date.now()): string {
  if (s.held) return `Waiting. ${s.held}`;
  if (s.state === 'Paused') return s.note ? `Paused by the engine: ${s.note}` : 'Paused.';
  if (s.volumes.some(v => v.stuck)) return 'On, but at least one volume needs you: see below.';
  return s.asOf ? `On. The target is ${behind(s.asOf, now)}.` : 'On. The first pass is still to finish; it copies everything and takes the longest.';
}

/**
 * Keeping a group's direct-copy volumes in sync while the application runs, so that only the last
 * changes are copied when it is stopped for the switch.
 */
export function SyncPanel({ group, busy, run }: { group: AppGroup; busy: boolean; run: (work: () => Promise<unknown>, done?: () => void) => Promise<void> }) {
  const [every, setEvery] = useState(15);
  const [mode, setMode] = useState<'relax' | 'root' | 'nonRoot'>('relax');
  // Target nodes to keep the copy off: typed before the sync starts, or changed while it is on.
  const [avoid, setAvoid] = useState<string>();
  const s = group.sync ?? null, name = new Map(group.volumes.items.map(v => [v.id, `${v.namespace}/${v.name}`])), running = new Map(group.volumes.items.map(v => [v.id, v.running ?? null]));
  const post = (path: string, body: object = {}) => () => api(`/api/groups/${group.id}/sync${path}`, { method: 'POST', body: JSON.stringify(body) });
  const moved = s ? s.volumes.length > 0 && s.volumes.every(v => v.copy === 'Copied') : false;
  const kept = s?.avoidTargetNodes ?? [], typed = nodeList(avoid ?? kept.join(', ')), badNodes = typed.filter(n => !NODE.test(n));
  const slow = s ? s.volumes.map(v => ({ v, line: v.running && running.get(v.claimId) ? slowLine(running.get(v.claimId)!) : null })).filter(x => x.line) : [];
  const history = s ? s.volumes.filter(v => (v.passes ?? []).length > 0) : [];
  return (
    <section aria-label="Keep in sync">
      <h3>Keep the target in sync</h3>
      {!s ? (
        <>
          <p className="hint">Copies every volume of this group to the target now, then again on a schedule, while the application keeps running. At the switch you stop the application and the final copy brings the target up to date. Nothing changes on the source.</p>
          <label htmlFor="sync-every">Copy again</label>
          <select id="sync-every" value={every} onChange={e => setEvery(Number(e.target.value))}>{INTERVALS.map(i => <option key={i.v} value={i.v}>{i.t}</option>)}</select>
          <label htmlFor="sync-mode">How the copy Pods run in a sync</label>
          <select id="sync-mode" value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
            <option value="relax">As root, relax Pod Security for each pass and put it back</option>
            <option value="root">As root (the namespaces already allow it)</option>
            <option value="nonRoot">Without root (ownership not preserved; owner-only files not copied)</option>
          </select>
          <More title="Keep the copy off some target nodes">
            <label htmlFor="sync-avoid">Target nodes the receiving copy Pod must not run on</label>
            <input id="sync-avoid" value={avoid ?? ''} placeholder="node names, as kubectl get nodes shows them" onChange={e => setAvoid(e.target.value)} />
            <p className="hint">For a node you know is unhealthy or busy. Leave empty to let the cluster choose. It can be changed while the sync is on.</p>
            {badNodes.length > 0 && <p className="text-danger" role="alert">Not a node name: {badNodes.join(', ')}</p>}
          </More>
          <div className="actions"><button className="btn" type="button" disabled={busy || badNodes.length > 0} onClick={() => void run(post('', { intervalMinutes: every, nonRoot: mode === 'nonRoot', relaxPodSecurity: mode === 'relax', ...(typed.length ? { avoidTargetNodes: typed } : {}) }), () => setAvoid(undefined))}>Start syncing</button><span className="hint">Creates the copies and starts the first pass. It changes nothing on the source apart from temporary copy Pods{mode === 'relax' ? ' and the Pod Security label, which is put back after each pass' : ''}.</span></div>
        </>
      ) : (
        <>
          <p role="status"><strong>{moved ? 'Finished: every volume has had its final copy.' : syncLine(s)}</strong></p>
          {!moved && <p className="hint">{INTERVALS.find(i => i.v === s.intervalMinutes)?.t.replace(/^./, c => c.toUpperCase()) ?? `Every ${s.intervalMinutes} minutes`}. A live copy is not consistent on its own: the final copy, with the application stopped, is what makes the target usable. When you are ready, begin the cutover. {finalCopyNote(s)}</p>}
          <table className="passes">
            <thead><tr><th>Volume</th><th>Target is</th><th>Last pass took</th><th>Next</th></tr></thead>
            <tbody>{s.volumes.map(v => (
              <tr key={v.claimId}>
                <td className="mono">{name.get(v.claimId) ?? v.claimId}</td>
                <td>{v.copy === 'Copied' ? 'moved' : behind(v.asOf)}{v.problem && <div className="text-danger">{v.stuck ? `Stopped after ${v.failures} failed passes: ` : `${v.failures} failed pass${v.failures === 1 ? '' : 'es'}: `}{v.problem}</div>}</td>
                <td>{took(v.seconds)}</td>
                <td>{v.running ? <>copying now{running.get(v.claimId) ? <div className="hint" role="status">{progressLine(running.get(v.claimId)!)}{nodesLine(running.get(v.claimId)!) && <div>{nodesLine(running.get(v.claimId)!)}</div>}</div> : null}</> : v.copy === null ? 'copy discarded' : v.copy === 'Finalizing' ? 'final copy' : v.copy === 'Copied' ? '' : s.state === 'On' && !s.held && v.nextAt ? new Date(v.nextAt).toLocaleTimeString() : v.stuck ? 'waits for you' : ''}</td>
              </tr>))}</tbody>
          </table>
          {slow.map(x => <div key={x.v.claimId} className="alert stack warn" role="status"><p><strong>{name.get(x.v.claimId) ?? x.v.claimId} is copying slowly.</strong> {x.line}</p></div>)}
          {history.length > 0 && (
            <More title="Earlier passes">
              <p className="hint">The last passes of each volume, newest first: how long each took, how much rsync went through and at what speed, and the nodes its Pods ran on. A pass that is much slower than the others on one node points at that node.</p>
              <table className="passes history">
                <thead><tr><th>Volume</th><th>Started</th><th>Result</th><th>Took</th><th>Amount</th><th>Speed</th><th>Target node</th><th>Source node</th></tr></thead>
                <tbody>{history.flatMap(v => (v.passes ?? []).map((p, i) => (
                  <tr key={`${v.claimId}/${p.startedAt}`}>
                    <td className="mono">{i === 0 ? name.get(v.claimId) ?? v.claimId : ''}</td>
                    <td>{new Date(p.startedAt).toLocaleString()}</td><td>{PASS_WORD[p.status] ?? p.status}</td><td>{took(p.seconds)}</td>
                    <td>{p.bytes ? size(p.bytes) : ''}</td><td>{speed(p)}</td><td className="mono">{p.targetNode ?? ''}</td><td className="mono">{p.sourceNode ?? ''}</td>
                  </tr>)))}</tbody>
              </table>
            </More>
          )}
          {!moved && (
            <More title={kept.length ? `Keeping the copy off ${kept.length} target node${kept.length === 1 ? '' : 's'}` : 'Keep the copy off some target nodes'} open={slow.length > 0}>
              <label htmlFor="sync-avoid">Target nodes the receiving copy Pod must not run on</label>
              <input id="sync-avoid" value={avoid ?? kept.join(', ')} placeholder="node names, as kubectl get nodes shows them" onChange={e => setAvoid(e.target.value)} />
              <p className="hint">For a node you know is unhealthy or busy. It applies from the next pass, and to the final copy; a pass that is running stays where it is. Empty lets the cluster choose again.</p>
              {badNodes.length > 0 && <p className="text-danger" role="alert">Not a node name: {badNodes.join(', ')}</p>}
              <div className="actions"><button className="btn outline" type="button" disabled={busy || badNodes.length > 0 || typed.join(',') === kept.join(',')} onClick={() => void run(post('/placement', { avoidTargetNodes: typed }), () => setAvoid(undefined))}>Save</button></div>
            </More>
          )}
          <div className="actions">
            {!moved && !s.held && <button className="btn outline" type="button" disabled={busy} onClick={() => void run(post('/resume'))}>{s.state === 'Paused' ? 'Resume' : 'Sync now'}</button>}{' '}
            {!moved && s.state === 'On' && <button className="btn outline" type="button" disabled={busy} onClick={() => void run(post('/pause'))}>Pause</button>}{' '}
            <button className="btn outline" type="button" disabled={busy} title="What was copied stays on the target; nothing is deleted" onClick={() => void run(post('/stop'))}>Stop syncing</button>
          </div>
        </>
      )}
    </section>
  );
}
