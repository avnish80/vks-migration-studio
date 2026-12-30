import { useEffect, useState } from 'react';
import { api, download, type GroupNetworkView, type IngressOnTarget, type NetworkEntry } from '../api';
import { formatTime } from '../time';
import { Item, Tiles, type Tone } from './parts';

const where = (a: string[]) => a.join(', ');
/** What to say of an Ingress on the target; `none` is a target without any ingress controller. */
const served = (i: IngressOnTarget, none: boolean): string => {
  if (i.status === 'same') return `Served as it is: the target has the class ${i.servedBy}.`;
  if (i.status === 'default') return `Names no class; the target's default class ${i.servedBy} serves it.`;
  if (none) return `${i.class ? `Asks for the class ${i.class}` : 'Names no class'}, and the target has no ingress controller at all (no IngressClass). Install one before the cutover; Contour is the one VKS ships. Until then this Ingress gets no address there.`;
  return `${i.class ? `Asks for the class ${i.class}, which the target does not have.` : 'Names no class and the target has no default.'}${i.suggest ? ` Set it to ${i.suggest} for the target.` : ''}`;
};

export interface NetworkMark { entries: number; act: number }

/**
 * The group's network plan: how it is reached from outside, where that points today and on the
 * target, and the DNS records that follow. Read from the source inventory; the target's addresses
 * appear once the cutover's target check has seen them. The Studio switches no traffic and changes
 * no DNS: this is the list for whoever does.
 */
