import { useState } from 'react';
import { api, type AppGroup } from '../api';
import { behind, finalCopyNote, nodesLine, progressLine } from './SyncPanel';
import { Command, More } from './parts';

const SOURCES: { value: 'velero' | 'gitops' | 'manual'; label: string; hint: string }[] = [
  { value: 'velero', label: 'The Studio brings it up, with Velero', hint: 'It backs up the namespaces\' objects while the application runs and restores them on the target after the data. Secrets and configuration go through your S3 bucket, never through the Studio. The group must cover its whole namespaces.' },
  { value: 'gitops', label: 'GitOps deploys it', hint: 'You sync the application to the target with Argo CD or Flux. The Studio deploys nothing; it checks the result.' },
  { value: 'manual', label: 'I deploy it myself', hint: 'You apply the manifests on the target. The Studio deploys nothing; it checks the result.' },
];
const STATE: Record<string, string> = { Open: 'in progress', Completed: 'completed', RolledBack: 'rolled back', Abandoned: 'abandoned', StartedOver: 'completed, then started over' };
const RUN: Record<string, string> = { capture: 'Capture the objects', frozen: 'Check that it is stopped', bringup: 'Bring up on the target', check: 'Check the target' };
/** A question before a step that changes something. It is asked where the step is listed (`at`), not at the end of the page. */
interface Ask { at: string; title: string; text: string; yes: string; work: () => Promise<unknown> }

/** After a completed cutover, beginning another one is kept out of the way. */

/**
 * Cutover of a group: the real move, as one sequence. Each step is run, and reports, where it is
 * listed; steps that change something ask first. The engine stops nothing on the source and
 * switches no traffic.
 */
