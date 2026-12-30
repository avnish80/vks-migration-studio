import { useState, type ReactNode } from 'react';

export type Tone = 'danger' | 'warn' | 'ok' | 'plain';

/** A command the operator may run, with a button to copy it. Nothing else is shown in this form. */
export function Command({ text, label }: { text: string; /** What the copy button is called, for several lines. */ label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const done = () => { setCopied(true); setTimeout(() => setCopied(false), 2000); };
    try { void navigator.clipboard.writeText(text).then(done, () => undefined); } catch { /* no clipboard here: the text can still be selected */ }
  };
  return (
    <div className="command">
      <pre className="mono">{text}</pre>
      <button className="btn outline small" type="button" onClick={copy} aria-label={label ?? `Copy command: ${text}`}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

/** One line of a list that opens for its detail: a status word, a title, and what there is to say. */
export function Item({ tone, word, title, tag, open, children }: { tone: Tone; word: string; title: ReactNode; tag?: string; open?: boolean; children: ReactNode }) {
  return (
    <li className={`item ${tone}`}>
      <details open={open}>
        <summary><span className={`badge ${tone === 'plain' ? '' : tone}`}>{word}</span> <strong>{title}</strong>{tag && <span className="tag">{tag}</span>}</summary>
        <div className="item-body">{children}</div>
      </details>
    </li>
  );
}

/** Something worth reading once, kept out of the way of what is done every time. */
export function More({ title, children, open }: { title: string; children: ReactNode; open?: boolean }) {
  return <details className="more" open={open}><summary>{title}</summary><div className="more-body">{children}</div></details>;
}

/** A row of figures above a list. */
export function Tiles({ items }: { items: { k: string; v: ReactNode; tone?: Tone }[] }) {
  return <div className="tiles compact">{items.map(t => <div key={t.k} className={`tile ${t.tone ?? 'plain'}`}><div className="k">{t.k}</div><div className="v">{t.v}</div></div>)}</div>;
}

/** Tabs with an optional count or word on each. */
export function Tabs<T extends string>({ label, tabs, value, onChange }: { label: string; tabs: { key: T; label: string; mark?: { text: string; tone: Tone } | null }[]; value: T; onChange: (key: T) => void }) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map(t => (
        <button key={t.key} type="button" role="tab" id={`tab-${t.key}`} aria-selected={value === t.key} aria-controls={`panel-${t.key}`} className={value === t.key ? 'on' : ''} onClick={() => onChange(t.key)}>
          {t.label}{t.mark && <span className={`badge ${t.mark.tone === 'plain' ? '' : t.mark.tone}`}>{t.mark.text}</span>}
        </button>
      ))}
    </div>
  );
}
