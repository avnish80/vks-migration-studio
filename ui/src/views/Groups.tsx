import { SyncPanel } from './SyncPanel';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { formatTime } from '../time';
import { COPY_WORDS } from '../groupStage';
import { GroupCutover } from './GroupCutover';
import { Command } from './parts';
import { GroupPilot } from './GroupPilot';
import { GroupRehearsal } from './GroupRehearsal';
import { api, ApiError, type AppGroup, type GroupList, type GroupSuggestion, type Workload } from '../api';

const METHOD_LABEL: Record<string, string> = { 'app-replication': 'application replication', 'fcd-adoption': 'zero-copy adoption', 'vmotion-adoption': 'vMotion, then adoption', 'rsync-copy': 'keep in sync', 'velero-kopia': 'Velero' };
const scopeText = (g: { scope: string; namespace: string | null; namespaces: string[] }) =>
  g.scope === 'namespace' ? `One namespace: ${g.namespace}` : `Several namespaces${g.namespaces.length ? `: ${g.namespaces.join(', ')}` : ''}`;
const counts = (o: Record<string, number>, label: (k: string) => string = k => k) => Object.entries(o).map(([k, n]) => `${n} ${label(k)}`).join(', ');

const ACTION_LABEL: Record<string, string> = { sync: 'Syncing turned on', prepare: 'Getting the copies ready', seed: 'Copy', final: 'Final copy', velero: 'Move with Velero', 'cutover-capture': 'Cutover: capture the objects', 'cutover-frozen': 'Cutover: application stopped', 'cutover-bringup': 'Cutover: bring up on the target', 'cutover-check': 'Cutover: check the target', 'rehearsal-up': 'Rehearsal: start', 'rehearsal-check': 'Rehearsal: look again', 'rehearsal-ended': 'Rehearsal: check that it is gone', 'pilot-plan': 'Pilot: plan', 'pilot-validate': 'Pilot: check the target', 'pilot-deploy': 'Pilot: start on the target', 'pilot-inspect': 'Pilot: look at the target', 'pilot-cleanup': 'Pilot: clean up' };
const PILOT_BUSY = ['Validating', 'Deploying', 'Observing', 'Inspecting', 'Cleaning'];
const OUTCOME_LABEL: Record<string, string> = { created: 'ready to copy', planned: 'planned', blocked: 'something to solve first', started: 'started', skipped: 'skipped', refused: 'refused', ready: 'checks passed', restored: 'restored on the target', failed: 'failed' };

interface Draft { id?: string; name: string; scope: 'namespace' | 'multi'; namespace: string; members: Set<string> }

/**
 * Application groups: workloads planned and migrated together, kept to one namespace or spanning
 * several. Planning only: a group changes nothing on a cluster.
 */
/** What deleting a group removes, said before it is removed. Nothing on a cluster is touched. */
export function deleteQuestion(g: AppGroup | undefined): string {
  const record = g?.cutover ? ` This group has a cutover on record (${g.cutover.state === 'Completed' ? 'completed' : g.cutover.state === 'RolledBack' ? 'rolled back' : g.cutover.state === 'StartedOver' ? 'completed, then started over' : g.cutover.state.toLowerCase()}): its steps and rollback commands are removed too. Archive the group instead to keep them.` : '';
  return `Delete this group? Its history is removed from the Studio.${record} Its workloads, plans, decisions and copies stay, and nothing changes on a cluster.`;
}

/** An action that finished without doing anything: every item was skipped. */
export const nothingDone = (a: { kind?: string; state: string; items: { outcome: string }[] }) => a.kind !== 'sync' && a.state === 'Done' && a.items.length > 0 && a.items.every(i => i.outcome === 'skipped');
/** On a group's page the last action is shown with the stage it belongs to; the cutover reports at its own steps. */
export function showLast(kind: string, stage: GroupPageStage | undefined): boolean {
  if (!stage) return true;
  const of = kind.startsWith('cutover-') || kind.startsWith('rehearsal-') ? 'cutover' : kind.startsWith('pilot-') ? 'pilot' : 'data';
  return stage !== 'cutover' && stage !== 'edit' && of === stage;
}

