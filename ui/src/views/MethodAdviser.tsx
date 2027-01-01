import { useEffect, useState } from 'react';
import { api } from '../api';

export interface Way { method: string; label: string; fits: number; fitsAll: boolean; aheadMinutes: number | null; downtimeMinutes: number | null; downtimePlus?: string; passes: number; notes: string[] }
export interface Ways { copyMiBps: number; parallel: number; volumes: number; gib: number | null; methods: Way[]; shortestDowntime: string | null; leastCopying: string | null; decided: Record<string, number>; targetClasses?: { name: string; default: boolean }[]; decidedClasses?: string[]; workloads?: WorkloadWay[] }
export interface WorkloadWay { workload: string; volumes: number; gib: number | null; way: string; decided: boolean; downtime: string; why: string; less: string | null }
const WAY: Record<string, string> = { redeploy: 'Deploy again', 'rsync-copy': 'Keep in sync, then switch', 'velero-kopia': 'Velero with S3', 'fcd-adoption': 'Zero-copy adoption', 'vmotion-adoption': 'vMotion, then adoption', 'app-replication': 'Application replication', mixed: 'Several methods' };
/** The methods the Studio runs for a whole group. The others are decided per volume, on the project's Volumes tab. */
const RUNS = [{ method: 'rsync-copy', label: 'Keep in sync, then switch (direct copy)' }, { method: 'velero-kopia', label: 'Velero with S3' }];

export const span = (minutes: number | null) => minutes === null ? 'unknown' : minutes < 1 ? 'none' : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;

/** The method most of the group's volumes were decided for, when it stops the application much longer than another that fits. */
export function slowerChoice(w: Ways): { chosen: Way; better: Way } | null {
  const top = Object.entries(w.decided).sort((a, b) => b[1] - a[1])[0]?.[0];
  const chosen = w.methods.find(m => m.method === top), better = w.methods.find(m => m.method === w.shortestDowntime);
  if (!chosen || !better || chosen === better || chosen.downtimeMinutes === null || better.downtimeMinutes === null) return null;
  return chosen.downtimeMinutes >= better.downtimeMinutes * 3 && chosen.downtimeMinutes - better.downtimeMinutes >= 20 ? { chosen, better } : null;
}

/**
 * Ways to move this group's volumes, side by side: how long the copying takes and how much of it
 * falls inside the downtime. Planning figures from sizes and an assumed throughput; nothing is run.
 */
