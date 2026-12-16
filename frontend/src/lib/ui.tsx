import {
  Children,
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type AriaAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, CircleDashed, Eye, Info, X } from 'lucide-react';
import { ApiError } from '../api/client';
import { useI18n, type TFunction } from '../i18n/I18nProvider';
import { deltaTone, statusLabel } from './format';
import { useFieldDraft } from './fieldDrafts';

// --- Shared form / surface primitives (UI redesign) -------------------------
// One set of building blocks so forms, sections, buttons and metric tiles look
// and size the same on every page instead of each feature re-rolling markup.

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'link';

/** Button with a design-system variant mapped to the shared button classes. */
export function Button({
  variant = 'primary',
  icon,
  children,
  className,
  ...rest
}: { variant?: ButtonVariant; icon?: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const base = `${variant}-button`;
  return (
    <button className={className ? `${base} ${className}` : base} {...rest}>
      {icon}
      {children}
    </button>
  );
}

export function InfoTooltip({ label, children, compact }: { label: string; children: ReactNode; compact?: boolean }) {
  const [mode, setMode] = useState<'preview' | 'pinned' | null>(null);
  const open = mode !== null;
  const tooltipId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const button = buttonRef.current;
    const panel = panelRef.current;
    if (!open || !button || !panel) return;

    // Position outside scrolling cards. Choose the side with room and keep the text in view.
    const position = () => {
      const rect = button.getBoundingClientRect();
      if (rect.height > 0 && (rect.bottom <= 0 || rect.top >= window.innerHeight)) {
        setMode(null);
        return;
      }
      const gutter = 12;
      const above = rect.top - gutter;
      const below = window.innerHeight - rect.bottom - gutter;
      const flip = below < panel.scrollHeight && above > below;
      const centered = rect.left + (rect.width - panel.offsetWidth) / 2;
      const rightmost = document.documentElement.clientWidth - panel.offsetWidth - gutter;
      panel.style.left = `${Math.max(gutter, Math.min(centered, rightmost))}px`;
      panel.style.maxHeight = `${Math.max(0, flip ? above : below)}px`;
      panel.style.top = `${flip ? rect.top - panel.offsetHeight : rect.bottom}px`;
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !panelRef.current?.contains(target)) setMode(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMode(null);
    };
    document.addEventListener('keydown', escape);
    document.addEventListener('mousedown', dismiss);
    document.addEventListener('touchstart', dismiss);
    return () => {
      document.removeEventListener('keydown', escape);
      document.removeEventListener('mousedown', dismiss);
      document.removeEventListener('touchstart', dismiss);
    };
  }, [open]);

  const preview = () => setMode((current) => current ?? 'preview');
  return (
    <span
      className="tooltip-shell"
      onMouseEnter={preview}
      onMouseLeave={() => setMode((current) => current === 'preview' ? null : current)}
    >
      <button
        type="button"
        className="info-button"
        ref={buttonRef}
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        onFocus={preview}
        onBlur={() => setMode(null)}
        onClick={() => setMode((current) => current === 'pinned' ? null : 'pinned')}
      >
        <Info size={16} />
      </button>
      {open && createPortal(
        <div className={compact ? 'info-tooltip compact' : 'info-tooltip'} ref={panelRef} id={tooltipId} role="tooltip">
          {children}
        </div>,
        document.body
      )}
    </span>
  );
}

/** A titled card section (fieldset semantics) used to group related controls. */
export function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <fieldset className={className ? `card ${className}` : 'card'}>
      <legend>{title}</legend>
      {children}
    </fieldset>
  );
}

type FieldDescription = Pick<AriaAttributes, 'aria-describedby' | 'aria-invalid'>;

