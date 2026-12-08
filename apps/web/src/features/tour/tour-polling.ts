/**
 * One cancellable observation scheduler for the active tour step. It never
 * fetches by itself: the caller supplies a bounded cycle and visibility/
 * epoch predicates, so tests use a fake clock and no DOM or server.
 */

export interface TourPollingClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemTourPollingClock: TourPollingClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface TourCycleResult {
  readonly ok: boolean;
  readonly loginRequired?: boolean;
}

export interface TourPollingStats {
  readonly cycles: number;
  readonly failures: number;
  readonly consecutiveFailures: number;
  readonly visibleWaitMs: number;
  readonly slow: boolean;
  readonly timedOut: boolean;
  readonly statusUnavailable: boolean;
  readonly loginRequired: boolean;
}

export interface TourPoller {
  start(): void;
  stop(): void;
  retry(): void;
  /** One observation on demand; it never schedules a periodic follow-up. */
  refreshOnce(): void;
  visibilityChanged(): void;
  suspendForLogin(): void;
  updateInterval(intervalMs: number): void;
  isRunning(): boolean;
  stats(): TourPollingStats;
  nextDelayMs(): number | null;
}

export interface TourPollingOptions {
  readonly runCycle: (signal: AbortSignal) => Promise<TourCycleResult>;
  readonly clock?: TourPollingClock;
  readonly isVisible?: () => boolean;
  readonly isCurrent?: () => boolean;
  readonly onStats?: (stats: TourPollingStats) => void;
  readonly intervalMs?: number;
  readonly maxWaitMs?: number;
  readonly slowAfterMs?: number;
  readonly visibilityCheckMs?: number;
  /** A pending user navigation may share the cycle; it must not be aborted. */
  readonly shouldAbortCycle?: () => boolean;
}

const BACKOFF_MS = [8000, 16000, 32000, 60000] as const;
const MAX_BACKOFF_MS = 60000;
const DEFAULT_INTERVAL_MS = 4000;
const DEFAULT_MAX_WAIT_MS = 180_000;
const DEFAULT_SLOW_AFTER_MS = 30_000;
const DEFAULT_VISIBILITY_CHECK_MS = 1000;