export function MethodAdviser({ groupId, refresh, onDecided, collapsed, measuredSeconds }: { groupId: string; /** How long the last pass of this group's sync took, once one has run. */ measuredSeconds?: number | null; refresh?: string; /** The choice is made: the comparison is folded away until it is asked for. */ collapsed?: boolean; /** Called once a decision is saved. */ onDecided?: () => void }) {
  const [rate, setRate] = useState('100');
  const [ways, setWays] = useState<Ways>();
  const [method, setMethod] = useState('');
  const [cls, setCls] = useState('');
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  const [stamp, setStamp] = useState(0);
  useEffect(() => {
    let alive = true;
    const mibps = /^[1-9][0-9]{0,5}$/.test(rate) ? rate : '100';
    api<Ways>(`/api/groups/${groupId}/methods?copyMiBps=${mibps}`).then(w => { if (alive) setWays(w); }).catch(() => { if (alive) setWays(undefined); });
    return () => { alive = false; };
  }, [groupId, rate, refresh, stamp]);
  if (!ways || ways.volumes === 0 || ways.methods.length === 0) return null;
  const warn = slowerChoice(ways);
  const classes = ways.targetClasses ?? [], decidedClasses = ways.decidedClasses ?? [];
  const decidedMethods = Object.keys(ways.decided);
  // What is preselected: what was decided when the volumes agree, otherwise the shortest stop the Studio can run.
  const pickedMethod = method || (decidedMethods.length === 1 && RUNS.some(r => r.method === decidedMethods[0]) ? decidedMethods[0] ?? '' : RUNS.some(r => r.method === ways.shortestDowntime) ? ways.shortestDowntime ?? '' : 'rsync-copy');
  const pickedClass = cls || (decidedClasses.length === 1 ? decidedClasses[0] ?? '' : classes.find(c => c.default)?.name ?? '');
  const decide = () => {
    setSaving(true); setSaid(undefined);
    api<{ volumes: number; kept: number }>(`/api/groups/${groupId}/method`, { method: 'POST', body: JSON.stringify({ method: pickedMethod, ...(pickedClass ? { targetClass: pickedClass } : {}) }) })
      .then(r => { setSaid({ ok: true, text: `Chosen for ${r.volumes} volume${r.volumes === 1 ? '' : 's'}${r.kept ? `; ${r.kept} already moved kept as they are` : ''}. Nothing was copied.` }); setStamp(n => n + 1); onDecided?.(); })
      .catch((e: unknown) => setSaid({ ok: false, text: e instanceof Error ? e.message : 'The choice could not be saved.' }))
      .finally(() => setSaving(false));
  };
  const body = (
    <>
      <h3>Ways to move the data of this group</h3>
      <p className="hint">{ways.volumes} volume{ways.volumes === 1 ? '' : 's'}{ways.gib !== null ? `, ${ways.gib} GiB as provisioned` : ''}. Estimates, not measurements: they assume the whole size is copied at the throughput below, which is a guess until you set it. A volume that is mostly empty copies faster; a clone on the source may not.</p>
      {measuredSeconds ? <p className="callout" role="status"><strong>Measured on this group:</strong> the last pass of the sync took {measuredSeconds < 90 ? `${Math.round(measuredSeconds)} s` : `${Math.round(measuredSeconds / 60)} min`}. Go by that, not by the estimates below: a pass reads every changed file in full, so for a database the final copy takes about as long.</p> : null}
      <div className="filters">
        <label htmlFor="adviser-rate">Throughput (MiB/s)</label>
        <input id="adviser-rate" inputMode="numeric" value={rate} onChange={e => setRate(e.target.value)} style={{ width: '6em' }} />
      </div>
      {warn && <div className="alert warn" role="status">Most of these volumes are set to <strong>{warn.chosen.label}</strong>: about {span(warn.chosen.downtimeMinutes)} with the application stopped. <strong>{warn.better.label}</strong> fits every volume and stops it for about {span(warn.better.downtimeMinutes)}{warn.better.downtimePlus ? ` plus ${warn.better.downtimePlus}` : ''}.</div>}
      <table className="spaced">
        <thead><tr><th>Method</th><th>Copying before the stop</th><th>Application stopped for</th><th>What it involves</th></tr></thead>
        <tbody>
          {ways.methods.map(m => (
            <tr key={m.method}>
              <td><strong>{m.label}</strong>
                <div className="hint">{[m.method === ways.shortestDowntime ? 'shortest stop' : '', m.method === ways.leastCopying ? 'least copying' : '', ways.decided[m.method] ? `chosen for ${ways.decided[m.method]}` : '', m.fitsAll ? '' : `fits ${m.fits} of ${ways.volumes} volumes`].filter(Boolean).join(' \u00b7 ')}</div></td>
              <td>{m.fitsAll && m.downtimeMinutes !== null ? span(m.aheadMinutes) : '\u2014'}</td>
              <td>{!m.fitsAll ? '\u2014' : m.downtimeMinutes === null ? 'depends on the application' : `about ${span(m.downtimeMinutes)}${m.downtimePlus ? `, plus ${m.downtimePlus}` : ''}`}</td>
              <td><ul className="plain hint">{m.notes.map(n => <li key={n}>{n}</li>)}</ul></td>
            </tr>
          ))}
        </tbody>
      </table>
      {(ways.workloads?.length ?? 0) > 0 && (
        <>
          <h4>How each workload moves</h4>
          <table>
            <thead><tr><th>Workload</th><th>Way</th><th>Data stopped for</th><th>Why</th></tr></thead>
            <tbody>{(ways.workloads ?? []).map(w => (
              <tr key={w.workload}><td className="mono">{w.workload}</td><td>{WAY[w.way] ?? w.way}{w.volumes > 0 && <div className="hint">{w.volumes} volume{w.volumes === 1 ? '' : 's'}{w.gib === null ? '' : `, ${w.gib} GiB`}{w.decided ? '' : ' · suggested'}</div>}</td><td>{w.downtime}</td><td className="hint">{w.why}{w.less ? ` ${w.less}` : ''}</td></tr>))}</tbody>
          </table>
        </>
      )}
      <h4>Choose for the whole group</h4>
      <p className="hint">Sets the method and the StorageClass on the target for every volume of this group in one step. Choosing copies nothing and changes nothing on a cluster. A single volume can still be given another method on the project's Volumes tab, where zero-copy adoption is also chosen.</p>
      <div className="filters">
        <label htmlFor="group-method">Move all volumes with</label>
        <select id="group-method" value={pickedMethod} onChange={e => setMethod(e.target.value)}>{RUNS.map(r => <option key={r.method} value={r.method}>{r.label}</option>)}</select>
        <label htmlFor="group-class">StorageClass on the target</label>
        {classes.length > 0
          ? <select id="group-class" value={pickedClass} onChange={e => setCls(e.target.value)}><option value="">Keep what each volume has</option>{classes.map(k => <option key={k.name} value={k.name}>{k.name}{k.default ? ' (default)' : ''}</option>)}</select>
          : <input id="group-class" value={cls} onChange={e => setCls(e.target.value)} placeholder="collect the target to list them" />}
        <button className={collapsed ? 'btn outline' : 'btn'} type="button" disabled={saving} onClick={decide}>Use this method for all {ways.volumes} volume{ways.volumes === 1 ? '' : 's'}</button>
      </div>
      {decidedClasses.length > 1 && <p className="hint">The volumes have different classes: {decidedClasses.join(', ')}.</p>}
      {said && <div className={`alert ${said.ok ? 'info' : 'warn'}`} role="status">{said.text}</div>}
    </>
  );
  const chosen = decidedMethods.map(k => RUNS.find(r => r.method === k)?.label ?? ways.methods.find(m => m.method === k)?.label ?? k).join(', ');
  return collapsed
    ? <details className="card" aria-label="Ways to move the data"><summary><strong>Method: {chosen || 'chosen'}</strong> <span className="hint">compare the methods or change the choice</span></summary>{body}</details>
    : <section className="card" aria-label="Ways to move the data">{body}</section>;
}