/** Keep help and validation messages out of the field's accessible name. */
export function FormField({
  label,
  help,
  error,
  errorId,
  htmlFor,
  children
}: {
  label: string;
  help?: string;
  error?: string;
  errorId?: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const messageId = error ? errorId ?? `${id}-error` : undefined;
  const messages = (
    <>
      {help && <span className="form-field-help" id={helpId}>{help}</span>}
      {error && <span className="form-field-error" id={messageId} role="alert">{error}</span>}
    </>
  );
  if (!htmlFor) {
    return (
      <label className="form-field">
        <span className="form-field-label">{label}</span>
        {children}
        {messages}
      </label>
    );
  }
  return (
    <div className="form-field">
      <label className="form-field-label" htmlFor={htmlFor}>{label}</label>
      {Children.map(children, (child) => {
        if (!isValidElement<FieldDescription & { id?: string }>(child) || child.props.id !== htmlFor) return child;
        const existing = child.props['aria-describedby']?.split(/\s+/) ?? [];
        const ids = new Set([...existing, helpId, messageId].filter(Boolean));
        return cloneElement(child, {
          'aria-describedby': [...ids].join(' ') || undefined,
          'aria-invalid': error ? true : child.props['aria-invalid']
        });
      })}
      {messages}
    </div>
  );
}

/**
 * Text input for a comma-separated list of values. Holds the raw string while
 * the user types and only parses on blur, so separators and spaces are
 * actually typeable — a controlled `value={list.join(', ')}` that re-parses on
 * every keystroke makes commas vanish (you can only paste). Commits the parsed,
 * trimmed, non-empty values to `onCommit`. (#265)
 */
export function CommaListInput({
  values,
  onCommit,
  placeholder,
  className,
  id,
  ...description
}: FieldDescription & {
  values: string[];
  onCommit: (values: string[]) => void;
  placeholder?: string;
  className?: string;
  id?: string;
}) {
  const joined = values.join(', ');
  const [raw, setRaw] = useState(joined);
  // Resync when the committed value changes externally (e.g. a filter reset).
  // During typing the parent value is unchanged, so this does not clobber input.
  useEffect(() => {
    setRaw(joined);
  }, [joined]);
  const commit = () => {
    const next = raw.split(',').map((part) => part.trim()).filter(Boolean);
    onCommit(next);
    setRaw(next.join(', '));
  };
  useFieldDraft(raw !== joined, commit);
  return (
    <input
      id={id}
      type="text"
      {...description}
      className={className}
      placeholder={placeholder}
      value={raw}
      onChange={(event) => setRaw(event.target.value)}
      onBlur={commit}
    />
  );
}

type NumberFieldBaseProps = {
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  id?: string;
  placeholder?: string;
  ariaLabel?: string;
};

export type NumberFieldProps = NumberFieldBaseProps & FieldDescription &
  (
    | { nullable?: false; value: number; onCommit: (value: number) => void }
    | { nullable: true; value: number | null | undefined; onCommit: (value: number | null) => void }
  );

/**
 * Numeric input that holds a raw string draft while editing and only
 * parses/clamps on blur. A controlled `value={number}` with
 * `onChange={Number(...)}` clamps on every keystroke (so multi-digit values
 * become untypeable) and turns a cleared field into `0`/`NaN`; this commits
 * once, on blur, clamped into [min, max], falling back to `min` (or 0) for an
 * empty/invalid entry, and shows the committed value back. (#284)
 *
 * With `nullable`, an empty field means "no value": it renders `null` as empty
 * and commits `null` for an empty/invalid entry (used by the provider tuning
 * overrides, where null inherits the global default).
 */
export function NumberField(props: NumberFieldProps) {
  const { value, min, max, step, integer = true, id, placeholder, ariaLabel } = props;
  const text = value === null || value === undefined ? '' : String(value);
  const [raw, setRaw] = useState(text);
  useEffect(() => {
    setRaw(text);
  }, [text]);
  const commit = () => {
    const trimmed = raw.trim();
    let next = trimmed === '' ? NaN : Number(trimmed);
    if (!Number.isFinite(next)) {
      if (props.nullable) {
        props.onCommit(null);
        setRaw('');
        return;
      }
      next = min ?? 0;
    }
    if (integer) next = Math.round(next);
    if (min != null) next = Math.max(min, next);
    if (max != null) next = Math.min(max, next);
    props.onCommit(next);
    setRaw(String(next));
  };
  useFieldDraft(raw !== text, commit);
  return (
    <input
      type="number"
      id={id}
      min={min}
      max={max}
      step={step ?? (integer ? 1 : undefined)}
      placeholder={placeholder}
      aria-label={ariaLabel}
      aria-describedby={props['aria-describedby']}
      aria-invalid={props['aria-invalid']}
      value={raw}
      onChange={(event) => setRaw(event.target.value)}
      onBlur={commit}
    />
  );
}

/** A single KPI / metric tile with an optional good/bad-aware delta. */
export function KpiCard({
  label,
  value,
  delta,
  higherIsBetter = true,
  tone = 'neutral'
}: {
  label: string;
  value: ReactNode;
  delta?: { value: number; formatted: string } | null;
  higherIsBetter?: boolean;
  tone?: 'success' | 'warning' | 'danger' | 'neutral';
}) {
  return (
    <div className={`card metric metric--${tone}`}>
      <span className="metric-label">{label}</span>
      <strong>{value}</strong>
      {delta && <em className={deltaTone(delta.value, higherIsBetter)}>{delta.formatted}</em>}
    </div>
  );
}

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="page-header">
      <h2>{title}</h2>
      {children}
    </header>
  );
}

export type BannerTone = 'error' | 'success' | 'info';

/**
 * Inline status banner. `tone` drives the colour so positive outcomes render in
 * a green/neutral banner instead of the red error box (see #228). Errors keep
 * the assertive live-region; success/info use a polite one.
 */
export function Banner({ tone, message, onDismiss }: { tone: BannerTone; message: string; onDismiss: () => void }) {
  const { t } = useI18n();
  return (
    <div className={`banner ${tone}`} role={tone === 'error' ? 'alert' : 'status'} aria-live={tone === 'error' ? 'assertive' : 'polite'}>
      <span>{message}</span>
      <button title={t('generic.dismiss')} onClick={onDismiss}>
        <X size={16} />
      </button>
    </div>
  );
}

