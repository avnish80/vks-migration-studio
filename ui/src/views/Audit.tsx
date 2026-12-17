import { useEffect, useState } from 'react';
import { api, download, type AuditEntry } from '../api';
import { formatTime } from '../time';

export function Audit() {
  const [items, setItems] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<{ items: AuditEntry[] }>('/api/audit?limit=200').then(r => setItems(r.items), e => setError(e.message)); }, []);
  const exportAs = async (format: 'jsonl' | 'csv') => {
    setBusy(true); setError(undefined);
    try { await download(`/api/audit/export?format=${format}`); }
    catch (e) { setError(e instanceof Error ? e.message : 'Export failed.'); }
    finally { setBusy(false); }
  };
  return (
    <>
      <header>
        <div><h1>Audit log</h1><p className="lede">Every change the engine makes, newest first. Entries cannot be edited or deleted. This page shows the latest 200; export the whole trail for records or a SIEM.</p></div>
        <div className="actions">
          <button className="btn outline" disabled={busy} onClick={() => void exportAs('jsonl')}>Export JSON Lines</button>
          <button className="btn outline" disabled={busy} onClick={() => void exportAs('csv')}>Export CSV</button>
        </div>
      </header>
      {error && <div className="alert error" role="alert">{error}</div>}
      {items && items.length === 0 && <div className="card empty"><h3>No activity yet</h3><p>Create a project to see the first entry.</p></div>}
      {items && items.length > 0 && (
        <table>
          <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Subject</th></tr></thead>
          <tbody>{items.map(a => (
            <tr key={a.seq}><td>{formatTime(a.at)}</td><td>{a.actor}</td><td className="mono">{a.action}</td><td className="mono">{a.subject}</td></tr>
          ))}</tbody>
        </table>
      )}
    </>
  );
}