export function GroupNetwork({ groupId, refresh, onSummary }: { groupId: string; /** Changes when an inventory was collected or the cutover moved on. */ refresh?: string | null; /** Told what the plan holds, for a mark on the tab. */ onSummary?: (mark: NetworkMark | null) => void }) {
  const [view, setView] = useState<GroupNetworkView>();
  const [failed, setFailed] = useState<string>();
  const [again, setAgain] = useState(0);
  const [exportError, setExportError] = useState<string>();
  useEffect(() => {
    let alive = true;
    api<GroupNetworkView>(`/api/groups/${groupId}/network`).then(v => { if (alive) { setView(v); setFailed(undefined); } }).catch((e: unknown) => { if (alive) setFailed(e instanceof Error ? e.message : 'The network plan could not be made.'); });
    return () => { alive = false; };
  }, [groupId, refresh, again]);
  const has = !!view && view.source, entries = view?.summary.entries ?? 0;
  const act = view ? view.summary.act ?? view.warnings.filter(w => w.level === 'act').length : 0;
  useEffect(() => { onSummary?.(has ? { entries, act } : null); }, [has, entries, act]); // onSummary is a setter: it does not change
  if (failed) return <section className="card" aria-label="Network plan"><h3>Network plan</h3><div className="alert warn" role="status">{failed}</div></section>;
  if (!view || !view.source) return <section className="card" aria-label="Network plan"><h3>Network plan</h3><p className="hint">{view ? 'There is no source inventory yet. Collect it on the project page.' : 'Reading…'}</p></section>;
  const s = view.summary, own = s.own ?? s.entries;
  const save = async () => {
    setExportError(undefined);
    try { await download(`/api/groups/${groupId}/network?format=csv`); }
    catch (e) { setExportError(e instanceof Error ? e.message : 'The table could not be downloaded.'); }
  };
  const outside = (via: string) => <span className="pending">address of {via}, outside this group</span>;
  const now = (e: Pick<NetworkEntry, 'source' | 'via'>) => e.via ? outside(e.via) : e.source.length ? <span className="addr">{where(e.source)}</span> : <span className="pending">{view.observed ? 'none seen' : 'not in this inventory'}</span>;
  const then = (e: Pick<NetworkEntry, 'target' | 'via'>) => e.via ? <span className="pending">that gateway's address on the target</span> : e.target ? <strong className="addr">{where(e.target)}</strong> : <span className="pending">after the target check</span>;
  const known = own === 0 ? 'none of its own' : s.known === own ? 'known' : s.known === 0 ? 'after the target check' : `${s.known} of ${own} known`;
  const settle = view.warnings.filter(w => w.level === 'act'), know = view.warnings.filter(w => w.level !== 'act');
  const none = (view.translation?.classes.length ?? 1) === 0;
  return (
    <section className="card network" aria-label="Network plan">
      <div className="section-head">
        <div>
          <h3>Network plan</h3>
          <p className="hint">How this group is reached from outside its cluster, and what has to follow it to the target. The Studio switches no traffic and changes no DNS: this is the list for whoever does.</p>
        </div>
        {s.entries > 0 && <button className="btn outline" type="button" onClick={() => { void save(); }}>Download as CSV</button>}
      </div>
      {exportError && <div className="alert warn" role="status">{exportError}</div>}
      <Tiles items={[
        { k: 'Entry points', v: s.entries },
        { k: 'Host names', v: s.hosts },
        { k: 'Target addresses', v: known, tone: (own > 0 && s.known === own ? 'ok' : 'plain') as Tone },
        { k: 'To settle before the cutover', v: settle.length, tone: (settle.length ? 'warn' : 'ok') as Tone },
      ]} />
      {s.entries === 0 && <p className="callout">Nothing in {view.namespaces.length === 1 ? 'this group\'s namespace' : 'this group\'s namespaces'} is reached from outside the cluster: no LoadBalancer or NodePort Service, Ingress, HTTPProxy or Gateway.</p>}
      {s.entries > 0 && (
        <section aria-label="Entry points">
          <h4>Entry points <span className="hint">where each is reached today, and where on the target</span></h4>
          <ul className="plain entries">
            {view.entries.map(e => (
              <li key={e.id} className="entry">
                <div className="entry-what">
                  <div className="entry-host">{e.hosts.length ? e.hosts.join(', ') : <span className="pending">no host name</span>}</div>
                  <div className="hint">{e.how} <span className="mono">{e.namespace}/{e.name}</span>{[e.class ? `class ${e.class}` : '', e.ports.length ? `port${e.ports.length === 1 ? '' : 's'} ${e.ports.join(', ')}` : '', ...e.notes].filter(Boolean).map(x => ` · ${x}`).join('')}</div>
                </div>
                <div className="entry-flow">{e.via ? outside(e.via) : <>{now(e)} <span className="flow-arrow" aria-label="will become">→</span> {then(e)}</>}</div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {view.records.length > 0 && (
        <section aria-label="DNS records to change">
          <h4>DNS records to change <span className="hint">at the moment traffic is switched</span></h4>
          <table>
            <thead><tr><th scope="col">Host name</th><th scope="col">Type</th><th scope="col">Points to now</th><th scope="col">Will point to</th></tr></thead>
            <tbody>
              {view.records.map(r => (
                <tr key={r.host + ' ' + r.through}><th scope="row">{r.host}</th><td>{r.type ?? ''}</td><td>{now({ source: r.now, via: r.via })}</td><td>{then({ target: r.then, via: r.via })}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="hint">"Points to now" is where the entry point is reached, not a lookup of the name: the Studio asks no DNS server. If a name goes through a proxy or CDN first, it is that system's origin you change. Lower the records' TTL a day ahead, so the switch takes effect quickly and can be taken back quickly.</p>
        </section>
      )}
      {view.translation && view.translation.ingresses.length > 0 && (
        <section aria-label="Ingresses on the target">
          <h4>Ingresses on the target <span className="hint">which class serves each, and what its controller-only settings become</span></h4>
          <ul className="plain items">
            {view.translation.ingresses.map(i => {
              const lost = i.status === 'absent' || i.status === 'unnamed';
              return (
                <Item key={i.id} tone={lost ? 'danger' : i.settings.length ? 'warn' : 'ok'} word={lost ? 'not served' : i.settings.length ? 'settings to carry over' : 'fine'} title={<span className="mono">{i.id}</span>} open={lost || i.settings.length > 0}>
                  <p>{served(i, none)}</p>
                  {i.settings.length > 0 && (
                    <table>
                      <thead><tr><th scope="col">Setting on the source</th><th scope="col">On the target</th><th scope="col">Becomes</th></tr></thead>
                      <tbody>{i.settings.map(x => <tr key={x.annotation}><th scope="row" className="mono">{x.annotation}</th><td>{view.translation?.how[x.how] ?? x.how}</td><td>{x.to}</td></tr>)}</tbody>
                    </table>
                  )}
                </Item>
              );
            })}
          </ul>
          <p className="hint">Only the names of annotations are read, never their values. The table covers NGINX settings going to Contour; check each against the Contour version on your target. The Studio rewrites nothing.</p>
        </section>
      )}
      {view.outbound.length > 0 && (
        <section aria-label="Outside destinations">
          <h4>What the group reaches outside <span className="hint">as far as objects say</span></h4>
          <table>
            <thead><tr><th scope="col">Object</th><th scope="col">Kind</th><th scope="col">Points to</th></tr></thead>
            <tbody>{view.outbound.map(o => <tr key={o.namespace + '/' + o.name + o.to}><th scope="row" className="mono">{o.namespace}/{o.name}</th><td>{o.how}</td><td>{o.to}</td></tr>)}</tbody>
          </table>
        </section>
      )}
      {settle.length > 0 && (
        <section aria-label="To settle before the cutover">
          <h4>To settle before the cutover</h4>
          <ul className="plain items">{settle.map(w => w.id === 'unserved' && view.translation
            // Said in full where the Ingress is listed; here it is only counted among what is to settle.
            ? <Item key={w.id} tone="warn" word="to settle" title={w.title}><p>Listed under "Ingresses on the target", with what to do.</p></Item>
            : <Item key={w.id} tone="warn" word="to settle" title={w.title} open><p>{w.detail}</p></Item>)}</ul>
        </section>
      )}
      {know.length > 0 && (
        <section aria-label="Good to know">
          <h4>Good to know</h4>
          <ul className="plain items">{know.map(w => <Item key={w.id} tone="plain" word="note" title={w.title}><p>{w.detail}</p></Item>)}</ul>
        </section>
      )}
      <p className="hint foot">Source inventory of {view.sourceAsOf ? formatTime(view.sourceAsOf) : 'unknown time'}{view.targetAsOf ? `, target inventory of ${formatTime(view.targetAsOf)}` : ''}{view.targetSeenAt ? `; target addresses as the cutover's check saw them on ${formatTime(view.targetSeenAt)}` : ''}. It shows what is written down as objects; traffic itself is not visible to the Studio. <button className="link" type="button" onClick={() => setAgain(n => n + 1)}>Read again</button>.</p>
    </section>
  );
}
