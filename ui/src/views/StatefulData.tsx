import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type GroupList, type StoragePlan, type VolumePlan } from '../api';
import { addUnsavedGuard } from '../router';

import { VolumeCopy } from './VolumeCopy';
import { VolumeAdoption } from './VolumeAdoption';
const METHOD_LABEL: Record<string, string> = {
  'app-replication': 'Application replication',
  'fcd-adoption': 'Zero-copy adoption',
  'vmotion-adoption': 'vMotion, then adoption',
  'rsync-copy': 'Direct copy (pv-migrate)',
  'velero-kopia': 'Velero with S3',
};
/** The names the rest of the Studio uses for a method, by the strategy a decision records. */
const STRATEGY_LABEL: Record<string, string> = { 'Rsync volume copy': 'Direct copy', 'Velero/Kopia backup and restore': 'Velero with S3', 'vSphere volume adoption (FCD)': 'Zero-copy adoption', 'Cross-vCenter vMotion and adoption': 'vMotion to the target vCenter, then adoption' };
const FIELDS: { key: string; label: string; hint?: string; long?: boolean }[] = [
  { key: 'owner', label: 'Owner', hint: 'Who decides and signs off for this data' },
  { key: 'group', label: 'Consistency group', hint: 'Volumes that must move together, for example one database' },
  { key: 'rpoMinutes', label: 'RPO (minutes)', hint: 'Data loss you can accept' },
  { key: 'rtoMinutes', label: 'RTO (minutes)', hint: 'Downtime you can accept' },
  { key: 'quiesce', label: 'How writers stop', long: true },
  { key: 'rollbackAfterWrites', label: 'Rollback once the target has taken writes', long: true },
  { key: 'notes', label: 'Notes', long: true },
];

/**
 * Data movement planning for the project's volumes: the recommended method for each and why, and
 * the decision the team records. Read-only towards the clusters: nothing here moves data.
 */