/** Make a scroll area keyboard-reachable only when there is more to read. */
export function useScrollTabIndex(ref: RefObject<HTMLElement | null>, content: unknown) {
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setOverflow(element.scrollHeight > element.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    // The viewport can stay the same size when fonts load or async text wraps.
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [ref, content]);
  return overflow ? 0 : undefined;
}

/**
 * Focus management for an overlay (drawer / modal): on open, move focus into
 * the container and trap Tab / Shift+Tab inside it; on close, restore focus to
 * the element that was focused before opening (see #242). Pass the same `active`
 * flag that controls the overlay's visibility.
 */
export function useFocusTrap(active: boolean, containerRef: RefObject<HTMLElement | null>) {
  const previouslyFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;
    previouslyFocused.current = document.activeElement as HTMLElement | null;

    const focusable = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          'a[href], summary, button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null);

    const first = focusable()[0] ?? container;
    first.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      if (event.shiftKey && document.activeElement === firstEl) {
        event.preventDefault();
        lastEl.focus();
      } else if (!event.shiftKey && document.activeElement === lastEl) {
        event.preventDefault();
        firstEl.focus();
      }
    };

    container.addEventListener('keydown', onKeyDown);
    return () => {
      container.removeEventListener('keydown', onKeyDown);
      previouslyFocused.current?.focus?.();
    };
  }, [active, containerRef]);
}

type StatusTone = 'success' | 'danger' | 'info' | 'review' | 'neutral';

const STATUS_ICONS: Record<StatusTone, ReactNode> = {
  success: <Check size={12} aria-hidden="true" />,
  danger: <AlertTriangle size={12} aria-hidden="true" />,
  info: <Info size={12} aria-hidden="true" />,
  review: <Eye size={12} aria-hidden="true" />,
  neutral: <CircleDashed size={12} aria-hidden="true" />
};

export function Status({ value }: { value: string }) {
  const { t } = useI18n();
  const tone = useMemo<StatusTone>(() => {
    if (['succeeded', 'success', 'complete', 'active', 'valid'].includes(value)) return 'success';
    if (['failed', 'error'].includes(value)) return 'danger';
    if (['running', 'queued', 'applying', 'retry_scheduled', 'retry_ready'].includes(value)) return 'info';
    if (['waiting_review', 'review'].includes(value)) return 'review';
    return 'neutral';
  }, [value]);
  const label = statusLabel(value, t);
  // Plain text badge, deliberately NOT a live region: tables render hundreds of
  // these and pollers re-render them, which would flood screen readers. The
  // visible label is the accessible text; the icon is decorative. (#425)
  return (
    <span className={`status ${tone}`}>
      {STATUS_ICONS[tone]}
      <span className="status-label">{label}</span>
    </span>
  );
}

export function ActionButton({ icon, label, busy, disabled = false, onClick }: { icon: ReactNode; label: string; busy: boolean; disabled?: boolean; onClick: () => void | Promise<void> }) {
  return <button className="primary-button" title={label} disabled={busy || disabled} onClick={onClick}>{icon}{label}</button>;
}

export async function run(
  setBusy: (value: boolean) => void,
  setError: (value: string | null) => void,
  action: () => Promise<unknown> | unknown,
  t?: TFunction
) {
  setBusy(true);
  setError(null);
  try {
    await action();
  } catch (err) {
    setError(t ? localizedErrorMessage(err, t) : errorToString(err));
  } finally {
    setBusy(false);
  }
}

type ErrorKind = 'unauthorized' | 'timeout' | 'network' | 'other';

/**
 * Classify an error by its type instead of its message text (#432): API errors
 * by HTTP status, a rejected `fetch` (TypeError) as a network failure and a
 * `TimeoutError` (e.g. from `AbortSignal.timeout`) as a timeout.
 */
function errorKind(err: unknown): ErrorKind {
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403) return 'unauthorized';
    if (err.status === 408 || err.status === 504) return 'timeout';
    if (err.status === 502 || err.status === 503) return 'network';
    return 'other';
  }
  if (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'TimeoutError') return 'timeout';
  // fetch() rejects with a TypeError when the request never reached a server.
  if (err instanceof TypeError) return 'network';
  return 'other';
}

export function localizedErrorMessage(err: unknown, t: TFunction, fallback = t('generic.request_failed')) {
  const message = errorToString(err);
  switch (errorKind(err)) {
    case 'unauthorized':
      return `${t('generic.unauthorized')} ${message}`;
    case 'timeout':
      return `${t('generic.timeout')} ${message}`;
    case 'network':
      return `${t('generic.network_error')} ${message}`;
    default:
      if (!message || message === 'Request failed') return fallback;
      return message;
  }
}

export function errorToString(err: unknown) {
  return err instanceof Error ? err.message : typeof err === 'string' ? err : 'Request failed';
}