export function GroupCutover({ group, busy, run, held }: { group: AppGroup; busy: boolean; /** Why a cutover cannot begin right now, when something else has to end first. */ held?: string; run: (work: () => Promise<unknown>, done?: () => void) => Promise<void> }) {
  const [source, setSource] = useState<'velero' | 'gitops' | 'manual'>('velero');
  const [ask, setAsk] = useState<Ask>();
  const [mode, setMode] = useState<'relax' | 'root' | 'nonRoot'>('relax');
  const [removed, setRemoved] = useState(false);
  const c = group.cutover ?? null, open = c?.state === 'Open';
  const last = group.lastAction ?? null, running = last?.state === 'Running';
  const post = (path: string, body?: object) => api(`/api/groups/${group.id}${path}`, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
  const step = (key: string) => c?.steps.find(s => s.key === key);
  const idle = !busy && !running;
  // The volumes move by the method that was decided for them; a group has one way when they all agree.
  const methods = [...new Set((group.volumes?.items ?? []).map(v => v.method))];
  const move = methods.length === 1 && methods[0] === 'velero-kopia' ? { label: 'Move the volumes with Velero', path: '/velero', text: 'One Velero backup of every claim in the group\'s namespaces on the source, moved to S3, and one restore of the claims on the target. This takes minutes per volume.' }
    : methods.length === 1 && methods[0] === 'rsync-copy' ? { label: 'Run the final copy', path: '/copies/final', text: 'The final copy of every prepared volume of the group. Files on the target that are no longer on the source are deleted there.' } : null;
  // What the last action says belongs to the step that started it.
  const mine = (key: string) => last && (last.kind === `cutover-${key}` || (key === 'data' && (last.kind === 'velero' || last.kind === 'final'))) ? last : null;
  const confirmed = () => { const a = ask; setAsk(undefined); if (a) void run(a.work); };
  const dialog = ask && (
    <div className="alert stack info" role="alertdialog" aria-label={ask.title}>
      <p><strong>{ask.title}</strong> for group {group.name}</p>
      <p>{ask.text}</p>
      <div className="actions"><button className="btn" type="button" onClick={confirmed}>{ask.yes}</button> <button className="btn outline" type="button" onClick={() => setAsk(undefined)}>Cancel</button></div>
    </div>
  );
  const managed = c?.managed ?? [];
  const operators = [...new Set(managed.filter(m => m.by === 'operator').map(m => m.kind))].sort();
  // A direct copy needs a prepared copy for every volume before its final copy can run.
  const unprepared = (group.volumes?.items ?? []).filter(v => v.method === 'rsync-copy' && !v.copy).length;
  // A pass of the sync that is still running holds the claim: the final copy follows it.
  const copying = (group.volumes?.items ?? []).filter(v => v.copy === 'Seeding').length;
  const finishing = (group.volumes?.items ?? []).filter(v => v.copy === 'Finalizing').length, unfinished = (group.volumes?.items ?? []).filter(v => v.copy === 'FinalFailed').map(v => `${v.namespace}/${v.name}`);
  const traffic = (c?.addresses ?? []).filter(a => !a.monitoring), scraped = (c?.addresses ?? []).filter(a => a.monitoring);

  return (
    <section aria-label="Cutover" className="stage-part">
      <h3>Cut over this group <span className="tag">the real move</span></h3>
      <p className="lead">One step at a time. You stop the application on the source and switch traffic; the Studio checks, moves the data and, if you choose so, brings the application up. It stops nothing, deletes nothing and switches no traffic.</p>
      {c && !open && <p>Last cutover: {STATE[c.state] ?? c.state}{c.closedAt ? ` · ${new Date(c.closedAt).toLocaleString()}` : ''}</p>}
      {c?.state === 'Completed' && (
        <More title="Cleaning up the source afterwards">
          <p className="hint">The engine removes nothing on the source; this is the order that works when you do. Remove the application first and wait until it is gone, and only then an operator that manages it: an operator that is removed first leaves its application stuck while it is being deleted. {operators.length > 0 ? `In this group that operator runs ${operators.join(', ')}. ` : ''}Volumes kept by a Retain policy stay until you delete their claims; that removes the source copy of the data, so do it last. Backups this group made in Velero expire on their own; to remove one sooner, create a DeleteBackupRequest for it, which also removes its data from S3.</p>
        </More>
      )}
      {c && !open && c.rollback.length > 0 && (
        <More title="Rollback commands of the last cutover, for reference">
          <p className="hint">The engine runs none of these. They remove what runs on the target; Services, ConfigMaps, Secrets and volumes stay there. Whatever was written on the target since it came up is not on the source.</p>
          <Command text={c.rollback.join('\n')} label="Copy the rollback commands" />
        </More>
      )}
      {!open && held && <p className="hint">{held}</p>}
      {!open && !held && c?.state !== 'Completed' && (
        <>
          <fieldset className="options"><legend>How the application gets onto the target</legend>
            {SOURCES.map(s => <label key={s.value} className={`option${source === s.value ? ' on' : ''}`}><input type="radio" name="cutover-source" checked={source === s.value} onChange={() => setSource(s.value)} /><span><strong>{s.label}</strong><span className="hint">{s.hint}</span></span></label>)}
          </fieldset>
          <div className="actions"><button className="btn" type="button" disabled={!idle} onClick={() => void run(() => post('/cutover', { source }))}>Begin cutover</button><span className="hint">Beginning changes nothing on either cluster: it opens the list of steps. The downtime starts only when you stop the application.</span></div>
        </>
      )}
      {c?.state === 'Completed' && group.loginRemoveCommand && (
        <section aria-label="Remove the data logins">
          <h4>Take the data logins away</h4>
          <p className="hint">The logins this group's copies used never expire. When nothing more is to be copied or compared for these namespaces, this one command removes their service accounts, tokens and rights on both clusters, and their entries in the engine's kubeconfig. Run it where your admin contexts are, in the folder of this repository. It touches nothing of the application, its namespaces or its volumes; the Studio itself removes nothing.</p>
          <Command text={group.loginRemoveCommand} />
          <p className="hint">Keep them if you will move this group once more, below.</p>
        </section>
      )}
      {c?.state === 'Completed' && (
        <section aria-label="Start over">
          <h4>Move this group once more</h4>
          <p className="hint">For a test you want to repeat, or an application that was taken back to the source. Starting over keeps the completed cutover on record and treats the group as not moved: what was copied before is out of date, and the group can be synced, rehearsed and cut over again from the beginning. It changes nothing on a cluster.</p>
          <ol className="numbered hint">
            <li>Take the application back yourself: remove it from the target and start it on the source again.{c.rollback.length > 0 ? ' The rollback commands of the last cutover, above, do that; the engine runs none of them.' : ''} Whatever was written on the target since it came up is not on the source.</li>
            <li>Leave the namespaces on the target in place. The data logins' rights live in them: if a namespace was deleted, run the login command on the Data stage again with <span className="mono">--create-target-namespaces</span> before the next copy.</li>
            <li>Tick the box and start over. The Data stage then begins again with a first pass.</li>
          </ol>
          <label className="check"><input type="checkbox" checked={removed} onChange={e => setRemoved(e.target.checked)} /> The application no longer runs on the target, and runs on the source again</label>
          <div className="actions"><button className="btn outline" type="button" disabled={!idle || !removed} onClick={() => void run(() => post('/cutover/start-over', { confirmGroup: group.name, targetRemoved: true }), () => setRemoved(false))}>Start over</button><span className="hint">The volumes on the target stay; the next copy brings them up to date and removes what is no longer on the source.</span></div>
        </section>
      )}
      {c && open && (
        <>
          {c.problem && <div className="alert warn" role="status">{c.problem}</div>}
          <ol className="checklist">
            {c.steps.map(s => {
              const act = mine(s.key), isNext = s.status === 'ready';
              // The step that is open now: the one that is ready, or the data once the application is stopped.
              const now = isNext || (s.key === 'data' && s.status === 'blocked' && step('frozen')?.status === 'done');
              const again = s.status === 'done' && (s.key === 'frozen' || s.key === 'check');
              return (
                <li key={s.key} className={s.status === 'done' || s.status === 'not-needed' ? 'done' : now ? 'now' : 'later'} aria-current={now ? 'step' : undefined}>
                  <strong>{s.title}</strong> <span className={`badge ${s.status === 'done' ? 'ok' : now ? 'warn' : ''}`}>{s.status === 'done' ? 'done' : s.status === 'not-needed' ? 'not needed' : now ? 'now' : 'later'}</span>
                  {s.at && <span className="hint"> {new Date(s.at).toLocaleString()}</span>}
                  {/* A step that is not yet due says why it waits; what it will do is one click away. */}
                  {s.status === 'done' || s.status === 'not-needed' || now
                    ? <p className="hint">{s.status !== 'done' && s.blocked && !(s.key === 'data' && move && step('frozen')?.status === 'done') ? s.blocked : s.detail}</p>
                    : <>{s.blocked && <p className="hint">{s.blocked}</p>}{s.detail && s.detail !== s.blocked && <More title="What this step does"><p className="hint">{s.detail}</p></More>}</>}
                  {act?.state === 'Running' && <p role="status">Running… {act.note}</p>}
                  {act && (act.state === 'Refused' || act.state === 'Failed') && s.status !== 'done' && <div className="alert warn" role="status">{act.state === 'Refused' ? 'Refused, nothing was changed: ' : 'Failed: '}{act.note}</div>}
                  {s.key === 'frozen' && s.status !== 'done' && (c.stop?.length ?? 0) > 0 && (
                    <More title="Commands to stop it on the source" open={isNext}>
                      <p className="hint">You run these, in this order; the engine does not. {managed.length > 0 ? 'A line that starts with # names what manages part of this group and would start it again: deal with that first.' : 'If an operator or a GitOps tool manages a workload, stop it there, or it is started again.'}</p>
                      <Command text={(c.stop ?? []).join('\n')} label="Copy the commands to stop it" />
                    </More>
                  )}
                  {s.key === 'bringup' && isNext && c.source !== 'velero' && (
                    <p className="hint">Deploy from your own manifests or Git, not from a plain <span className="mono">kubectl get -o yaml</span> of the source: that carries the source's resourceVersion, uid and cluster IP, and an apply over an existing object is refused. Secrets and ConfigMaps are yours to carry; the engine never reads them.</p>
                  )}
                  {s.key === 'bringup' && isNext && c.source !== 'velero' && (group.volumes?.count ?? 0) > 0 && (
                    <p className="hint">The moved volumes are picked up only when the application asks for claims of the same names, in the same namespaces: keep the installation's name, namespace, replica count and volume sizes as on the source. {operators.length > 0 ? `On the source ${operators.join(', ')} ${operators.length > 1 ? 'are' : 'is'} run by an operator: install that operator on the target first and wait until it runs, then the application. ` : ''}An add-on or Helm form may default to another namespace; check it before you install. Afterwards the claims on the target must still be the same ones, not new and empty.</p>
                  )}
                  {s.key === 'data' && s.status !== 'done' && finishing === 0 && unfinished.length > 0 && <div className="alert warn" role="status">The final copy failed for {unfinished.join(', ')}. The reason and the log are with the volume, on the project's Volumes tab. Run the final copy again when it is solved.</div>}
                  {s.key === 'data' && s.status !== 'done' && finishing === 0 && group.sync && move?.path === '/copies/final' && <p className="hint">{group.sync.asOf ? `Kept in sync: the target is ${behind(group.sync.asOf)}. ${finalCopyNote(group.sync)}` : 'The first pass has not finished for every volume: the final copy will have to copy the rest while the application is stopped.'}</p>}
                  {RUN[s.key] && (isNext || again) && !(s.key === 'bringup' && c.source !== 'velero') && (
                    <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => void run(() => post(`/cutover/${s.key}`))}>{again ? `${RUN[s.key]} again` : RUN[s.key]}</button></div>
                  )}
                  {s.key === 'data' && s.status === 'blocked' && step('frozen')?.status === 'done' && (move
                    ? finishing > 0
                      ? <><p role="status">Final copy running: {finishing} volume{finishing === 1 ? '' : 's'} still to finish. Leave the application stopped, and do not start it on the target yet.</p>
                        <ul className="plain hint">{(group.volumes?.items ?? []).filter(v => v.copy === 'Finalizing' && v.running).map(v => <li key={v.id}><span className="mono">{v.namespace}/{v.name}</span> {progressLine(v.running!)}{nodesLine(v.running!) ? ` · ${nodesLine(v.running!)}` : ''}</li>)}</ul></>
                      : unprepared > 0 && move.path === '/copies/final'
                      ? <>
                          <p className="hint">{unprepared} volume{unprepared === 1 ? ' was' : 's were'} not synced before, so {unprepared === 1 ? 'it is' : 'they are'} copied in full now, while the application is stopped. The data logins for these namespaces are needed.</p>
                          <label htmlFor="cutover-copy-mode">How the copy Pods run</label>
                          <select id="cutover-copy-mode" value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
                            <option value="relax">As root, relax Pod Security for the copy and put it back</option>
                            <option value="root">As root (the namespaces already allow it)</option>
                            <option value="nonRoot">Without root (ownership not preserved; owner-only files not copied)</option>
                          </select>
                          <div className="actions"><button className="btn" type="button" disabled={!idle} onClick={() => setAsk({ at: 'data', title: move.label, text: 'Every volume of the group is copied to the target. The Studio checked that the application is stopped on the source; it must stay stopped.', yes: move.label, work: async () => { await post('/copies/prepare', { nonRoot: mode === 'nonRoot', relaxPodSecurity: mode === 'relax' }); await post(move.path, { confirmGroup: group.name, writersStopped: true }); } })}>{move.label}</button></div>
                        </>
                      : copying > 0 && move.path === '/copies/final'
                      ? <p role="status">{copying} volume{copying === 1 ? ' is' : 's are'} still being copied. The final copy can start when that pass has finished; leave the application stopped.</p>
                      : <div className="actions"><button className="btn" type="button" disabled={!idle} onClick={() => setAsk({ at: 'data', title: move.label, text: `${move.text} The Studio checked that the application is stopped on the source; it must stay stopped.`, yes: move.label, work: () => post(move.path, { confirmGroup: group.name, writersStopped: true }) })}>{move.label}</button></div>
                    : <p className="hint">The volumes of this group have different methods, or one that is run a volume at a time. Move each one from the project's Volumes tab, then come back here.</p>)}
                  {s.key === 'data' && s.status === 'blocked' && move?.path === '/velero' && act?.kind === 'velero' && (act.state === 'Failed' || act.state === 'Refused') && step('frozen')?.status === 'done' && (
                    <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => setAsk({ at: 'data', title: 'Switch this group to the direct copy', text: 'Every volume of the group that has not been moved is decided as a direct copy instead of Velero, with the same target StorageClass. Nothing is copied yet: you then run the final copy from this step. First delete the failed backup or restore in Velero, and any claims a restore left on the target; the direct copy needs the data logins for these namespaces.', yes: 'Switch to the direct copy', work: () => post('/method', { method: 'rsync-copy' }) })}>Switch to the direct copy</button></div>
                  )}
                  {s.key === 'bringup' && isNext && c.source !== 'velero' && (
                    <div className="actions"><button className="btn" type="button" disabled={!idle} onClick={() => setAsk({ at: 'bringup', title: 'The application is deployed on the target', text: 'Say this once you have synced or applied the application on the target. The engine then checks that it is ready there.', yes: 'I deployed it on the target', work: () => post('/cutover/deployed', { confirmGroup: group.name }) })}>I deployed it on the target</button></div>
                  )}
                  {s.key === 'complete' && isNext && (
                    <div className="actions"><button className="btn" type="button" disabled={!idle} onClick={() => setAsk({ at: 'complete', title: 'Complete the cutover', text: 'Say this once DNS or the load balancer points at the target and traffic goes there. The cutover is then closed.', yes: 'Traffic goes to the target: complete', work: () => post('/cutover/complete', { confirmGroup: group.name, trafficSwitched: true }) })}>Complete the cutover</button></div>
                  )}
                  {s.key === 'check' && s.status === 'done' && scraped.length > 0 && traffic.length === 0 && <p className="hint">Only monitoring endpoints were found on the target: {scraped.map(a => `${a.namespace}/${a.name}`).join(', ')}.</p>}
                  {s.key === 'check' && s.status === 'done' && traffic.length > 0 && (
                    <>
                      <p>Where traffic can go on the target:</p>
                      <ul className="plain">{traffic.map((a, i) => <li key={i}><span className="mono">{a.namespace}/{a.kind}/{a.name}</span> <span className="hint">{[a.hosts.join(', '), a.addresses.join(', ') || (a.internal ? `${a.internal}: inside the cluster only` : 'no address yet'), a.ports.length ? `ports ${a.ports.join(', ')}` : ''].filter(Boolean).join(' · ')}</span></li>)}</ul>
                      {scraped.length > 0 && <p className="hint">Also there, for monitoring only: {scraped.map(a => `${a.namespace}/${a.name}`).join(', ')}.</p>}
                    </>
                  )}
                  {ask?.at === s.key && dialog}
                </li>
              );
            })}
          </ol>
          {running && !c.steps.some(s => mine(s.key)) && <p className="hint">Another action for this group is running; the steps wait for it.</p>}
          <section className="go-back" aria-label="Going back">
            <h4>If you need to go back</h4>
            {c.rollback.length > 0 ? (
              <>
                <p className="hint">Run these yourself, in this order; the Studio deletes nothing on the target and starts nothing on the source. They remove what runs on the target; Services, ConfigMaps, Secrets and the volumes there stay until you delete them. Whatever was written on the target since it came up is not on the source.</p>
                <Command text={c.rollback.join('\n')} label="Copy the rollback commands" />
                <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => setAsk({ at: 'end', title: 'Record the rollback', text: 'Say this once you have removed the application from the target and started it on the source again. The cutover is then closed as rolled back.', yes: 'I rolled it back', work: () => post('/cutover/rollback', { confirmGroup: group.name, sourceRestarted: true }) })}>Record the rollback</button></div>
              </>
            ) : (
              <>
                <p className="hint">Nothing runs on the target yet, so there is nothing to undo there. {step('frozen')?.status === 'done' ? 'Start the application on the source again, then abandon the cutover.' : 'The application still runs on the source: abandoning only closes this list.'} A captured backup stays in Velero until it expires; what was copied stays on the target.</p>
                <div className="actions"><button className="btn outline" type="button" disabled={!idle} onClick={() => setAsk({ at: 'end', title: 'Abandon this cutover', text: 'Nothing was restored on the target, so there is nothing to undo there. A captured backup stays in Velero until it expires.', yes: 'Abandon it', work: () => post('/cutover/abandon', { confirmGroup: group.name }) })}>Abandon this cutover</button></div>
              </>
            )}
          </section>
          {ask?.at === 'end' && dialog}
        </>
      )}
    </section>
  );
}
