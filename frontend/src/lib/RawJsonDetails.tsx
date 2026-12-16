import { useMemo, useRef, useState } from 'react';
import { useScrollTabIndex } from './ui';

type Props = { label: string; value: unknown };

/** Large snapshots and model responses are formatted only while expanded. */
export function RawJsonDetails({ label, value }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <details className="diagnose-raw" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{label}</summary>
      {open && <JsonText label={label} value={value} />}
    </details>
  );
}

function JsonText({ label, value }: Props) {
  const text = useMemo(() => JSON.stringify(value ?? null, null, 2), [value]);
  const ref = useRef<HTMLPreElement>(null);
  const tabIndex = useScrollTabIndex(ref, text);
  return <pre ref={ref} role="group" aria-label={label} tabIndex={tabIndex}>{text}</pre>;
}
