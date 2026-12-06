'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import type { DemoTour, SandboxSummary } from '@nexus/contracts';
import {
  clearTourState,
  getSessionStorage,
  readTourState,
  writeTourState,
  type DemoTourState,
} from './tour-storage';
import {
  createEpochGuard,
  reconcileStoredTour,
  restoredTourMatchesSandbox,
  type TourEpochGuard,
} from './tour-state';
import { createTourReader, loadTourSnapshot } from './tour-reader';
import {
  evaluateStep,
  findResumeSuggestion,
  pollingIntervalForEvaluation,
  requiredFactsForStep,
  type ResumeSuggestion,
  type StepEvaluation,
  type TourSnapshot,
} from './tour-conditions';
import { createTourPoller, type TourPoller } from './tour-polling';

export interface TourSessionAccount {
  readonly displayName: string;
  readonly username: string;
  readonly roles: readonly string[];
  readonly expiresAt: string | null;
}

export interface TourSessionInfo {
  readonly account: TourSessionAccount;
  readonly sandbox: SandboxSummary | null;
}

export interface TourScreenRegistration {
  readonly screen: string;
  readonly key?: string | null;
}

export interface TourProviderValue {
  /** Structurally valid stored progress; not yet reconciled with a catalog. */
  readonly restored: DemoTourState | null;
  /** Reconciled active tour, if a stored tour could be restored. */
  readonly tour: DemoTourState | null;
  readonly snapshot: TourSnapshot | null;
  readonly evaluation: StepEvaluation | null;
  readonly resumeSuggestion: ResumeSuggestion | null;
  /** Validated public tour definitions cached for the login banner/resume. */
  readonly definitions: readonly DemoTour[] | null;
  readonly storageAvailable: boolean;
  readonly session: TourSessionInfo | null;
  readonly activeScreen: TourScreenRegistration | null;
  readonly bootstrapNotice: string | null;
  readonly registerSession: (session: TourSessionInfo) => () => void;
  readonly registerScreen: (registration: TourScreenRegistration) => () => void;
  readonly retryBootstrap: () => void;
  readonly retryStatus: () => void;
  readonly getEpoch: () => number;
  readonly advanceEpoch: () => number;
}

const TourContext = createContext<TourProviderValue | null>(null);

function sessionSignature(session: TourSessionInfo): string {
  return [
    session.account.username,
    session.account.expiresAt ?? '',
    session.account.roles.join(','),
    session.sandbox?.id ?? '',
    session.sandbox?.status ?? '',
    session.sandbox?.businessEffectiveAt ?? '',
  ].join('|');
}

/**
 * Root provider for the demo tour player. In F75 it is deliberately inert:
 * it restores structurally valid per-tab state, tracks the authenticated
 * session/screen and invalidates epochs, but performs no catalog/progress
 * reads, timers or automatic navigation.
 */
