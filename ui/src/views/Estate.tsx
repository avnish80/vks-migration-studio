import { useEffect, useRef, useState } from 'react';
import { api, type Project } from '../api';
import { addUnsavedGuard, navigate } from '../router';
import { ProjectView } from './Project';
import { formatTime } from '../time';

export function Estate({ projectId, tab, groupId }: { projectId: string | null; tab?: string | null; groupId?: string | null }) {
  if (projectId) return <ProjectView key={projectId} id={projectId} tab={tab} groupId={groupId} />;
  return <ProjectList />;
}

function ProjectList() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const load = () => api<{ items: Project[] }>('/api/projects').then(r => setProjects(r.items), e => setError(e.message));
  useEffect(() => { void load(); }, []);

  const all = projects ?? [];
  const sum = (pick: (s: NonNullable<Project['summary']>) => number) => all.reduce((n, p) => n + (p.summary ? pick(p.summary) : 0), 0);
  const open = (p: Project) => navigate(`/estate?project=${encodeURIComponent(p.id)}`);
  return (
    <>
      <header>
        <div><h1>Estate</h1><p className="lede">Move Kubernetes applications to VKS a group at a time: assess, pilot, move the data, cut over.</p></div>
        {!creating && <button className="btn" onClick={() => setCreating(true)}>New project</button>}
      </header>
      {error && <div className="alert error" role="alert">{error}</div>}
      {creating && <NewProject onDone={created => { setCreating(false); if (created) void load(); }} />}
      {projects && projects.length === 0 && !creating && (
        <>
          <ol className="journey" aria-label="How a migration runs">
            {JOURNEY.map(([title, text], i) => <li key={title}><span className="journey-n" aria-hidden="true">{i + 1}</span><strong>{title}</strong><span className="hint">{text}</span></li>)}
          </ol>
          <div className="card empty">
            <h3>No migration projects yet</h3>
            <p>A project groups one source cluster, one VKS target and the workloads you move between them.</p>
            <button className="btn outline" onClick={() => setCreating(true)}>Create your first project</button>
          </div>
        </>
      )}
      {projects && projects.length > 0 && (
        <>
          <div className="tiles" aria-label="Summary">
            <div className="tile"><div className="k">Projects</div><div className="v">{projects.length}</div></div>
            <div className="tile"><div className="k">Application groups</div><div className="v">{sum(s => s.groups)}</div></div>
            <div className="tile"><div className="k">Groups cut over</div><div className="v">{sum(s => s.cutOver)}</div></div>
            <div className="tile"><div className="k">Cutovers in progress</div><div className="v">{sum(s => s.cutoversOpen)}</div></div>
          </div>
          <div className="project-cards">
            {projects.map(p => {
              const s = p.summary, share = s && s.groups > 0 ? Math.round((s.cutOver / s.groups) * 100) : 0;
              return (
                <article key={p.id} className="card project-card clickable" onClick={() => open(p)}>
                  <h3><a href={`/estate?project=${encodeURIComponent(p.id)}`} onClick={e => { e.preventDefault(); e.stopPropagation(); open(p); }}>{p.name}</a></h3>
                  {p.description && <p className="hint">{p.description}</p>}
                  <div className="route">
                    <span className={s?.source ? 'mono' : 'hint'}>{s?.source ?? 'No source cluster'}</span>
                    <span className="route-arrow" aria-label="to">→</span>
                    <span className={s?.target ? 'mono' : 'hint'}>{s?.target ?? 'No VKS target'}</span>
                  </div>
                  {s && s.groups > 0 ? (
                    <>
                      <div className="meter" role="img" aria-label={`${s.cutOver} of ${s.groups} groups cut over`}><span style={{ width: `${share}%` }} /></div>
                      <p className="hint">{s.cutOver} of {s.groups} group{s.groups === 1 ? '' : 's'} cut over{s.cutoversOpen ? ` · ${s.cutoversOpen} cutover${s.cutoversOpen === 1 ? '' : 's'} in progress` : ''}{s.archived ? ` · ${s.archived} archived` : ''}</p>
                    </>
                  ) : <p className="hint">{s?.inventoryAt ? 'Inventory collected. Next: put the applications into groups.' : 'Next: choose the clusters and collect an inventory.'}</p>}
                  <p className="hint">{s?.inventoryAt ? `Source inventory ${formatTime(s.inventoryAt)}${s.resources ? ` · ${s.resources} objects` : ''}` : `Created ${new Date(p.createdAt).toLocaleDateString()}`}</p>
                </article>
              );
            })}
          </div>
        </>
      )}
    </>
  );
}

const JOURNEY = [
  ['Assess', 'Collect the source inventory and see what will not carry over.'],
  ['Group', 'Put the workloads that move together into a group.'],
  ['Pilot', 'Run one replica on the target and smoke-test it.'],
  ['Move data', 'Copy the volumes, or move them with Velero.'],
  ['Cut over', 'Stop the source, bring up the target, switch traffic.'],
] as const;

function NewProject({ onDone }: { onDone: (created: boolean) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const dirty = useRef(false);
  dirty.current = name.trim() !== '' || description.trim() !== '';
  useEffect(() => addUnsavedGuard(() => dirty.current), []);

  const submit = async () => {
    setBusy(true); setError(undefined);
    try {
      await api('/api/projects', { method: 'POST', body: JSON.stringify(description.trim() ? { name, description } : { name }) });
      dirty.current = false; onDone(true);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not create the project.'); }
    finally { setBusy(false); }
  };

  return (
    <form className="card" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <h3>New project</h3>
      {error && <div className="alert error" role="alert">{error}</div>}
      <label htmlFor="pname">Name</label>
      <input id="pname" value={name} maxLength={100} onChange={e => setName(e.target.value)} autoFocus />
      <label htmlFor="pdesc">Description <span className="hint">(optional)</span></label>
      <textarea id="pdesc" value={description} maxLength={2000} onChange={e => setDescription(e.target.value)} />
      <div className="actions">
        <button className="btn" type="submit" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create project'}</button>
        <button className="btn outline" type="button" onClick={() => { if (!dirty.current || window.confirm('Discard this project?')) { dirty.current = false; onDone(false); } }}>Cancel</button>
      </div>
    </form>
  );
}
