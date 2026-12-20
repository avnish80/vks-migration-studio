import { useEffect, useRef, useState } from 'react';
import { api, type SourceProfile } from '../api';

const CONFIDENCE: Record<string, string> = { high: 'recognised with confidence', medium: 'probably', low: 'no platform markers found' };

/**
 * Source profile: the platform the source inventory comes from, and what that platform provides
 * that will not carry over to VKS as it is. Read-only.
 */
export function SourceProfileCard({ projectId, snapshotId }: { projectId: string; snapshotId: string | null }) {
  const [profile, setProfile] = useState<SourceProfile>();
  const [failed, setFailed] = useState(false);
  const [area, setArea] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    setFailed(false);
    api<SourceProfile>(`/api/projects/${projectId}/source-profile`)
      .then(p => { if (alive.current) setProfile(p); })
      .catch(() => { if (alive.current) { setProfile(undefined); setFailed(true); } });
  }, [projectId, snapshotId]);

  if (failed) return <details className="card"><summary><strong>Source platform</strong> <span className="hint">could not be read from this inventory</span></summary></details>;
  if (!profile?.snapshotId || !profile.platform || !profile.summary) return null;
  const { platform, summary } = profile, groups = profile.groups ?? [];
  const areas = [...new Set(groups.map(g => g.area))].sort();
  const shown = area ? groups.filter(g => g.area === area) : groups;
  const versions = [platform.platformVersion ? `version ${platform.platformVersion}` : null, platform.kubernetesVersion ? `Kubernetes ${platform.kubernetesVersion}` : null].filter(Boolean).join(' · ');
  const namespaces = Object.entries(profile.byNamespace ?? {}).sort((a, b) => b[1].blockers - a[1].blockers || b[1].reviews - a[1].reviews || a[0].localeCompare(b[0]));

  return (
    <details className="card" open>
      <summary><strong>Source platform</strong> <span className="hint">{platform.label}{summary.findings ? ` · ${summary.blockers} to replace, ${summary.reviews} to review` : ' · nothing platform-specific found'} · read-only</span></summary>
      <p><strong>{platform.label}</strong> <span className="hint">{CONFIDENCE[platform.confidence] ?? platform.confidence}{versions ? ` · ${versions}` : ''}</span></p>
      <ul className="plain">{platform.evidence.map((e, i) => <li key={i} className="hint">{e}</li>)}</ul>
      {groups.length === 0 && <p>Nothing in this inventory depends on features that only the source platform has. The assessment of each workload below still applies.</p>}
      {groups.length > 0 && (
        <>
          <h3>What will not carry over to VKS as it is</h3>
          <p className="hint">Each line is something the source platform provides and VKS does not, or does differently. "Replace" means it will not work on VKS until replaced; "Review" means it works differently or needs a decision. The Studio converts none of this yet.</p>
          {areas.length > 1 && (
            <>
              <label htmlFor="profile-area">Area</label>
              <select id="profile-area" value={area} onChange={e => setArea(e.target.value)}>
                <option value="">All areas ({groups.length})</option>
                {areas.map(a => <option key={a} value={a}>{a} ({groups.filter(g => g.area === a).length})</option>)}
              </select>
            </>
          )}
          <table className="spaced">
            <thead><tr><th>Finding</th><th>Area</th><th>Where</th><th>What to do on VKS</th></tr></thead>
            <tbody>
              {shown.map(g => (
                <tr key={g.key}>
                  <td>
                    <span className={`badge sev-${g.severity}`}>{g.severity === 'Blocker' ? 'Replace' : g.severity}</span> <strong>{g.title}</strong>
                    <details>
                      <summary className="hint">{g.count} {g.count === 1 ? 'place' : 'places'}</summary>
                      <ul className="plain">
                        {g.resources.map((r, i) => <li key={i}><span className="mono">{r.resource ?? 'whole cluster'}</span> <span className="hint">{r.detail}</span></li>)}
                        {g.count > g.resources.length && <li className="hint">and {g.count - g.resources.length} more</li>}
                      </ul>
                    </details>
                  </td>
                  <td>{g.area}</td>
                  <td className="hint">{g.namespaces.length === 0 ? 'cluster' : g.namespaces.length <= 3 ? g.namespaces.join(', ') : `${g.namespaces.length} namespaces`}</td>
                  <td>{g.action}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {namespaces.length > 1 && (
            <details>
              <summary>By namespace ({namespaces.length})</summary>
              <table className="spaced">
                <thead><tr><th>Namespace</th><th>To replace</th><th>To review</th></tr></thead>
                <tbody>{namespaces.slice(0, 200).map(([n, c]) => <tr key={n}><td className="mono">{n}</td><td>{c.blockers}</td><td>{c.reviews}</td></tr>)}</tbody>
              </table>
            </details>
          )}
          {profile.truncated && <p className="hint">Only the first 5,000 findings are listed.</p>}
        </>
      )}
      {(profile.coverage ?? []).length > 0 && (<><h3>What this cannot see</h3><ul className="plain">{(profile.coverage ?? []).map((c, i) => <li key={i} className="hint">{c}</li>)}</ul></>)}
    </details>
  );
}