export type GroupPageStage = 'pilot' | 'data' | 'cutover' | 'edit';

/**
 * What holds the view. On a group's page it is the open stage's work, under the stage's name: the
 * stages are chosen above it, so it does not fold. The list of groups on a project folds away.
 */
function Shell({ page, summary, children }: { page?: string; summary: ReactNode; children: ReactNode }) {
  return page
    ? <section className="card stage-card" aria-label={`Stage: ${page}`}><p className="eyebrow">{page}</p>{children}</section>
    : <details className="card" open><summary>{summary}</summary>{children}</details>;
}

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
  // A refusal can come with the command that settles it.
  const [errorCommand, setErrorCommand] = useState<string>();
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
  const active = !!list?.items.some(g => g.lastAction?.state === 'Running' || g.rehearsal?.state === 'Starting' || (g.sync?.state === 'On' && !g.sync.held) || 'Seeding' in g.volumes.copies || 'Finalizing' in g.volumes.copies || PILOT_BUSY.some(s => s in (g.pilots ?? {})));
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => { void load(); }, 4000);
    return () => clearInterval(t);
  }, [active, load]);
  const [mode, setMode] = useState<'root' | 'relax' | 'nonRoot'>('relax');

  const run = async (work: () => Promise<unknown>, done?: () => void) => {
    setBusy(true); setError(undefined); setErrorCommand(undefined);
    try { await work(); done?.(); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : 'The request failed.'); setErrorCommand(e instanceof ApiError ? e.command : undefined); }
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
  // A group is worked on from its own page; the list of groups only defines them.
  const show = (part: GroupPageStage) => page ? page.stage === part : part === 'edit';
  const methods = [...new Set((editing?.volumes.items ?? []).map(v => v.method))];
  const allDecided = !!editing && editing.volumes.count > 0 && editing.volumes.decided >= editing.volumes.count;
  const direct = methods.length === 1 && methods[0] === 'rsync-copy', velero = methods.length === 1 && methods[0] === 'velero-kopia', mixed = methods.length > 1;
  // In a one-namespace group only that namespace's workloads can be chosen; members outside it stay listed so they can be removed.
  const choices = draft ? applications.filter(w => draft.scope === 'multi' || w.namespace === draft.namespace || draft.members.has(w.resource)) : [];
  const outside = draft && draft.scope === 'namespace' ? [...draft.members].filter(m => m.split('/')[0] !== draft.namespace) : [];
  const toggle = (resource: string) => setDraft(d => { if (!d) return d; const members = new Set(d.members); if (members.has(resource)) members.delete(resource); else members.add(resource); return { ...d, members }; });

  return (
    <Shell page={page ? { pilot: 'Pilot', data: 'Data', cutover: 'Cutover', edit: 'Edit group' }[page.stage] : undefined} summary={<><strong>Application groups</strong> <span className="hint">{list.items.length} group{list.items.length === 1 ? '' : 's'} · {list.ungrouped} of {list.applications} applications not in a group · actions run only when you start them</span></>}>
      {error && <div className="alert stack error" role="alert"><p>{error}</p>{errorCommand && <Command text={errorCommand} />}</div>}
      {!page && list.items.length > 0 && (
        <table className="spaced">
          <thead><tr><th>Group</th><th>Scope</th><th>Workloads</th><th>Pilots</th><th>Volumes</th><th>Data</th><th></th></tr></thead>
          <tbody>
            {list.items.filter(g => !g.archivedAt).map(g => (
              <tr key={g.id}>
                <td><strong>{g.name}</strong></td>
                <td>{scopeText(g)}</td>
                <td>{g.summary.workloads}{g.summary.blocked ? <span className="text-danger"> · {g.summary.blocked} blocked</span> : ''}{g.summary.review ? ` · ${g.summary.review} to review` : ''}{g.summary.missing ? <span className="text-danger"> · {g.summary.missing} no longer in the inventory</span> : ''}</td>
                <td>{Object.keys(g.pilots ?? {}).length === 0 ? '—' : counts(g.pilots ?? {}, k => k === 'No plan' ? 'not planned' : k)}</td>
                <td>{g.volumes.count === 0 ? '—' : <>{g.volumes.count} · {g.volumes.gib} GiB<div className="hint">{g.volumes.decided} of {g.volumes.count} with a method · {counts(g.volumes.byMethod, k => METHOD_LABEL[k] ?? k)}</div></>}</td>
                <td>{g.volumes.count === 0 ? '—' : counts(g.volumes.copies, k => k === 'No copy' ? 'not started' : COPY_WORDS[k] ?? k)}</td>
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
          {editing && show('data') && editing.cutover?.state !== 'Completed' && editing.logins.some(l => l.present === false) && (
            <div className="alert stack warn" role="status">
              <p><strong>Before anything can be copied, the engine needs data logins</strong> for {[...new Set(editing.logins.filter(l => l.present === false).map(l => `${l.namespace} (${l.side})`))].join(', ')}.</p>
              {editing.loginCommand
                ? <><p>One command creates them on both clusters, adds them to the engine's kubeconfig and checks what they may do. Run it where your admin contexts are, in the folder of this repository, then reload this page.</p><Command text={editing.loginCommand} /></>
                : <ul className="plain">{editing.logins.filter(l => l.present === false).map(l => <li key={`${l.namespace}/${l.side}`}><code>{l.command}</code></li>)}</ul>}
              {editing.loginCommand && <p className="hint">Leave out <span className="mono">--allow-pod-security</span> if the copy will run without root, or the namespaces already allow root. If a namespace is not on the target yet, the command says so; add <span className="mono">--create-target-namespaces</span> to have it created with the source's Pod Security labels. The Studio itself creates no login and holds no admin rights.</p>}
            </div>
          )}
          {editing && editing.lastAction && showLast(editing.lastAction.kind, page?.stage) && (
            <div className={`alert stack ${editing.lastAction.state === 'Refused' || editing.lastAction.state === 'Failed' || nothingDone(editing.lastAction) ? 'warn' : 'info'}`} role="status">
              <p>Last: {ACTION_LABEL[editing.lastAction.kind] ?? editing.lastAction.kind} · {editing.lastAction.state === 'Running' ? 'running…' : nothingDone(editing.lastAction) ? 'nothing was done' : editing.lastAction.state === 'Done' ? (editing.lastAction.kind === 'sync' ? 'accepted' : 'done') : editing.lastAction.state === 'Failed' ? 'failed' : 'refused, nothing was changed'} · {formatTime(editing.lastAction.at)}{editing.lastAction.note ? ` · ${editing.lastAction.note}` : ''}</p>
              <ul className="plain">{editing.lastAction.items.filter(i => !(editing.lastAction?.kind === 'sync' && i.outcome === 'created' && !i.message)).map(i => <li key={i.claimId}>{i.namespace}/{i.claim}: {OUTCOME_LABEL[i.outcome] ?? i.outcome}{i.message ? ` · ${i.message}` : ''}</li>)}</ul>
            </div>
          )}
          {editing && show('pilot') && (editing.cutover?.state === 'Open'
            ? <p className="hint">A cutover of this group is in progress. A pilot would use the names the cutover brings up, so it waits until the cutover is closed.</p>
            : <GroupPilot group={editing} busy={busy} run={run} />)}
          {editing && show('data') && editing.volumes.count === 0 && <p className="hint">This group has no volumes, so there is no data to move. Its next stage is the cutover.</p>}
          {editing && show('data') && editing.cutover?.state === 'Completed' && editing.volumes.count > 0 && <p className="hint">This group was cut over: its data is on the target, and the application writes there now. Nothing is copied to it any more. To move it once more, begin a new cutover first.</p>}
          {editing && show('data') && editing.cutover?.state !== 'Completed' && (editing.sync || editing.volumes.items.some(v => v.method === 'rsync-copy' && v.decided)) && <SyncPanel group={editing} busy={busy} run={run} />}
          {editing && show('data') && editing.volumes.count > 0 && !allDecided && !editing.sync && editing.cutover?.state !== 'Completed' && <p className="hint">Choose how the data moves first, in the comparison above. What the chosen method needs then appears here.</p>}
          {editing && show('data') && editing.cutover?.state !== 'Completed' && allDecided && velero && (
            <section aria-label="Move with Velero">
              <h3>These volumes move inside the cutover</h3>
              <p>With Velero there is nothing to copy before. Once the application is stopped, the cutover backs up every claim of the group's namespaces to S3 and restores the claims on the target with the StorageClass you chose. The application is stopped for the whole move.</p>
              {(list.veleroLogins ?? []).some(l => !l.present) && (
                <div className="alert stack warn"><p>Create these Velero logins first and add them to the engine's kubeconfig:</p>
                  <ul className="plain">{(list.veleroLogins ?? []).filter(l => !l.present).map(l => <li key={l.side}><code>{l.command}</code></li>)}</ul></div>
              )}
              <p className="hint">Needs Velero with data movement on both clusters and the read-only backup location on the target (scripts/velero-source-location.sh, once).</p>
            </section>
          )}
          {editing && show('data') && editing.cutover?.state !== 'Completed' && allDecided && !direct && !velero && (
            <section aria-label="Volumes moved one by one">
              <h3>These volumes are moved one by one</h3>
              <p>{mixed ? 'The volumes of this group were given different methods.' : `The method chosen for this group (${METHOD_LABEL[methods[0] ?? ''] ?? methods[0]}) is run for one volume at a time.`} Open each volume on the project's Volumes tab; the cutover goes on once they are all moved.</p>
            </section>
          )}
          {editing && show('data') && editing.cutover?.state !== 'Completed' && editing.volumes.items.some(v => v.method === 'rsync-copy' && v.decided) && !editing.sync && (
            <details>
              <summary>More options: copy once, without a schedule</summary>
              <p className="hint">For a single copy while the application runs, when you do not want it repeated. The final copy, with the application stopped, is always run from the cutover. The source volumes are mounted read-only and never changed.</p>
              <label htmlFor="group-copy-mode">How the copy Pods run</label>
              <select id="group-copy-mode" value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
                <option value="relax">As root, relax Pod Security for each copy and put it back</option>
                <option value="root">As root (the namespaces already allow it)</option>
                <option value="nonRoot">Without root (ownership not preserved; owner-only files not copied)</option>
              </select>
              <div className="actions">
                <button className="btn outline" type="button" disabled={busy} onClick={() => void run(async () => { await api(`/api/groups/${editing.id}/copies/prepare`, { method: 'POST', body: JSON.stringify({ nonRoot: mode === 'nonRoot', relaxPodSecurity: mode === 'relax' }) }); await api(`/api/groups/${editing.id}/copies/seed`, { method: 'POST', body: '{}' }); })}>Copy once now</button>
              </div>
            </details>
          )}
          {editing && show('cutover') && editing.cutover?.state !== 'Open' && editing.cutover?.state !== 'Completed' && <GroupRehearsal group={editing} busy={busy} run={run} />}
          {editing && show('cutover') && <GroupCutover group={editing} busy={busy} run={run} held={editing.rehearsal && editing.rehearsal.state !== 'Ended' ? 'A rehearsal of this group is on the target. End it above; then the cutover can begin.' : undefined} />}
          {show('edit') && <div className="actions">
            <button className="btn" type="submit" disabled={busy || !draft.name.trim() || outside.length > 0}>{draft.id ? 'Save group' : 'Create group'}</button>
            {!page && <button className="btn outline" type="button" onClick={() => setDraft(undefined)}>Cancel</button>}
            {editing && !editing.archivedAt && <button className="btn outline" type="button" disabled={busy} title="Puts the group away and keeps its record" onClick={() => void run(() => api(`/api/groups/${editing.id}/archive`, { method: 'POST' }), () => { setDraft(undefined); onClose?.(); })}>Archive group</button>}
            {editing?.archivedAt && <button className="btn outline" type="button" disabled={busy} onClick={() => void run(() => api(`/api/groups/${editing.id}/unarchive`, { method: 'POST' }))}>Restore group</button>}
            {draft.id && <button className="btn outline" type="button" disabled={busy} onClick={() => { if (window.confirm(deleteQuestion(editing))) void run(() => api(`/api/groups/${draft.id}`, { method: 'DELETE' }), () => { setDraft(undefined); onClose?.(); }); }}>Delete group</button>}
          </div>}
        </form>
      )}
    </Shell>
  );
}
