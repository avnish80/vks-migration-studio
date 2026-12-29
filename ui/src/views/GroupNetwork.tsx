import { useEffect, useState } from 'react';
import { api, download, type GroupNetworkView, type IngressOnTarget, type NetworkEntry } from '../api';
import { formatTime } from '../time';

const where = (a: string[]) => a.join(', ');
const SERVED: Record<IngressOnTarget['status'], (i: IngressOnTarget) => string> = {
  same: i => `Served as it is: the target has the class ${i.servedBy}.`,
  default: i => `Names no class; the target's default class ${i.servedBy} serves it.`,
  absent: i => `Asks for the class ${i.class}, which the target does not have.${i.suggest ? ` Set it to ${i.suggest} for the target.` : ''}`,
  unnamed: i => `Names no class and the target has no default.${i.suggest ? ` Set it to ${i.suggest} for the target.` : ''}`,
};

/**
 * The group's network plan: how it is reached from outside, where that points today and on the
 * target, and the DNS records that follow. Read from the source inventory; the target's addresses
 * appear once the cutover's target check has seen them. The Studio switches no traffic and changes
 * no DNS: this is the list for whoever does.
 */
export function GroupNetwork({ groupId, refresh }: { groupId: string; /** Changes when an inventory was collected or the cutover moved on. */ refresh?: string | null }) {
  const [view, setView] = useState<GroupNetworkView>();
  const [failed, setFailed] = useState<string>();
  const [again, setAgain] = useState(0);
  const [exportError, setExportError] = useState<string>();
  useEffect(() => {
    let alive = true;
    api<GroupNetworkView>(`/api/groups/${groupId}/network`).then(v => { if (alive) { setView(v); setFailed(undefined); } }).catch((e: unknown) => { if (alive) setFailed(e instanceof Error ? e.message : 'The network plan could not be made.'); });
    return () => { alive = false; };
  }, [groupId, refresh, again]);
  if (failed) return <section className="card" aria-label="Network plan"><h3>Network plan</h3><div className="alert warn" role="status">{failed}</div></section>;
  if (!view || !view.source) return null;
  const s = view.summary, waiting = s.entries - s.known;
  const save = async () => {
    setExportError(undefined);
    try { await download(`/api/groups/${groupId}/network?format=csv`); }
    catch (e) { setExportError(e instanceof Error ? e.message : 'The table could not be downloaded.'); }
  };
  const now = (e: Pick<NetworkEntry, 'source'>) => e.source.length ? where(e.source) : <span className="pending">{view.observed ? 'none seen' : 'not in this inventory'}</span>;
  const then = (target: string[] | null) => target ? <strong>{where(target)}</strong> : <span className="pending">after the target check</span>;
  return (
    <details className="card network" aria-label="Network plan">
      <summary>
        <strong>Network plan</strong>{' '}
        {s.entries === 0 ? <span className="badge">no entry points</span> : <span className="badge">{s.entries} entry point{s.entries === 1 ? '' : 's'}</span>}{' '}
        {s.hosts > 0 && <span className="badge">{s.hosts} host name{s.hosts === 1 ? '' : 's'}</span>}{' '}
        {s.entries > 0 && <span className="hint">{waiting === 0 ? 'target addresses known' : s.known === 0 ? 'target addresses known after the cutover\'s target check' : `${s.known} of ${s.entries} target addresses known`}</span>}
      </summary>
      <p className="hint">How this group is reached from outside its cluster, and what has to follow it to the target. The Studio switches no traffic and changes no DNS: this is the list for whoever does. It shows what is written down as objects; traffic itself is not visible to it.</p>
      {s.entries === 0 && <p>Nothing in {view.namespaces.length === 1 ? 'this group\'s namespace' : 'this group\'s namespaces'} is reached from outside the cluster: no LoadBalancer or NodePort Service, Ingress, HTTPProxy or Gateway.</p>}
      {s.entries > 0 && (
        <section aria-label="Entry points">
          <h4>Entry points</h4>
          <table>
            <thead><tr><th scope="col">Entry point</th><th scope="col">Host names</th><th scope="col">Reached today at</th><th scope="col">On the target</th></tr></thead>
            <tbody>
              {view.entries.map(e => (
                <tr key={e.id}>
                  <th scope="row">
                    {e.how} <span className="mono">{e.namespace}/{e.name}</span>
                    {(e.class || e.ports.length > 0 || e.notes.length > 0) && <div className="hint">{[e.class ? `class ${e.class}` : '', e.ports.length ? `port${e.ports.length === 1 ? '' : 's'} ${e.ports.join(', ')}` : '', ...e.notes].filter(Boolean).join(' · ')}</div>}
                  </th>
                  <td>{e.hosts.length ? e.hosts.join(', ') : <span className="pending">none</span>}</td>
                  <td>{now(e)}</td>
                  <td>{then(e.target)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {view.records.length > 0 && (
        <section aria-label="DNS records to change">
          <h4>DNS records to change <span className="hint">at the moment traffic is switched</span></h4>
          <table>
            <thead><tr><th scope="col">Host name</th><th scope="col">Type</th><th scope="col">Points to now</th><th scope="col">Will point to</th></tr></thead>
            <tbody>
              {view.records.map(r => (
                <tr key={r.host + ' ' + r.through}><th scope="row">{r.host}</th><td>{r.type}</td><td>{now({ source: r.now })}</td><td>{then(r.then)}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="hint">"Points to now" is where the entry point is reached, not a lookup of the name: the Studio asks no DNS server. If a name goes through a proxy or CDN first, it is that system's origin you change. Lower the records' TTL a day ahead, so the switch takes effect quickly and can be taken back quickly.</p>
        </section>
      )}
      {view.translation && view.translation.ingresses.length > 0 && (
        <section aria-label="Ingresses on the target">
          <h4>Ingresses on the target <span className="hint">which class serves each, and what its controller-only settings become</span></h4>
          <ul className="plain network-notes">
            {view.translation.ingresses.map(i => (
              <li key={i.id}>
                <span className={`badge ${i.status === 'absent' || i.status === 'unnamed' ? 'danger' : i.settings.length ? 'warn' : 'ok'}`}>{i.status === 'absent' || i.status === 'unnamed' ? 'not served' : i.settings.length ? 'settings to carry over' : 'fine'}</span> <strong className="mono">{i.id}</strong>
                <p>{SERVED[i.status](i)}</p>
                {i.settings.length > 0 && (
                  <table>
                    <thead><tr><th scope="col">Setting on the source</th><th scope="col">On the target</th><th scope="col">Becomes</th></tr></thead>
                    <tbody>{i.settings.map(x => <tr key={x.annotation}><th scope="row" className="mono">{x.annotation}</th><td>{view.translation?.how[x.how] ?? x.how}</td><td>{x.to}</td></tr>)}</tbody>
                  </table>
                )}
              </li>
            ))}
          </ul>
          <p className="hint">Only the names of annotations are read, never their values. The table covers NGINX settings going to Contour, the ingress VKS ships; check each against the Contour version on your target. The Studio rewrites nothing.</p>
        </section>
      )}
      {s.entries > 0 && <p><button className="btn outline" type="button" onClick={() => { void save(); }}>Download as CSV</button> <span className="hint">for the change request</span></p>}
      {exportError && <div className="alert warn" role="status">{exportError}</div>}
      {view.outbound.length > 0 && (
        <section aria-label="Outside destinations">
          <h4>What the group reaches outside <span className="hint">as far as objects say</span></h4>
          <table>
            <thead><tr><th scope="col">Object</th><th scope="col">Kind</th><th scope="col">Points to</th></tr></thead>
            <tbody>{view.outbound.map(o => <tr key={o.namespace + '/' + o.name + o.to}><th scope="row" className="mono">{o.namespace}/{o.name}</th><td>{o.how}</td><td>{o.to}</td></tr>)}</tbody>
          </table>
        </section>
      )}
      <section aria-label="To keep in mind">
        <h4>To keep in mind</h4>
        <ul className="plain network-notes">
          {view.warnings.map(w => <li key={w.id}><strong>{w.title}</strong><p>{w.detail}</p></li>)}
        </ul>
      </section>
      <p className="hint">Source inventory of {view.sourceAsOf ? formatTime(view.sourceAsOf) : 'unknown time'}{view.targetAsOf ? `, target inventory of ${formatTime(view.targetAsOf)}` : ''}{view.targetSeenAt ? `; target addresses as the cutover's check saw them on ${formatTime(view.targetSeenAt)}` : ''}. <button className="link" type="button" onClick={() => setAgain(n => n + 1)}>Read again</button>.</p>
    </details>
  );
}
