import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

export type SearchableOption = { id: number; name: string };

/** Options rendered at once; typing narrows larger lists (#420). */
const MAX_VISIBLE_OPTIONS = 50;

/**
 * Accessible, searchable single select (#420): an ARIA 1.2 combobox
 * (`role="combobox"` input + `role="listbox"` popup, `aria-activedescendant`
 * for the highlighted option). Shows names, reports the numeric id.
 *
 * Keyboard: typing filters, ArrowDown/ArrowUp move (and open the list),
 * Enter picks the highlighted option, Escape restores the current value.
 * `value` is the selected id, or `null` for "none".
 */
export function SearchableSelect({
  label,
  options,
  value,
  onChange,
  noneLabel,
  noMatchesLabel,
  moreLabel,
  placeholder,
  disabled
}: {
  label: string;
  options: SearchableOption[];
  value: number | null;
  onChange: (value: number | null) => void;
  /** Omit for an add-only picker, which has no "clear selection" action. */
  noneLabel?: string;
  noMatchesLabel: string;
  /** Hint shown when more matches exist than are rendered; receives the hidden count. */
  moreLabel: (hidden: number) => string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const baseId = useId();
  const listId = `${baseId}-list`;
  const activeOption = useRef<HTMLLIElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(0);

  const selected = value === null ? null : options.find((option) => option.id === value) ?? null;
  // An id that is not in the synced mirror (not yet synced / deleted) stays
  // visible as "#id" instead of silently disappearing.
  const selectedText = value === null ? '' : selected ? selected.name : `#${value}`;

  const needle = (query ?? '').trim().toLocaleLowerCase();
  const matches = useMemo(() => {
    if (!needle) return options;
    return options.filter(
      (option) => option.name.toLocaleLowerCase().includes(needle) || String(option.id) === needle
    );
  }, [options, needle]);
  const visible = matches.slice(0, MAX_VISIBLE_OPTIONS);
  if (!needle && selected && !visible.includes(selected)) {
    visible.pop();
    visible.unshift(selected);
  }
  // Only offer "none" in the unfiltered list. No matches and missing
  // catalog IDs must never turn a press of Enter into a field deletion.
  const entries: Array<SearchableOption | null> = needle || !noneLabel ? visible : [null, ...visible];
  const activeIndex = highlight < entries.length ? highlight : -1;

  useLayoutEffect(() => {
    if (open) activeOption.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex, needle]);

  const optionId = (index: number) => `${baseId}-opt-${index}`;

  const openList = () => {
    if (disabled) return;
    setOpen(true);
    const current = entries.findIndex((entry) => (entry?.id ?? null) === value);
    setHighlight(!noneLabel && value === null && entries.length ? 0 : current);
  };

  const closeList = () => {
    setQuery(null);
    setOpen(false);
  };

  const commit = (entry: SearchableOption | null) => {
    if (disabled) return;
    onChange(entry ? entry.id : null);
    closeList();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (!open) openList();
        else setHighlight(Math.min(activeIndex + 1, entries.length - 1));
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (!open) openList();
        else if (entries.length) setHighlight(Math.max(activeIndex - 1, 0));
        break;
      case 'Enter':
        if (open) {
          event.preventDefault();
          if (activeIndex >= 0) commit(entries[activeIndex]);
        }
        break;
      case 'Escape':
        if (open) {
          event.preventDefault();
          event.stopPropagation();
          closeList();
        }
        break;
      default:
        break;
    }
  };

  return (
    <div className="searchable-select">
      <label htmlFor={`${baseId}-input`}>{label}</label>
      <input
        id={`${baseId}-input`}
        type="text"
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        value={query ?? selectedText}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => {
          setQuery(event.target.value);
          setHighlight(event.target.value.trim() ? 0 : -1);
          setOpen(true);
        }}
        onFocus={(event) => event.target.select()}
        onClick={() => (open ? closeList() : openList())}
        onKeyDown={onKeyDown}
        onBlur={closeList}
      />
      <ul id={listId} role="listbox" aria-label={label} className="searchable-select-list" hidden={!open}>
        {entries.map((entry, index) => (
          <li
            key={entry ? entry.id : 'none'}
            id={optionId(index)}
            ref={index === activeIndex ? activeOption : null}
            role="option"
            aria-selected={(entry?.id ?? null) === value}
            className={index === activeIndex ? 'active' : undefined}
            // Retain input focus until click, including assistive activation.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => commit(entry)}
          >
            {entry ? entry.name : noneLabel}
          </li>
        ))}
        {entries.length === 0 && (
          <li role="option" aria-disabled="true" aria-selected="false" className="searchable-select-empty">
            {noMatchesLabel}
          </li>
        )}
        {matches.length > visible.length && (
          <li role="presentation" className="searchable-select-empty">
            {moreLabel(matches.length - visible.length)}
          </li>
        )}
      </ul>
    </div>
  );
}