export function TourProvider({ children }: { readonly children: ReactNode }) {
  const [restored, setRestored] = useState<DemoTourState | null>(null);
  const [tour, setTour] = useState<DemoTourState | null>(null);
  const [snapshot, setSnapshot] = useState<TourSnapshot | null>(null);
  const [evaluation, setEvaluation] = useState<StepEvaluation | null>(null);
  const [resumeSuggestion, setResumeSuggestion] = useState<ResumeSuggestion | null>(null);
  const [definitions, setDefinitions] = useState<readonly DemoTour[] | null>(null);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [session, setSession] = useState<TourSessionInfo | null>(null);
  const [activeScreen, setActiveScreen] = useState<TourScreenRegistration | null>(null);
  const [bootstrapNotice, setBootstrapNotice] = useState<string | null>(null);
  const [bootstrapRetry, setBootstrapRetry] = useState(0);
  const [epochGuard] = useState<TourEpochGuard>(createEpochGuard);
  const sessionRef = useRef<TourSessionInfo | null>(null);
  const tourRef = useRef<DemoTourState | null>(null);
  const generationRef = useRef(0);
  const screenRef = useRef<TourScreenRegistration | null>(null);
  const bootstrapRef = useRef<string | null>(null);
  const bootstrapAttemptsRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const pollerRef = useRef<TourPoller | null>(null);
  const failuresRef = useRef(0);

  const clearActiveTour = useCallback(() => {
    tourRef.current = null;
    setTour(null);
    setSnapshot(null);
    setEvaluation(null);
    setResumeSuggestion(null);
    failuresRef.current = 0;
  }, []);

  const clearPrivateSnapshot = useCallback(() => {
    setSnapshot(null);
    setEvaluation(null);
    setResumeSuggestion(null);
  }, []);

  const retryStatus = useCallback(() => {
    failuresRef.current = 0;
    pollerRef.current?.retry();
  }, []);

  const retryBootstrap = useCallback(() => {
    bootstrapRef.current = null;
    bootstrapAttemptsRef.current = 0;
    setBootstrapNotice(null);
    setBootstrapRetry((value) => value + 1);
  }, []);

  useEffect(() => {
    const storage = getSessionStorage();
    if (storage === null) {
      setStorageAvailable(false);
      return;
    }
    const read = readTourState(storage);
    if (read.outcome === 'unavailable') {
      setStorageAvailable(false);
      return;
    }
    setRestored(read.state);
  }, []);

  useEffect(() => {
    if (restored === null) {
      return;
    }
    const sandboxId = session?.sandbox?.id ?? null;
    if (!restoredTourMatchesSandbox(restored, sandboxId)) {
      clearTourState(getSessionStorage());
      setRestored(null);
      clearActiveTour();
      epochGuard.advance();
    }
  }, [restored, session, epochGuard, clearActiveTour]);

  const bootstrapSessionUsername = session?.account.username ?? null;
  const bootstrapSessionSandboxId = session?.sandbox?.id ?? null;
  const bootstrapSessionKey = session === null ? null : sessionSignature(session);

  useEffect(() => {
    if (
      restored === null ||
      bootstrapSessionUsername === null ||
      bootstrapSessionSandboxId === null
    ) {
      return;
    }
    if (
      restored.sandboxId !== bootstrapSessionSandboxId ||
      definitions !== null
    ) {
      return;
    }
    const sandboxId = bootstrapSessionSandboxId;
    const key = `${bootstrapSessionUsername}:${restored.sandboxId}:${restored.tourId}`;
    if (bootstrapRef.current === key) {
      return;
    }
    bootstrapRef.current = key;
    bootstrapAttemptsRef.current += 1;
    const epoch = epochGuard.current();
    const controller = new AbortController();
    let cancelled = false;
    const retryLater = (): void => {
      if (bootstrapRef.current === key) {
        bootstrapRef.current = null;
      }
      if (bootstrapAttemptsRef.current >= 3) {
        setBootstrapNotice(
          'Tour progress could not be reconciled with the catalog. Retry when the server is available.',
        );
        return;
      }
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        setBootstrapRetry((value) => value + 1);
      }, 5000);
    };
    void (async () => {
      const result = await createTourReader().readCatalog(controller.signal);
      if (cancelled || controller.signal.aborted || epochGuard.current() !== epoch) {
        return;
      }
      if (!result.ok || result.value === null) {
        retryLater();
        return;
      }
      bootstrapAttemptsRef.current = 0;
      setDefinitions(result.value.tours);
      setBootstrapNotice(null);
      const reconciliation = reconcileStoredTour({
        state: restored,
        tours: result.value.tours,
        sandboxId,
      });
      if (reconciliation.state === null) {
        clearTourState(getSessionStorage());
        setRestored(null);
        clearActiveTour();
        epochGuard.advance();
      } else {
        setRestored(reconciliation.state);
        tourRef.current = reconciliation.state;
        setTour(reconciliation.state);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      if (bootstrapRef.current === key) {
        bootstrapRef.current = null;
      }
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [
    restored,
    bootstrapSessionKey,
    bootstrapSessionUsername,
    bootstrapSessionSandboxId,
    definitions,
    epochGuard,
    bootstrapRetry,
    clearActiveTour,
  ]);

  const registerSession = useCallback(
    (next: TourSessionInfo) => {
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      const previous = sessionRef.current;
      const sandboxChanged =
        previous !== null &&
        (previous.sandbox?.id ?? null) !== (next.sandbox?.id ?? null);
      if (sandboxChanged) {
        clearTourState(getSessionStorage());
        setRestored(null);
        clearActiveTour();
        epochGuard.advance();
      } else if (
        previous !== null &&
        sessionSignature(previous) !== sessionSignature(next)
      ) {
        // Account, expiry or sandbox-metadata change: private read facts are
        // invalidated even though the id-only tour state may survive.
        clearPrivateSnapshot();
        epochGuard.advance();
      }
      sessionRef.current = next;
      setSession(next);
      return () => {
        queueMicrotask(() => {
          if (generationRef.current !== generation) {
            return;
          }
          generationRef.current += 1;
          sessionRef.current = null;
          clearPrivateSnapshot();
          epochGuard.advance();
          setSession(null);
        });
      };
    },
    [epochGuard, clearActiveTour, clearPrivateSnapshot],
  );

  const registerScreen = useCallback((registration: TourScreenRegistration) => {
    screenRef.current = registration;
    setActiveScreen(registration);
    return () => {
      if (screenRef.current === registration) {
        screenRef.current = null;
        setActiveScreen(null);
      }
    };
  }, []);

  const getEpoch = useCallback(() => epochGuard.current(), [epochGuard]);
  const advanceEpoch = useCallback(() => epochGuard.advance(), [epochGuard]);

  const activeTourId = tour?.tourId ?? null;
  const activeStepId = tour?.stepId ?? null;
  const activeSandboxId = tour?.sandboxId ?? null;
  const activeStage = tour?.stage ?? null;
  const sessionKey = session === null ? null : sessionSignature(session);

  useEffect(() => {
    if (
      activeTourId === null ||
      activeStepId === null ||
      activeSandboxId === null ||
      activeStage !== 'playing' ||
      definitions === null ||
      sessionKey === null ||
      sessionRef.current?.sandbox == null
    ) {
      return;
    }
    const tourDefinition = definitions.find(
      (candidate) => candidate.id === activeTourId,
    );
    if (tourDefinition === undefined) {
      return;
    }
    const epoch = epochGuard.current();
    const reader = createTourReader();
    const controller = new AbortController();
    let disposed = false;
    failuresRef.current = 0;
    const poller = createTourPoller({
      intervalMs: 4000,
      isVisible: () => document.visibilityState !== 'hidden',
      isCurrent: () => !disposed && epochGuard.current() === epoch,
      runCycle: async () => {
        const current = tourRef.current;
        if (current === null) {
          return { ok: true };
        }
        const currentStep = tourDefinition.steps.find(
          (candidate) => candidate.id === current.stepId,
        );
        if (currentStep === undefined) {
          return { ok: true };
        }
        const observedAt = new Date().toISOString();
        const loaded = await loadTourSnapshot({
          step: currentStep,
          state: current,
          reader,
          now: observedAt,
          consecutiveFailures: failuresRef.current,
          signal: controller.signal,
        });
        if (disposed || epochGuard.current() !== epoch) {
          return { ok: true };
        }
        if (loaded.sandboxChanged) {
          clearTourState(getSessionStorage());
          clearActiveTour();
          epochGuard.advance();
          return { ok: true };
        }
        failuresRef.current =
          loaded.snapshot.failedFacts.length > 0
            ? failuresRef.current + 1
            : 0;
        const snapshotWithFailures =
          loaded.snapshot.consecutiveFailures === failuresRef.current
            ? loaded.snapshot
            : {
                ...loaded.snapshot,
                consecutiveFailures: failuresRef.current,
              };
        setSnapshot(snapshotWithFailures);
        const stateForCycle =
          loaded.bindings === current.bindings
            ? current
            : { ...current, bindings: loaded.bindings };
        const roles = sessionRef.current?.account.roles ?? [];
        const nextEvaluation = evaluateStep(
          currentStep,
          snapshotWithFailures,
          stateForCycle,
          roles,
          observedAt,
        );
        setEvaluation(nextEvaluation);
        setResumeSuggestion(
          findResumeSuggestion({
            tour: tourDefinition,
            snapshot: snapshotWithFailures,
            state: stateForCycle,
            roles,
            now: observedAt,
          }),
        );
        if (loaded.bindings !== current.bindings) {
          const next = { ...current, bindings: loaded.bindings };
          tourRef.current = next;
          setTour(next);
          const storage = getSessionStorage();
          if (storage !== null) {
            writeTourState(storage, next);
          }
          if (
            loaded.bindings.runId !== current.bindings.runId ||
            loaded.bindings.actionRevisionId !==
              current.bindings.actionRevisionId
          ) {
            failuresRef.current = 0;
            poller.retry();
          }
        }
        const interval = pollingIntervalForEvaluation(currentStep, nextEvaluation);
        if (interval === null) {
          poller.stop();
        } else {
          poller.updateInterval(interval);
        }
        if (loaded.loginRequired) {
          return { ok: false, loginRequired: true };
        }
        const requiredFacts = requiredFactsForStep(currentStep);
        const caseIsPrimary = current.bindings.caseId !== null;
        if (
          loaded.failedStatuses.some(
            (entry) =>
              (entry.status === 403 || entry.status === 404) &&
              (requiredFacts.includes(entry.fact) ||
                (caseIsPrimary && entry.fact === 'case')),
          )
        ) {
          // Clear the affected required facts and stop high-frequency retries;
          // the explicit Retry restarts after the role/record issue is fixed.
          // The primary case binding is included because the evaluator treats
          // its 403/404 as an explanation for every step, keeping both
          // decisions on the same fact set.
          poller.stop();
          return { ok: true };
        }
        return { ok: loaded.snapshot.failedFacts.length === 0 };
      },
    });
    pollerRef.current = poller;
    poller.start();
    const onVisibility = (): void => poller.visibilityChanged();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      controller.abort();
      poller.stop();
      if (pollerRef.current === poller) {
        pollerRef.current = null;
      }
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [
    activeTourId,
    activeStepId,
    activeSandboxId,
    activeStage,
    definitions,
    sessionKey,
    epochGuard,
    clearActiveTour,
  ]);

  const value = useMemo<TourProviderValue>(
    () => ({
      restored,
      tour,
      snapshot,
      evaluation,
      resumeSuggestion,
      definitions,
      storageAvailable,
      session,
      activeScreen,
      bootstrapNotice,
      registerSession,
      registerScreen,
      retryBootstrap,
      retryStatus,
      getEpoch,
      advanceEpoch,
    }),
    [
      restored,
      tour,
      snapshot,
      evaluation,
      resumeSuggestion,
      definitions,
      storageAvailable,
      session,
      activeScreen,
      bootstrapNotice,
      registerSession,
      registerScreen,
      retryBootstrap,
      retryStatus,
      getEpoch,
      advanceEpoch,
    ],
  );

  return <TourContext.Provider value={value}>{children}</TourContext.Provider>;
}

export function useTourProvider(): TourProviderValue {
  const value = useContext(TourContext);
  if (value === null) {
    throw new Error('The demo tour provider is not mounted.');
  }
  return value;
}

export function useTourSessionRegistration(): (
  session: TourSessionInfo,
) => () => void {
  return useTourProvider().registerSession;
}
