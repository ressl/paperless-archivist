import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  CostBudgetStatus,
  Counts,
  DashboardLiveStatus,
  DashboardRange,
  DashboardStats,
  RecoveryStatus
} from '../api/client';

const DASHBOARD_REFRESH_INTERVAL_MS = 30_000;
const LIVE_REFRESH_INTERVAL_MS = 5_000;
// Longest pause between live-poll retries while the API keeps failing (#427).
export const LIVE_MAX_BACKOFF_MS = 60_000;

/**
 * Health of a background poll (#427). Poll failures no longer go to the
 * global error banner (which reappeared every 5s, never cleared itself and
 * overwrote other messages); instead the dashboard shows an inline
 * "stale / reconnecting" indicator that clears on the next success. Repeated
 * failures back off exponentially (interval * 2^(failures-1), capped).
 */
export type PollHealth = {
  stale: boolean;
  failures: number;
};

// Background poll failures are reported via PollHealth, never thrown.
const ignorePollError = () => undefined;

function usePollHealth(baseIntervalMs: number) {
  const [health, setHealth] = useState<PollHealth>({ stale: false, failures: 0 });
  const failuresRef = useRef(0);
  const nextAttemptAtRef = useRef(0);

  const shouldSkip = useCallback(() => Date.now() < nextAttemptAtRef.current, []);
  const recordSuccess = useCallback(() => {
    if (failuresRef.current === 0) return;
    failuresRef.current = 0;
    nextAttemptAtRef.current = 0;
    setHealth({ stale: false, failures: 0 });
  }, []);
  const recordFailure = useCallback(() => {
    failuresRef.current += 1;
    const delay = Math.min(baseIntervalMs * 2 ** (failuresRef.current - 1), LIVE_MAX_BACKOFF_MS);
    nextAttemptAtRef.current = Date.now() + delay;
    setHealth({ stale: true, failures: failuresRef.current });
  }, [baseIntervalMs]);

  return { health, shouldSkip, recordSuccess, recordFailure };
}