export function createTourPoller(options: TourPollingOptions): TourPoller {
  const clock = options.clock ?? systemTourPollingClock;
  const isVisible = options.isVisible ?? (() => true);
  const isCurrent = options.isCurrent ?? (() => true);
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  let currentIntervalMs = intervalMs;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const slowAfterMs = options.slowAfterMs ?? DEFAULT_SLOW_AFTER_MS;
  const visibilityCheckMs = options.visibilityCheckMs ?? DEFAULT_VISIBILITY_CHECK_MS;

  let timer: unknown = null;
  let nextDelay: number | null = null;
  let running = false;
  let cycleInFlight = false;
  let cycleController: AbortController | null = null;
  let retryRequested = false;
  let stopped = false;
  let cycles = 0;
  let failures = 0;
  let consecutiveFailures = 0;
  let visibleWaitMs = 0;
  let lastTickAt: number | null = null;
  let timedOut = false;
  let loginRequired = false;
  let lastStatsKey = '';

  function stats(): TourPollingStats {
    return {
      cycles,
      failures,
      consecutiveFailures,
      visibleWaitMs,
      slow: visibleWaitMs >= slowAfterMs,
      timedOut,
      statusUnavailable: consecutiveFailures >= 3,
      loginRequired,
    };
  }

  function notify(): void {
    const current = stats();
    const key = [
      running,
      stopped,
      current.visibleWaitMs,
      current.slow,
      current.timedOut,
      current.statusUnavailable,
      current.loginRequired,
    ].join('|');
    if (key === lastStatsKey) {
      return;
    }
    lastStatsKey = key;
    options.onStats?.(current);
  }

  function clearTimer(): void {
    if (timer !== null) {
      clock.clearTimeout(timer);
      timer = null;
    }
    nextDelay = null;
  }

  function beginCycle(): AbortController {
    const controller = new AbortController();
    cycleController = controller;
    return controller;
  }

  function finishCycle(controller: AbortController): boolean {
    if (cycleController === controller) {
      cycleController = null;
    }
    return controller.signal.aborted;
  }

  function abortCycle(): void {
    cycleController?.abort();
    cycleController = null;
  }

  function mayAbortCycle(): boolean {
    return options.shouldAbortCycle?.() !== false;
  }

  function schedule(delayMs: number): void {
    clearTimer();
    if (stopped) {
      notify();
      return;
    }
    nextDelay = delayMs;
    timer = clock.setTimeout(() => {
      timer = null;
      nextDelay = null;
      void tick();
    }, delayMs);
    notify();
  }

  function scheduleVisibilityCheck(): void {
    schedule(visibilityCheckMs);
  }

  function accountWait(): void {
    const now = clock.now();
    const visible = isVisible();
    if (lastTickAt !== null && visible) {
      visibleWaitMs += Math.max(0, now - lastTickAt);
    }
    lastTickAt = now;
  }

  async function tick(): Promise<void> {
    if (stopped || !isCurrent()) {
      stop();
      return;
    }
    if (!isVisible()) {
      lastTickAt = clock.now();
      scheduleVisibilityCheck();
      return;
    }
    accountWait();
    if (visibleWaitMs >= maxWaitMs) {
      timedOut = true;
      clearTimer();
      notify();
      return;
    }
    notify();
    if (cycleInFlight) {
      schedule(currentIntervalMs);
      return;
    }
    cycleInFlight = true;
    cycles += 1;
    const controller = beginCycle();
    let result: TourCycleResult;
    try {
      result = await options.runCycle(controller.signal);
    } catch {
      result = { ok: false };
    }
    const aborted = finishCycle(controller);
    cycleInFlight = false;
    if (stopped || !isCurrent()) {
      stop();
      return;
    }
    if (aborted) {
      if (!running) {
        notify();
        return;
      }
      if (isVisible()) {
        schedule(0);
      } else {
        lastTickAt = clock.now();
        scheduleVisibilityCheck();
      }
      return;
    }
    if (result.loginRequired === true) {
      suspendForLogin();
      return;
    }
    if (result.ok) {
      consecutiveFailures = 0;
    } else {
      failures += 1;
      consecutiveFailures += 1;
    }
    if (retryRequested) {
      retryRequested = false;
      schedule(0);
      return;
    }
    if (visibleWaitMs >= maxWaitMs) {
      timedOut = true;
      clearTimer();
      notify();
      return;
    }
    const delay =
      result.ok
        ? currentIntervalMs
        : BACKOFF_MS[Math.min(consecutiveFailures - 1, BACKOFF_MS.length - 1)] ??
          MAX_BACKOFF_MS;
    schedule(delay);
  }

  async function refreshOnce(): Promise<void> {
    if (!isCurrent() || cycleInFlight || !isVisible()) {
      return;
    }
    cycleInFlight = true;
    cycles += 1;
    const controller = beginCycle();
    let result: TourCycleResult;
    try {
      result = await options.runCycle(controller.signal);
    } catch {
      result = { ok: false };
    }
    const aborted = finishCycle(controller);
    cycleInFlight = false;
    const shouldRestart = retryRequested;
    retryRequested = false;
    if (aborted || !isCurrent()) {
      return;
    }
    if (result.loginRequired === true) {
      suspendForLogin();
      return;
    }
    if (shouldRestart) {
      retry();
      return;
    }
    notify();
  }

  function start(): void {
    if (running) {
      return;
    }
    running = true;
    stopped = false;
    timedOut = false;
    loginRequired = false;
    visibleWaitMs = 0;
    lastTickAt = clock.now();
    if (!isVisible()) {
      scheduleVisibilityCheck();
      return;
    }
    schedule(0);
  }

  function stop(): void {
    stopped = true;
    running = false;
    abortCycle();
    clearTimer();
    notify();
  }

  function retry(): void {
    visibleWaitMs = 0;
    consecutiveFailures = 0;
    timedOut = false;
    loginRequired = false;
    lastTickAt = clock.now();
    if (cycleInFlight) {
      retryRequested = true;
      return;
    }
    if (!running) {
      start();
      notify();
      return;
    }
    stopped = false;
    schedule(0);
  }

  function visibilityChanged(): void {
    if (!isVisible() && mayAbortCycle()) {
      abortCycle();
    }
    if (!running || stopped) {
      notify();
      return;
    }
    if (isVisible()) {
      lastTickAt = clock.now();
      schedule(0);
    } else {
      clearTimer();
      scheduleVisibilityCheck();
    }
  }

  function suspendForLogin(): void {
    loginRequired = true;
    running = false;
    abortCycle();
    clearTimer();
    notify();
  }

  function updateInterval(nextIntervalMs: number): void {
    currentIntervalMs = nextIntervalMs;
    if (stopped) {
      // A one-shot visibility refresh may have found a state that needs a
      // periodic cadence again (for example a completed step that reopened).
      start();
      return;
    }
    if (
      running &&
      !cycleInFlight &&
      nextDelay !== null &&
      nextDelay > nextIntervalMs
    ) {
      schedule(nextIntervalMs);
    }
  }

  return {
    start,
    stop,
    retry,
    refreshOnce: () => {
      void refreshOnce();
    },
    visibilityChanged,
    suspendForLogin,
    updateInterval,
    isRunning: () => running && !stopped,
    nextDelayMs: () => nextDelay,
    stats,
  };
}