export function StatefulData({ projectId, snapshotId, onOpenGroup }: { projectId: string; snapshotId: string | null; onOpenGroup?: (groupId: string) => void }) {
  // Which group each volume belongs to: a group's volumes are moved together, from the group's page.
  const [owners, setOwners] = useState<Map<string, { id: string; name: string }>>(new Map());
  useEffect(() => {
    let alive = true;
    api<GroupList>(`/api/projects/${projectId}/groups`).then(l => { if (alive) setOwners(new Map(l.items.flatMap(g => g.volumes.items.map(v => [v.id, { id: g.id, name: g.name }] as const)))); }).catch(() => undefined);
    return () => { alive = false; };
  }, [projectId, snapshotId]);
  const [plan, setPlan] = useState<StoragePlan>();
  const [error, setError] = useState<string>();
  const [rate, setRate] = useState('100');
  const [mibps, setMibps] = useState(100);
  const [selected, setSelected] = useState<string>();
  const panelDirty = useRef(false);
  const latest = useRef(0);
  // Throughput for estimates: applied after typing pauses, and only when it is a usable number.
  useEffect(() => {
    const n = Number(rate);
    if (!Number.isFinite(n) || n < 1 || n > 100000) return;
    const t = setTimeout(() => setMibps(Math.round(n)), 400);
    return () => clearTimeout(t);
  }, [rate]);
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const p = await api<StoragePlan>(`/api/projects/${projectId}/storage?copyMiBps=${mibps}`);
      if (request === latest.current) { setPlan(p); setError(undefined); }   // a slower, older answer never wins
    } catch (e) { if (request === latest.current) setError(e instanceof Error ? e.message : 'Could not load the data plan.'); }
  }, [projectId, mibps]);
  useEffect(() => { void load(); }, [load, snapshotId]);
  const setVcenter = async (vcenter: string) => {
    // The answer changes the recommended method, so an open decision form would show a stale default.
    if (panelDirty.current && !window.confirm('Discard the changes to this decision?')) return;
    panelDirty.current = false; setSelected(undefined);
    try { await api(`/api/projects/${projectId}/storage/options`, { method: 'PUT', body: JSON.stringify({ vcenter }) }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not save the vCenter answer.'); }
  };
  const open = (id: string) => { if (id === selected || !panelDirty.current || window.confirm('Discard the changes to this decision?')) { panelDirty.current = false; setSelected(id); } };

  // A secondary section: a load failure is noted quietly rather than as a page-level alert.
  if (!plan) return error ? <p className="hint">Stateful data plan unavailable: {error}</p> : null;
  if (plan.rows.length === 0) return null;
  const rateValid = Number.isFinite(Number(rate)) && Number(rate) >= 1 && Number(rate) <= 100000;
  const row = plan.rows.find(r => r.id === selected);
  const decided = plan.rows.filter(r => r.status !== 'No decision').length;

  return (
    <details className="card" open>
      <summary><strong>Stateful data</strong> <span className="hint">{plan.rows.length} volume{plan.rows.length > 1 ? 's' : ''} · {decided} with a decision · a copy runs only when you start it</span></summary>
      <div className="tiles">
        {Object.entries(plan.totals).filter(([, t]) => t.volumes > 0).map(([m, t]) => (
          <div key={m} className="tile"><div className="k">{METHOD_LABEL[m] ?? m}</div><div className="v">{t.volumes}</div><div className="hint">{t.gib} GiB</div></div>
        ))}
      </div>
      <div className="row-inline">
        <label htmlFor="copy-rate">Copy throughput for estimates (MiB/s)</label>
        <input id="copy-rate" inputMode="numeric" aria-invalid={!rateValid} value={rate} onChange={e => setRate(e.target.value)} style={{ width: 90 }} />
        {!rateValid && <span className="text-danger">1 to 100000</span>}
        <label htmlFor="vcenter-relation">Source and target vCenter</label>
        <select id="vcenter-relation" value={plan.vcenter ?? 'unknown'} onChange={e => void setVcenter(e.target.value)}>
          <option value="unknown">Not answered</option>
          <option value="same">Same vCenter</option>
          <option value="different">Different vCenters</option>
        </select>
      </div>
      {error && <p className="hint">Data plan: {error}</p>}
      {!plan.targetSnapshotId && <p className="hint">No target inventory yet: collect the target to suggest StorageClasses and check them.</p>}
      <table className="spaced">
        <thead><tr><th>Volume</th><th>Size</th><th>Used by</th><th>Recommended</th><th>Target class</th><th>Copy time</th><th>Decision</th></tr></thead>
        <tbody>{plan.rows.map(r => (
          <tr key={r.id} className="clickable" tabIndex={0} aria-label={`Open ${r.namespace}/${r.name}`} onClick={() => open(r.id)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(r.id); } }}>
            <td>{r.namespace}/{r.name}{r.kind === 'VolumeClaimTemplate' && <div className="hint">StatefulSet template</div>}</td>
            <td>{r.request}</td>
            <td className="hint">{r.consumers.map(c => c.split('/').slice(1).join('/')).join(', ') || '—'}</td>
            <td><span className={`badge method-${r.method}`}>{METHOD_LABEL[r.method] ?? r.method}</span></td>
            <td>{r.decision.targetClass || r.targetClass?.name || <span className="hint">—</span>}</td>
            <td>{r.copyHours === null ? <span className="hint">—</span> : r.copyHours < 0.1 ? '< 6 min' : `${r.copyHours} h`}</td>
            <td><span className={`badge ${r.status === 'Blocked' ? 'state-Blocked' : r.status === 'No decision' ? '' : 'state-Assessed'}`}>{r.status}</span>{r.decision.strategy && <div className="hint">decided: {STRATEGY_LABEL[r.decision.strategy] ?? r.decision.strategy}</div>}</td>
          </tr>
        ))}</tbody>
      </table>
      {plan.orphanedDecisions && plan.orphanedDecisions.length > 0 && <p className="hint">Decisions kept for volumes no longer in the latest inventory: {plan.orphanedDecisions.join(', ')}</p>}
      {plan.gaps.length > 0 && (<>
        <h3>Storage the plan cannot cover</h3>
        <ul className="findings">{plan.gaps.map((g, i) => <li key={i}><span className="mono">{g.resource}</span><p className="hint">{g.reason}</p></li>)}</ul>
      </>)}
      {row && <VolumePanel key={row.id} group={owners.get(row.id)} onOpenGroup={onOpenGroup} projectId={projectId} row={row} plan={plan} dirtyRef={panelDirty} onSaved={load} onClose={() => setSelected(undefined)} />}
    </details>
  );
}