// Runs `tick` immediately, then on `intervalMs` while the page is visible.
// Pauses on `visibilitychange` -> hidden, force-refreshes once on -> visible,
// and tears the interval down cleanly on unmount.
function useVisibleInterval(tick: () => void, intervalMs: number, enabled = true) {
  const tickRef = useRef(tick);
  useEffect(() => {
    tickRef.current = tick;
  }, [tick]);

  useEffect(() => {
    if (!enabled) return;
    let timer: number | null = null;
    const start = () => {
      if (timer != null) return;
      timer = window.setInterval(() => {
        tickRef.current();
      }, intervalMs);
    };
    const stop = () => {
      if (timer != null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const handleVisibility = () => {
      if (typeof document === 'undefined') return;
      if (document.hidden) {
        stop();
      } else {
        // Immediate refresh on return so the dashboard isn't stale.
        tickRef.current();
        start();
      }
    };

    // Initial fire and start.
    tickRef.current();
    if (typeof document === 'undefined' || !document.hidden) {
      start();
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [intervalMs, enabled]);
}

/**
 * An interval tick must not invalidate a slow response. Explicit refreshes
 * (including range changes) do take priority. A superseded fetch may still
 * settle, so its controller also acts as the request identity.
 */
function useDashboardRequest<T>(
  intervalMs: number,
  fetcher: (signal: AbortSignal) => Promise<T>,
  accept: (data: T) => void,
  enabled = true
) {
  const latest = useRef({ fetcher, accept });
  useEffect(() => {
    latest.current = { fetcher, accept };
  }, [fetcher, accept]);

  const active = useRef<AbortController | null>(null);
  const { health, recordSuccess, recordFailure, shouldSkip } = usePollHealth(intervalMs);
  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, [enabled]);

  const reload = useCallback(async () => {
    if (!enabled) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    // A stalled connection must ultimately give the next poll a turn.
    const timeout = window.setTimeout(() => {
      controller.abort(new DOMException('Dashboard refresh timed out', 'TimeoutError'));
    }, Math.max(60_000, intervalMs * 4));
    const clear = () => window.clearTimeout(timeout);
    controller.signal.addEventListener('abort', clear, { once: true });
    try {
      const data = await latest.current.fetcher(controller.signal);
      if (active.current !== controller) return;
      controller.signal.throwIfAborted();
      latest.current.accept(data);
      recordSuccess();
    } catch (error) {
      if (active.current !== controller) return;
      recordFailure();
      throw error;
    } finally {
      clear();
      if (active.current === controller) active.current = null;
    }
  }, [enabled, intervalMs, recordSuccess, recordFailure]);

  const poll = useCallback(() => {
    if (!active.current && !shouldSkip()) reload().catch(ignorePollError);
  }, [reload, shouldSkip]);
  useVisibleInterval(poll, intervalMs, enabled);
  return { reload, health };
}

const DEFAULT_COUNTS: Counts = {
  total_documents: 0,
  complete: 0,
  missing_ocr: 0,
  waiting_review: 0,
  failed: 0,
  running: 0,
  never_processed: 0
};

export type DashboardStatsState = {
  stats: DashboardStats | null;
  counts: Counts;
  lastLoadedAt: string | null;
  /** Month-to-date cost vs. the monthly budget; null when none is set (#450). */
  budget: CostBudgetStatus | null;
  reload: () => Promise<void>;
  setStats: (updater: (current: DashboardStats | null) => DashboardStats | null) => void;
  health: PollHealth;
};

export function useDashboardStats(range: DashboardRange): DashboardStatsState {
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [counts, setCounts] = useState<Counts>(DEFAULT_COUNTS);
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null);
  const [budget, setBudget] = useState<CostBudgetStatus | null>(null);
  const { reload, health } = useDashboardRequest(
    DASHBOARD_REFRESH_INTERVAL_MS,
    (signal) => api.dashboard(range, { signal }),
    (data) => {
      setCounts(data.counts);
      setStats(data.stats);
      setBudget(data.budget ?? null);
      setLastLoadedAt(new Date().toISOString());
    }
  );

  // The interval handles the initial load. A new range needs an immediate
  // request even if the previous one is still in flight or backing off.
  const previousRange = useRef(range);
  useEffect(() => {
    if (previousRange.current === range) return;
    previousRange.current = range;
    reload().catch(ignorePollError);
  }, [range, reload]);

  const updateStats = useCallback(
    (updater: (current: DashboardStats | null) => DashboardStats | null) => {
      setStats((current) => updater(current));
    },
    []
  );

  return { stats, counts, lastLoadedAt, budget, reload, setStats: updateStats, health };
}

export type DashboardLiveState = {
  live: DashboardLiveStatus | null;
  recovery: RecoveryStatus | null;
  reload: () => Promise<void>;
  reloadRecovery: () => Promise<void>;
  recoveryHealth: PollHealth;
  setLive: (updater: (current: DashboardLiveStatus | null) => DashboardLiveStatus | null) => void;
  health: PollHealth;
};

export function useDashboardLive(
  // Recovery visibility is now gated on the `ReadRuns` permission instead of a
  // hardcoded admin role check: see issue #98. The server enforces ReadRuns on
  // `/operations/recovery`, so the frontend mirrors the same gate.
  canReadRuns: boolean
): DashboardLiveState {
  const [live, setLive] = useState<DashboardLiveStatus | null>(null);
  const [recovery, setRecovery] = useState<RecoveryStatus | null>(null);

  const { reload, health } = useDashboardRequest(
    LIVE_REFRESH_INTERVAL_MS,
    (signal) => api.dashboardLive({ signal }),
    setLive
  );
  const { reload: reloadRecovery, health: recoveryHealth } = useDashboardRequest(
    LIVE_REFRESH_INTERVAL_MS,
    (signal) => api.recoveryStatus(600, { signal }),
    setRecovery,
    canReadRuns
  );

  const updateLive = useCallback(
    (updater: (current: DashboardLiveStatus | null) => DashboardLiveStatus | null) => {
      setLive((current) => updater(current));
    },
    []
  );

  return { live, recovery: canReadRuns ? recovery : null, reload, reloadRecovery, recoveryHealth, setLive: updateLive, health };
}

export type FreshnessState = {
  nextRefreshIn: number;
  pulse: boolean;
};

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia(query).matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia(query);
    const listener = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(mql.matches);
    mql.addEventListener('change', listener);
    return () => mql.removeEventListener('change', listener);
  }, [query]);
  return matches;
}

export function useFreshness(intervalMs: number, lastLoadedAt: string | null): FreshnessState {
  const [now, setNow] = useState(() => Date.now());
  const lastTickRef = useRef<number>(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => {
      const ts = Date.now();
      setNow(ts);
      lastTickRef.current = ts;
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);
  const lastLoadedMs = lastLoadedAt ? new Date(lastLoadedAt).getTime() : null;
  const elapsed = lastLoadedMs ? Math.max(0, now - lastLoadedMs) : 0;
  const nextRefreshIn = lastLoadedMs ? Math.max(0, Math.round((intervalMs - elapsed) / 1000)) : Math.round(intervalMs / 1000);
  const pulse = elapsed < 1500;
  return { nextRefreshIn, pulse };
}
