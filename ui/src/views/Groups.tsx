import { SyncPanel } from './SyncPanel';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatTime } from '../time';
import { GroupCutover } from './GroupCutover';
import { api, type AppGroup, type GroupList, type GroupSuggestion, type Workload } from '../api';

const METHOD_LABEL: Record<string, string> = { 'app-replication': 'application replication', 'fcd-adoption': 'zero-copy', 'vmotion-adoption': 'vMotion + adoption', 'rsync-copy': 'direct copy', 'velero-kopia': 'Velero' };
const scopeText = (g: { scope: string; namespace: string | null; namespaces: string[] }) =>
  g.scope === 'namespace' ? `One namespace: ${g.namespace}` : `Several namespaces${g.namespaces.length ? `: ${g.namespaces.join(', ')}` : ''}`;
const counts = (o: Record<string, number>, label: (k: string) => string = k => k) => Object.entries(o).map(([k, n]) => `${n} ${label(k)}`).join(', ');

const ACTION_LABEL: Record<string, string> = { sync: 'Keep in sync', prepare: 'Prepare copies', seed: 'First copy', final: 'Final copy', velero: 'Move with Velero', 'cutover-capture': 'Cutover: capture the objects', 'cutover-frozen': 'Cutover: application stopped', 'cutover-bringup': 'Cutover: bring up on the target', 'cutover-check': 'Cutover: check the target', 'pilot-plan': 'Plan pilots', 'pilot-validate': 'Validate pilots', 'pilot-deploy': 'Deploy pilots', 'pilot-inspect': 'Inspect pilots', 'pilot-cleanup': 'Clean up pilots' };
const PILOT_BUSY = ['Validating', 'Deploying', 'Observing', 'Inspecting', 'Cleaning'];
const OUTCOME_LABEL: Record<string, string> = { created: 'copy prepared', planned: 'planned', blocked: 'plan has blockers', started: 'started', skipped: 'skipped', refused: 'refused', ready: 'checks passed', restored: 'restored on the target', failed: 'failed' };

interface Draft { id?: string; name: string; scope: 'namespace' | 'multi'; namespace: string; members: Set<string> }

/**
 * Application groups: workloads planned and migrated together, kept to one namespace or spanning
 * several. Planning only: a group changes nothing on a cluster.
 */
/** What deleting a group removes, said before it is removed. Nothing on a cluster is touched. */
export function deleteQuestion(g: AppGroup | undefined): string {
  const record = g?.cutover ? ` This group has a cutover on record (${g.cutover.state === 'Completed' ? 'completed' : g.cutover.state === 'RolledBack' ? 'rolled back' : g.cutover.state.toLowerCase()}): its steps and rollback commands are removed too. Archive the group instead to keep them.` : '';
  return `Delete this group? Its history is removed from the Studio.${record} Its workloads, plans, decisions and copies stay, and nothing changes on a cluster.`;
}

/** An action that finished without doing anything: every item was skipped. */
export const nothingDone = (a: { kind?: string; state: string; items: { outcome: string }[] }) => a.kind !== 'sync' && a.state === 'Done' && a.items.length > 0 && a.items.every(i => i.outcome === 'skipped');
/** On a group's page the last action is shown with the stage it belongs to; the cutover reports at its own steps. */
export function showLast(kind: string, stage: GroupPageStage | undefined): boolean {
  if (!stage) return true;
  const of = kind.startsWith('cutover-') ? 'cutover' : kind.startsWith('pilot-') ? 'pilot' : 'data';
  return stage !== 'cutover' && stage !== 'edit' && of === stage;
}

export type GroupPageStage = 'pilot' | 'data' | 'cutover' | 'edit';

/**
 * With `page`, this is one group's working area on its own page: only the part for the chosen stage
 * is shown, and the list of groups is left to the caller. Without it, the list of groups with their
 * editor.
 */