function VolumePanel({ projectId, row, plan, dirtyRef, onSaved, onClose, group, onOpenGroup }: { group?: { id: string; name: string }; onOpenGroup?: (groupId: string) => void; projectId: string; row: VolumePlan; plan: StoragePlan; dirtyRef: { current: boolean }; onSaved: () => Promise<void>; onClose: () => void }) {
  const [form, setForm] = useState<Record<string, string>>(() => ({ targetClass: row.targetClass?.name ?? '', strategy: row.strategy, ...row.decision }));
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const dirty = dirtyRef;   // shared with the table, so picking another volume asks first
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => addUnsavedGuard(() => dirty.current), []);
  const leave = () => { if (!dirty.current || window.confirm('Discard the changes to this decision?')) { dirty.current = false; onClose(); } };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  // Focus the panel once when it opens, return focus when it closes; Escape leaves (asking if dirty).
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    close.current?.focus();
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') leaveRef.current(); };
    window.addEventListener('keydown', k);
    return () => { window.removeEventListener('keydown', k); previous?.focus?.(); };
  }, []);
  const set = (k: string, v: string) => { dirty.current = true; setForm(f => ({ ...f, [k]: v })); };
  const save = async (decision: Record<string, string>) => {
    setBusy(true); setError(undefined);
    try { await api(`/api/projects/${projectId}/storage`, { method: 'PUT', body: JSON.stringify({ claimId: row.id, decision }) }); dirty.current = false; await onSaved(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not save the decision.'); }
    finally { setBusy(false); }
  };
  const classes = plan.targetClasses.map(c => c.name);
  if (form.targetClass && !classes.includes(form.targetClass)) classes.unshift(form.targetClass);

  return (
    <aside className="panel" role="dialog" aria-modal="true" aria-labelledby="volume-title">
      <div className="panel-head"><h3 id="volume-title">{row.namespace} / {row.name}</h3><button ref={close} className="link" onClick={leave}>Close</button></div>
      <p className="hint">{row.kind === 'VolumeClaimTemplate' ? 'StatefulSet volume template' : 'PersistentVolumeClaim'} · {row.request} · {row.accessModes.join(', ') || 'access mode not set'} · {row.volumeMode} · source class {row.sourceClass}{row.driver ? ` (${row.driver})` : ''}</p>
      {row.consumers.length > 0 && <p className="hint">Used by {row.consumers.join(', ')}</p>}
      {group && <div className="alert info" role="status">This volume belongs to group <strong>{group.name}</strong>. Its method, sync and final copy are run for the whole group from {onOpenGroup ? <button className="link" type="button" onClick={() => onOpenGroup(group.id)}>the group's page</button> : 'the group\'s page'}. Use this panel for the volume's log, to compare source and target, or to give this one volume another method.</div>}

      <h3>Recommended: {METHOD_LABEL[row.method] ?? row.method}</h3>
      <ul className="plain">{row.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
      <p className="hint">Downtime: {row.downtime}{row.copyHours !== null ? ` · estimated copy ${row.copyHours < 0.1 ? 'under 6 minutes' : `${row.copyHours} h`} at ${plan.copyMiBps} MiB/s` : ''}</p>
      {row.alternatives.length > 0 && <p className="hint">Also possible: {row.alternatives.map(a => METHOD_LABEL[a] ?? a).join(', ')}</p>}
      {row.reference && <p className="hint"><a href={row.reference} target="_blank" rel="noreferrer noopener">Validated procedure for this method</a></p>}
      {row.cautions.length > 0 && <div className="alert warn"><ul className="plain">{row.cautions.map((c, i) => <li key={i}>{c}</li>)}</ul></div>}
      {row.prerequisites.length > 0 && (<><h3>The target needs</h3><ul className="findings">{row.prerequisites.map((p, i) => <li key={i}>{p}</li>)}</ul></>)}

      <h3>Decision</h3>
      {row.blockers.length > 0 && <div className="alert error" role="alert"><ul className="plain">{row.blockers.map((b, i) => <li key={i}>{b}</li>)}</ul></div>}
      {row.missing.length > 0 && row.status !== 'No decision' && <p className="hint">Still to fill in: {row.missing.join(', ')}. These complete your own plan; a copy or a move needs only the method and the target StorageClass.</p>}
      {error && <div className="alert error" role="alert">{error}</div>}
      <form onSubmit={e => { e.preventDefault(); void save(form); }}>
        <label htmlFor="v-class">Target StorageClass</label>
        <select id="v-class" value={form.targetClass ?? ''} onChange={e => set('targetClass', e.target.value)}>
          <option value="">Not chosen</option>
          {classes.map(c => <option key={c} value={c}>{c}{plan.targetClasses.find(x => x.name === c)?.default ? ' (default)' : ''}</option>)}
        </select>
        {row.targetClass && <div className="hint">Suggested: {row.targetClass.name}, {row.targetClass.why}</div>}
        <label htmlFor="v-strategy">Method</label>
        <select id="v-strategy" value={form.strategy ?? ''} onChange={e => set('strategy', e.target.value)}>
          <option value="">Not chosen</option>
          {plan.strategies.map(s => <option key={s} value={s}>{STRATEGY_LABEL[s] ?? s}{s === row.strategy ? ' (recommended)' : ''}</option>)}
        </select>
        {FIELDS.map(f => (
          <div key={f.key}>
            <label htmlFor={`v-${f.key}`}>{f.label}</label>
            {f.long ? <textarea id={`v-${f.key}`} rows={2} value={form[f.key] ?? ''} onChange={e => set(f.key, e.target.value)} />
              : <input id={`v-${f.key}`} value={form[f.key] ?? ''} onChange={e => set(f.key, e.target.value)} />}
            {f.hint && <div className="hint">{f.hint}</div>}
          </div>
        ))}
        <div className="actions">
          <button className="btn" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save decision'}</button>
          {row.status !== 'No decision' && <button className="btn outline" type="button" disabled={busy} onClick={() => { if (window.confirm('Clear the recorded decision for this volume?')) void save({}); }}>Clear</button>}
        </div>
      </form>
      {row.kind === 'PersistentVolumeClaim' && row.decision.strategy === 'Rsync volume copy' && <VolumeCopy projectId={projectId} row={row} />}
      {row.kind === 'PersistentVolumeClaim' && row.decision.strategy === 'vSphere volume adoption (FCD)' && <VolumeAdoption projectId={projectId} row={row} />}
      {row.unknowns.length > 0 && <details><summary>What the plan cannot check</summary><ul className="plain">{row.unknowns.map((u, i) => <li key={i} className="hint">{u}</li>)}</ul></details>}
    </aside>
  );
}
