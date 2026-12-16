/**
 * Before/after diff for audit events (#448).
 *
 * Dotted paths identify nested fields. Bracket notation preserves literal
 * dots and empty keys. Each array occupies a single row. Array order matters,
 * object key order does not. Rows are sorted by field path.
 */
export type AuditDiffKind = 'added' | 'removed' | 'changed';

export type AuditDiffRow = {
  path: string;
  kind: AuditDiffKind;
  before?: unknown;
  after?: unknown;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fieldPath(prefix: string, key: string) {
  if (!/^[\p{L}\p{N}_-]+$/u.test(key) || key === '-') return `${prefix}[${JSON.stringify(key)}]`;
  return prefix ? `${prefix}.${key}` : key;
}

function flatten(value: unknown, prefix: string, out: Map<string, unknown>) {
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0 && prefix) out.set(prefix, value);
    for (const key of keys) {
      flatten(value[key], fieldPath(prefix, key), out);
    }
    return;
  }
  // A non-object snapshot (e.g. a bare string) is shown under an empty path.
  out.set(prefix, value);
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => same(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
  }
  return false;
}

export function diffAuditSnapshots(before: unknown, after: unknown): AuditDiffRow[] {
  const left = new Map<string, unknown>();
  const right = new Map<string, unknown>();
  if (before !== undefined && before !== null) flatten(before, '', left);
  if (after !== undefined && after !== null) flatten(after, '', right);
  const paths = Array.from(new Set([...left.keys(), ...right.keys()])).sort();
  const rows: AuditDiffRow[] = [];
  for (const path of paths) {
    const inLeft = left.has(path);
    const inRight = right.has(path);
    if (inLeft && inRight) {
      if (!same(left.get(path), right.get(path))) {
        rows.push({ path, kind: 'changed', before: left.get(path), after: right.get(path) });
      }
    } else if (inRight) {
      rows.push({ path, kind: 'added', after: right.get(path) });
    } else {
      rows.push({ path, kind: 'removed', before: left.get(path) });
    }
  }
  return rows;
}

/** Compact display form of a diff value. */
export function formatAuditValue(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') {
    // Quote values that would otherwise look blank, absent or like another type.
    const ambiguous = !value || value !== value.trim() || value === '-' ||
      /^(?:true|false|null)$/.test(value) || /^["[{]/.test(value) || Number.isFinite(Number(value));
    return ambiguous ? JSON.stringify(value) : value;
  }
  return JSON.stringify(value);
}