export function Groups({ projectId, snapshotId, applications, page, onOpen, onClose, signal }: { projectId: string; snapshotId: string | null; applications: Workload[];
  page?: { groupId: string; stage: GroupPageStage }; onOpen?: (groupId: string) => void; onClose?: () => void; /** Changes when the group changed elsewhere on the page: the list is then read again. */ signal?: string }) {
  const [list, setList] = useState<GroupList>();
  const [suggestions, setSuggestions] = useState<GroupSuggestion[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async () => {
    try {
      const [l, s] = await Promise.all([api<GroupList>(`/api/projects/${projectId}/groups`), api<{ items: GroupSuggestion[] }>(`/api/projects/${projectId}/groups/suggestions`)]);
      if (alive.current) { setList(l); setSuggestions(s.items); }
    } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : 'Could not load the groups.'); }
  }, [projectId]);
  useEffect(() => { void load(); }, [load, snapshotId, signal]);
  // While a group action or one of its copies runs, follow it.
  const active = !!list?.items.some(g => g.lastAction?.state === 'Running' || (g.sync?.state === 'On' && !g.sync.held) || 'Seeding' in g.volumes.copies || 'Finalizing' in g.volumes.copies || PILOT_BUSY.some(s => s in (g.pilots ?? {})));
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => { void load(); }, 4000);
    return () => clearInterval(t);
  }, [active, load]);
  const [mode, setMode] = useState<'root' | 'relax' | 'nonRoot'>('relax');
  const [confirm, setConfirm] = useState('');
  const [stopped, setStopped] = useState(false);
  const [prereq, setPrereq] = useState(false);
  const [pilotConfirm, setPilotConfirm] = useState('');
  const [external, setExternal] = useState(false);
  const [veleroConfirm, setVeleroConfirm] = useState('');
  const [veleroStopped, setVeleroStopped] = useState(false);

  const run = async (work: () => Promise<unknown>, done?: () => void) => {
    setBusy(true); setError(undefined);
    try { await work(); done?.(); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : 'The request failed.'); }
    finally { if (alive.current) setBusy(false); }
  };
  const create = (s: { name: string; scope: string; namespace: string | null; members: string[] }) =>
    api(`/api/projects/${projectId}/groups`, { method: 'POST', body: JSON.stringify({ name: s.name, scope: s.scope, namespace: s.namespace, members: s.members }) });
  const save = (d: Draft) => {
    const body = JSON.stringify({ name: d.name, scope: d.scope, namespace: d.scope === 'namespace' ? d.namespace || null : null, members: [...d.members] });
    return d.id ? api(`/api/groups/${d.id}`, { method: 'PUT', body }) : api(`/api/projects/${projectId}/groups`, { method: 'POST', body });
  };

  // On a group's own page the form always holds that group; it is filled once, so typing is not overwritten by a refresh.
  const pageGroup = page ? list?.items.find(g => g.id === page.groupId) : undefined, pageGroupId = pageGroup?.id;
  useEffect(() => {
    if (pageGroup) setDraft({ id: pageGroup.id, name: pageGroup.name, scope: pageGroup.scope, namespace: pageGroup.namespace ?? pageGroup.namespaces[0] ?? '', members: new Set(pageGroup.members.map(m => m.resource)) });
  }, [pageGroupId]);

  if (!list) return error ? <p className="hint">Application groups unavailable: {error}</p> : null;
  if (applications.length === 0 && list.items.length === 0) return null;
  if (page && !pageGroup) return <p className="hint">This group no longer exists.</p>;
  const namespaces = [...new Set(applications.map(w => w.namespace))].sort();
  const owner = new Map<string, AppGroup>();
  for (const g of list.items) for (const m of g.members) owner.set(m.resource, g);
  const edit = (g?: AppGroup) => setDraft(g
    ? { id: g.id, name: g.name, scope: g.scope, namespace: g.namespace ?? g.namespaces[0] ?? namespaces[0] ?? '', members: new Set(g.members.map(m => m.resource)) }
    : { name: '', scope: 'namespace', namespace: namespaces[0] ?? '', members: new Set() });
  const paged = page ? list.items.find(g => g.id === page.groupId) : undefined;
  const editing = paged ?? (draft?.id ? list.items.find(g => g.id === draft.id) : undefined);
  const show = (part: GroupPageStage) => !page || page.stage === part;
  // In a one-namespace group only that namespace's workloads can be chosen; members outside it stay listed so they can be removed.
  const choices = draft ? applications.filter(w => draft.scope === 'multi' || w.namespace === draft.namespace || draft.members.has(w.resource)) : [];
  const outside = draft && draft.scope === 'namespace' ? [...draft.members].filter(m => m.split('/')[0] !== draft.namespace) : [];
  const toggle = (resource: string) => setDraft(d => { if (!d) return d; const members = new Set(d.members); if (members.has(resource)) members.delete(resource); else members.add(resource); return { ...d, members }; });

  return (
    <details className="card" open>
      {page ? <summary><strong>{{ pilot: 'Pilot', data: 'Data', cutover: 'Cutover', edit: 'Edit group' }[page.stage]}</strong></summary> : <summary><strong>Application groups</strong> <span className="hint">{list.items.length} group{list.items.length === 1 ? '' : 's'} · {list.ungrouped} of {list.applications} applications not in a group · actions run only when you start them</span></summary>}
      {error && <div className="alert error" role="alert">{error}</div>}
      {!page && list.items.length > 0 && (
        <table className="spaced">
          <thead><tr><th>Group</th><th>Scope</th><th>Workloads</th><th>Pilots</th><th>Volumes</th><th>Copies</th><th></th></tr></thead>
          <tbody>
            {list.items.filter(g => !g.archivedAt).map(g => (
              <tr key={g.id}>
                <td><strong>{g.name}</strong></td>
                <td>{scopeText(g)}</td>
                <td>{g.summary.workloads}{g.summary.blocked ? <span className="text-danger"> · {g.summary.blocked} blocked</span> : ''}{g.summary.review ? ` · ${g.summary.review} to review` : ''}{g.summary.missing ? <span className="text-danger"> · {g.summary.missing} no longer in the inventory</span> : ''}</td>
                <td>{Object.keys(g.pilots ?? {}).length === 0 ? '—' : counts(g.pilots ?? {}, k => k === 'No plan' ? 'not planned' : k)}</td>
                <td>{g.volumes.count === 0 ? '—' : <>{g.volumes.count} · {g.volumes.gib} GiB<div className="hint">{g.volumes.decided} of {g.volumes.count} decided · {counts(g.volumes.byMethod, k => METHOD_LABEL[k] ?? k)}</div></>}</td>
                <td>{g.volumes.count === 0 ? '—' : counts(g.volumes.copies, k => k === 'No copy' ? 'not started' : k)}</td>
                <td>{onOpen ? <button className="link" type="button" aria-label={`Open group ${g.name}`} onClick={() => onOpen(g.id)}>Open</button>
                  : <button className="link" type="button" aria-label={`Edit group ${g.name}`} onClick={() => edit(g)}>Edit</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!page && !draft && <div className="actions"><button className="btn" type="button" onClick={() => edit()}>New group</button></div>}
      {!page && !draft && list.items.some(g => g.archivedAt) && (
        <details className="archived-list">
          <summary>Archived groups ({list.items.filter(g => g.archivedAt).length})</summary>
          <p className="hint">Finished groups put away with their record. Their workloads stay in them.</p>
          <ul className="plain">{list.items.filter(g => g.archivedAt).map(g => (
            <li key={g.id}><strong>{g.name}</strong> <span className="hint">{scopeText(g)} · archived {new Date(g.archivedAt ?? '').toLocaleDateString()}</span>{' '}
              {onOpen && <button className="link" type="button" aria-label={`Open archived group ${g.name}`} onClick={() => onOpen(g.id)}>Open</button>}{' '}
              <button className="link" type="button" disabled={busy} aria-label={`Restore group ${g.name}`} onClick={() => void run(() => api(`/api/groups/${g.id}/unarchive`, { method: 'POST' }))}>Restore</button></li>
          ))}</ul>
        </details>
      )}

      {!page && !draft && suggestions.length > 0 && (
        <>
          <h3>Suggested groups</h3>
          <p className="hint">From the part-of label, Helm releases and namespaces of the applications that are not in a group yet. Create one as it is, then edit it.</p>
          <table>
            <thead><tr><th>Name</th><th>Scope</th><th>Workloads</th><th>Why</th><th></th></tr></thead>
            <tbody>
              {suggestions.map(s => (
                <tr key={s.name}>
                  <td>{s.name}</td><td>{scopeText(s)}</td><td>{s.members.length}</td><td className="hint">{s.reason}</td>
                  <td><button className="link" type="button" disabled={busy} aria-label={`Create group ${s.name}`} onClick={() => void run(() => create(s))}>Create</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          {suggestions.length > 1 && <div className="actions"><button className="btn outline" type="button" disabled={busy} onClick={() => void run(async () => { for (const s of suggestions) await create(s); })}>Create all {suggestions.length}</button></div>}
        </>
      )}

      {draft && (
        <form onSubmit={e => { e.preventDefault(); void run(() => save(draft), () => { if (!page) setDraft(undefined); }); }}>
          {!page && <h3>{draft.id ? `Edit group ${editing?.name ?? ''}` : 'New group'}</h3>}
          {show('edit') && (<>
          <label htmlFor="group-name">Name</label>
          <input id="group-name" value={draft.name} maxLength={80} onChange={e => setDraft({ ...draft, name: e.target.value })} />
          <fieldset>
            <legend>Scope</legend>
            <label className="check"><input type="radio" name="group-scope" checked={draft.scope === 'namespace'} onChange={() => setDraft({ ...draft, scope: 'namespace' })} /> One namespace</label>
            <label className="check"><input type="radio" name="group-scope" checked={draft.scope === 'multi'} onChange={() => setDraft({ ...draft, scope: 'multi' })} /> Several namespaces</label>
          </fieldset>
          {draft.scope === 'namespace' && (
            <>
              <label htmlFor="group-namespace">Namespace</label>
              <select id="group-namespace" value={draft.namespace} onChange={e => setDraft({ ...draft, namespace: e.target.value })}>
                {namespaces.map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </>
          )}
          {outside.length > 0 && <div className="alert warn" role="status">{outside.length} member{outside.length > 1 ? 's are' : ' is'} outside namespace {draft.namespace}. Untick {outside.length > 1 ? 'them' : 'it'}, or choose Several namespaces.</div>}
          <fieldset>
            <legend>Workloads ({draft.members.size} chosen)</legend>
            {choices.length === 0 && <p className="hint">No applications in this namespace.</p>}
            {choices.map(w => {
              const other = owner.get(w.resource), taken = !!other && other.id !== draft.id;
              return <label key={w.resource} className="check"><input type="checkbox" disabled={taken} checked={draft.members.has(w.resource)} onChange={() => toggle(w.resource)} /> {w.namespace}/{w.name} <span className="hint">{w.kind}{taken ? ` · in group ${other.name}` : ''}</span></label>;
            })}
            {editing?.members.filter(m => !m.present && draft.members.has(m.resource)).map(m => (
              <label key={m.resource} className="check"><input type="checkbox" checked onChange={() => toggle(m.resource)} /> {m.namespace}/{m.name} <span className="text-danger">no longer in the inventory</span></label>
            ))}
          </fieldset>
          </>)}
          {editing && editing.volumes.items.length > 0 && show('data') && (
            <>
              <h3>Volumes of this group</h3>
              <ul className="plain">{editing.volumes.items.map(v => <li key={v.id}>{v.namespace}/{v.name} <span className="hint">{v.gib ?? '?'} GiB · {METHOD_LABEL[v.method] ?? v.method}{v.suggested ? ' (suggested)' : ''}{v.decided ? ' · decided' : ' · no decision'}{v.copy ? ` · copy: ${v.copy}` : ''}</span></li>)}</ul>
              {editing.logins.some(l => l.present === false) && (
                <div className="alert stack warn"><p>Data logins still to create for copies (one per namespace and side):</p>
                  <ul className="plain">{editing.logins.filter(l => l.present === false).map(l => <li key={`${l.namespace}/${l.side}`}><code>{l.command}</code></li>)}</ul></div>
              )}
            </>
          )}
          {editing && editing.lastAction && showLast(editing.lastAction.kind, page?.stage) && (
            <div className={`alert stack ${editing.lastAction.state === 'Refused' || editing.lastAction.state === 'Failed' || nothingDone(editing.lastAction) ? 'warn' : 'info'}`} role="status">
              <p>Last action: {ACTION_LABEL[editing.lastAction.kind] ?? editing.lastAction.kind} · {editing.lastAction.state === 'Running' ? 'running…' : nothingDone(editing.lastAction) ? 'nothing was done' : editing.lastAction.state === 'Done' ? 'done' : editing.lastAction.state === 'Failed' ? 'failed' : 'refused, nothing was changed'} · {formatTime(editing.lastAction.at)}{editing.lastAction.note ? ` · ${editing.lastAction.note}` : ''}</p>
              <ul className="plain">{editing.lastAction.items.map(i => <li key={i.claimId}>{i.namespace}/{i.claim}: {OUTCOME_LABEL[i.outcome] ?? i.outcome}{i.message ? ` · ${i.message}` : ''}</li>)}</ul>
            </div>
          )}
          {editing && show('pilot') && editing.members.some(m => m.present) && editing.cutover?.state !== 'Open' && (
            <section aria-label="Pilots for this group">
              <h3>Pilots for this group</h3>
              <p className="hint">Takes the same pilot step for every workload that is ready for it; the others are listed with the reason. Each workload keeps its own plan, run and evidence, and its own choices (image digests, smoke test) are made on the workload. The pilot login named for each namespace is used when the engine has it.</p>
              <ul className="plain">{editing.members.filter(m => m.present).map(m => <li key={m.resource}>{m.namespace}/{m.name} <span className="hint">{m.run ? m.run.state : m.plan ? (m.plan.blockers ? 'plan has blockers' : 'planned') : 'not planned'}</span></li>)}</ul>
              <div className="actions">
                <button className="btn outline" type="button" disabled={busy} onClick={() => void run(() => api(`/api/groups/${editing.id}/pilots/plan`, { method: 'POST', body: '{}' }))}>Plan pilots</button>
                <button className="btn outline" type="button" disabled={busy} onClick={() => void run(() => api(`/api/groups/${editing.id}/pilots/inspect`, { method: 'POST', body: '{}' }))}>Inspect pilots</button>
              </div>
              <label className="check"><input type="checkbox" checked={prereq} onChange={e => setPrereq(e.target.checked)} /> The prerequisites listed in each plan are in place on the target</label>
              <div className="actions">
                <button className="btn outline" type="button" disabled={busy || !prereq} onClick={() => void run(() => api(`/api/groups/${editing.id}/pilots/validate`, { method: 'POST', body: JSON.stringify({ acknowledgePrerequisites: true }) }))}>Validate pilots</button>
              </div>
              <label htmlFor="group-pilot-confirm">Type {editing.name} to deploy or clean up</label>
              <input id="group-pilot-confirm" value={pilotConfirm} onChange={e => setPilotConfirm(e.target.value)} autoComplete="off" />
              <label className="check"><input type="checkbox" checked={external} onChange={e => setExternal(e.target.checked)} /> For clean-up: external effects (data written, messages sent) have been reviewed with the owners</label>
              <div className="actions">
                <button className="btn outline" type="button" disabled={busy || pilotConfirm !== editing.name} onClick={() => void run(() => api(`/api/groups/${editing.id}/pilots/deploy`, { method: 'POST', body: JSON.stringify({ confirmGroup: pilotConfirm }) }))}>Deploy pilots</button>
                <button className="btn outline" type="button" disabled={busy || pilotConfirm !== editing.name || !external} onClick={() => void run(() => api(`/api/groups/${editing.id}/pilots/cleanup`, { method: 'POST', body: JSON.stringify({ confirmGroup: pilotConfirm, acknowledgeExternalState: true }) }))}>Clean up pilots</button>
              </div>
            </section>
          )}
          {editing && show('data') && editing.cutover?.state !== 'Completed' && (editing.sync || editing.volumes.items.some(v => v.method === 'rsync-copy' && v.decided)) && <SyncPanel group={editing} busy={busy} run={run} />}
          {editing && show('data') && editing.cutover?.state === 'Completed' && editing.volumes.count > 0 && <p className="hint">This group was cut over: its data is on the target, and the application writes there now. Nothing is copied to it any more. To move it once more, begin a new cutover first.</p>}
          {editing && show('data') && editing.cutover?.state !== 'Completed' && editing.volumes.items.some(v => v.method === 'rsync-copy') && (
            <section aria-label="Copies for this group">
              <h3>Copy by hand</h3>
              <p className="hint">The same copies, one step at a time, when you do not want them repeated for you. For the volumes whose decision is a direct copy (Rsync volume copy). Each claim keeps its own copy, attempts and log under Stateful data. Root copies in one namespace run one after another.</p>
              <label htmlFor="group-copy-mode">How the copy Pods run</label>
              <select id="group-copy-mode" value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
                <option value="relax">As root, relax Pod Security for each copy and put it back</option>
                <option value="root">As root (the namespaces already allow it)</option>
                <option value="nonRoot">Without root (ownership not preserved; owner-only files not copied)</option>
              </select>
              <div className="actions">
                <button className="btn outline" type="button" disabled={busy} onClick={() => void run(() => api(`/api/groups/${editing.id}/copies/prepare`, { method: 'POST', body: JSON.stringify({ nonRoot: mode === 'nonRoot', relaxPodSecurity: mode === 'relax' }) }))}>Prepare copies</button>
                <button className="btn outline" type="button" disabled={busy} onClick={() => void run(() => api(`/api/groups/${editing.id}/copies/seed`, { method: 'POST', body: '{}' }))}>Copy now, applications running</button>
              </div>
              <h3>Final copy for the group</h3>
              <p className="hint">Scale every application of the group to zero on the source first. Every claim is checked; if a Pod still uses any of them, nothing is started.</p>
              <label htmlFor="group-confirm">Type {editing.name} to confirm</label>
              <input id="group-confirm" value={confirm} onChange={e => setConfirm(e.target.value)} autoComplete="off" />
              <label className="check"><input type="checkbox" checked={stopped} onChange={e => setStopped(e.target.checked)} /> Every application of this group is stopped on the source and will not be started there again</label>
              <div className="actions">
                <button className="btn outline" type="button" disabled={busy || confirm !== editing.name || !stopped || editing.lastAction?.state === 'Running'} onClick={() => void run(() => api(`/api/groups/${editing.id}/copies/final`, { method: 'POST', body: JSON.stringify({ confirmGroup: confirm, writersStopped: stopped }) }), () => { setConfirm(''); setStopped(false); })}>Run final copy for the group</button>
              </div>
            </section>
          )}
          {editing && show('data') && editing.volumes.items.some(v => v.method === 'velero-kopia') && editing.cutover?.state !== 'Open' && editing.cutover?.state !== 'Completed' && (
            <section aria-label="Move with Velero">
              <h3>Move this group's volumes with Velero</h3>
              <p className="hint">In a cutover this move is started from the cutover's own step, "Volumes moved", once the application is checked as stopped: begin the cutover on the Cut over stage. Use this button only to move the volumes outside a cutover; the namespaces must then already exist on the target.</p>
              <p className="hint">For groups whose volumes are all decided as Velero with S3. One shot: with the applications stopped, the source backs up every claim in the group's namespaces and moves the data to S3; the target then restores the claims (not the workloads) with the StorageClass you chose. Velero works by namespace, so every claim in those namespaces must be part of the group. Needs Velero with data movement on both clusters, the read-only backup location on the target (scripts/velero-source-location.sh, once), and a Velero login on each cluster.</p>
              {(list.veleroLogins ?? []).some(l => !l.present) && (
                <div className="alert stack warn"><p>Velero logins still to create and add to the engine's kubeconfig:</p>
                  <ul className="plain">{(list.veleroLogins ?? []).filter(l => !l.present).map(l => <li key={l.side}><code>{l.command}</code></li>)}</ul></div>
              )}
              <label htmlFor="group-velero-confirm">Type {editing.name} to confirm</label>
              <input id="group-velero-confirm" value={veleroConfirm} onChange={e => setVeleroConfirm(e.target.value)} autoComplete="off" />
              <label className="check"><input type="checkbox" checked={veleroStopped} onChange={e => setVeleroStopped(e.target.checked)} /> Every application of this group is stopped on the source and will not be started there again (Velero move)</label>
              <div className="actions">
                <button className="btn outline" type="button" disabled={busy || veleroConfirm !== editing.name || !veleroStopped || editing.lastAction?.state === 'Running'} onClick={() => void run(() => api(`/api/groups/${editing.id}/velero`, { method: 'POST', body: JSON.stringify({ confirmGroup: veleroConfirm, writersStopped: veleroStopped }) }), () => { setVeleroConfirm(''); setVeleroStopped(false); })}>Back up and restore with Velero</button>
              </div>
            </section>
          )}
          {editing && show('cutover') && <GroupCutover group={editing} busy={busy} run={run} />}
          {show('edit') && <div className="actions">
            <button className="btn" type="submit" disabled={busy || !draft.name.trim() || outside.length > 0}>{draft.id ? 'Save group' : 'Create group'}</button>
            {!page && <button className="btn outline" type="button" onClick={() => setDraft(undefined)}>Cancel</button>}
            {editing && !editing.archivedAt && <button className="btn outline" type="button" disabled={busy} title="Puts the group away and keeps its record" onClick={() => void run(() => api(`/api/groups/${editing.id}/archive`, { method: 'POST' }), () => { setDraft(undefined); onClose?.(); })}>Archive group</button>}
            {editing?.archivedAt && <button className="btn outline" type="button" disabled={busy} onClick={() => void run(() => api(`/api/groups/${editing.id}/unarchive`, { method: 'POST' }))}>Restore group</button>}
            {draft.id && <button className="btn outline" type="button" disabled={busy} onClick={() => { if (window.confirm(deleteQuestion(editing))) void run(() => api(`/api/groups/${draft.id}`, { method: 'DELETE' }), () => { setDraft(undefined); onClose?.(); }); }}>Delete group</button>}
          </div>}
        </form>
      )}
    </details>
  );
}
