import { useState, type ReactNode } from 'react';

export function useSortableColumns<Key extends string>(initialKey: Key) {
  const [sortKey, setSortKey] = useState<Key>(initialKey);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const changeSort = (key: Key) => {
    if (key === sortKey) {
      setSortDir((current) => current === 'desc' ? 'asc' : 'desc');
    } else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  const column = (key: Key, label: string) => {
    const selected = key === sortKey;
    const direction = sortDir === 'asc' ? 'ascending' : 'descending';
    return (
      <th scope="col" aria-sort={selected ? direction : undefined}>
        <button type="button" onClick={() => changeSort(key)}>
          {label}
          {selected && <span aria-hidden="true">{sortDir === 'asc' ? '▲' : '▼'}</span>}
        </button>
      </th>
    );
  };

  return { sortKey, sortDir, column };
}

export function Sparkline({
  data,
  label,
  description
}: {
  data: Array<number | null>;
  label: string;
  description: string;
}) {
  if (data.length === 0) {
    return <span className="sparkline empty" aria-label={label}>—</span>;
  }
  const max = data.reduce<number>((acc, value) => (value != null && value > acc ? value : acc), 0);
  return (
    <span
      className="sparkline"
      role="img"
      aria-label={`${label}: ${description}`}
      title={`${label}: ${description}`}
    >
      {data.map((value, idx) => {
        const heightPct = max > 0 && value != null ? Math.max(2, (value / max) * 100) : 0;
        const empty = value == null;
        return (
          <span
            key={idx}
            className={empty ? 'sparkline-bar empty' : 'sparkline-bar'}
            style={{ height: `${heightPct}%` }}
          />
        );
      })}
    </span>
  );
}

export function ChartPanel({ title, wide, children }: { title: string; wide?: boolean; children: ReactNode }) {
  return (
    <section className={`card chart-panel${wide ? ' wide' : ''}`} aria-label={title}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}
