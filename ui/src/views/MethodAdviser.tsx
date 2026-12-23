import { useEffect, useState } from 'react';
import { api } from '../api';

export interface Way { method: string; label: string; fits: number; fitsAll: boolean; aheadMinutes: number | null; downtimeMinutes: number | null; downtimePlus?: string; passes: number; notes: string[] }
export interface Ways { copyMiBps: number; parallel: number; volumes: number; gib: number | null; methods: Way[]; shortestDowntime: string | null; leastCopying: string | null; decided: Record<string, number> }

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
export function MethodAdviser({ groupId, refresh }: { groupId: string; refresh?: string }) {
  const [rate, setRate] = useState('100');
  const [ways, setWays] = useState<Ways>();
  useEffect(() => {
    let alive = true;
    const mibps = /^[1-9][0-9]{0,5}$/.test(rate) ? rate : '100';
    api<Ways>(`/api/groups/${groupId}/methods?copyMiBps=${mibps}`).then(w => { if (alive) setWays(w); }).catch(() => { if (alive) setWays(undefined); });
    return () => { alive = false; };
  }, [groupId, rate, refresh]);
  if (!ways || ways.volumes === 0 || ways.methods.length === 0) return null;
  const warn = slowerChoice(ways);
  return (
    <section className="card" aria-label="Ways to move the data">
      <h3>Ways to move the data of this group</h3>
      <p className="hint">{ways.volumes} volume{ways.volumes === 1 ? '' : 's'}{ways.gib !== null ? `, ${ways.gib} GiB as provisioned` : ''}. Estimates, not measurements: they assume the whole size is copied at the throughput below. A volume that is mostly empty copies faster; a clone on the source may not.</p>
      <div className="filters">
        <label htmlFor="adviser-rate">Throughput (MiB/s)</label>
        <input id="adviser-rate" inputMode="numeric" value={rate} onChange={e => setRate(e.target.value)} style={{ width: '6em' }} />
      </div>
      {warn && <div className="alert warn" role="status">Most of these volumes are decided as <strong>{warn.chosen.label}</strong>: about {span(warn.chosen.downtimeMinutes)} with the application stopped. <strong>{warn.better.label}</strong> fits every volume and stops it for about {span(warn.better.downtimeMinutes)}{warn.better.downtimePlus ? ` plus ${warn.better.downtimePlus}` : ''}.</div>}
      <table className="spaced">
        <thead><tr><th>Method</th><th>Copying before the stop</th><th>Application stopped for</th><th>What it involves</th></tr></thead>
        <tbody>
          {ways.methods.map(m => (
            <tr key={m.method}>
              <td><strong>{m.label}</strong>
                <div className="hint">{[m.method === ways.shortestDowntime ? 'shortest stop' : '', m.method === ways.leastCopying ? 'least copying' : '', ways.decided[m.method] ? `decided for ${ways.decided[m.method]}` : '', m.fitsAll ? '' : `fits ${m.fits} of ${ways.volumes} volumes`].filter(Boolean).join(' \u00b7 ')}</div></td>
              <td>{m.fitsAll && m.downtimeMinutes !== null ? span(m.aheadMinutes) : '\u2014'}</td>
              <td>{!m.fitsAll ? '\u2014' : m.downtimeMinutes === null ? 'depends on the application' : `about ${span(m.downtimeMinutes)}${m.downtimePlus ? `, plus ${m.downtimePlus}` : ''}`}</td>
              <td><ul className="plain hint">{m.notes.map(n => <li key={n}>{n}</li>)}</ul></td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
