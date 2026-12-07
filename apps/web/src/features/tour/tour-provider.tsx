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
import { usePathname, useRouter } from 'next/navigation';
import type {
  CustomerTemplateId,
  DemoTour,
  DemoTourId,
  SandboxSummary,
} from '@nexus/contracts';
import {
  clearTourState,
  getSessionStorage,
  readTourState,
  writeTourState,
  type DemoTourState,
} from './tour-storage';
import {
  completeManualStep,
  createEpochGuard,
  createTourState,
  finishTour,
  reconcileStoredTour,
  restartTour,
  restoredTourMatchesSandbox,
  setTourCollapsed,
  visitStep,
  type TourEpochGuard,
} from './tour-state';
import { createTourReader, loadTourSnapshot } from './tour-reader';
import {
  emptyTourSnapshot,
  evaluateApplicability,
  evaluateStep,
  findResumeSuggestion,
  pollingIntervalForEvaluation,
  requiredFactsForStep,
  type ResumeSuggestion,
  type StepEvaluation,
  type TourSnapshot,
} from './tour-conditions';
import { createTourPoller, type TourPoller } from './tour-polling';
import { resolveTourTarget, type TourTargetBinding } from './tour-targets';
import {
  bindCustomerCaseExplicit,
  captureCustomerCandidate,
  captureLaunchBinding,
  restartTourBindings,
  type CustomerCaseBindingResult,
} from './tour-bindings';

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
  readonly start: (tourId: DemoTourId, tours?: readonly DemoTour[]) => void;
  readonly resume: () => void;
  readonly restart: () => Promise<void>;
  readonly exit: () => void;
  readonly finish: () => void;
  readonly goToStep: (stepId: string) => void;
  readonly back: () => void;
  readonly next: () => void;
  readonly showTarget: () => void;
  readonly setCollapsed: (collapsed: boolean) => void;
  readonly bindingNotice: string | null;
  readonly confirmCustomerCase: (
    caseId: string,
    customerTemplateId?: CustomerTemplateId | null,
  ) => Promise<CustomerCaseBindingResult | null>;
  readonly captureCustomerNavigation: (
    caseId: string,
    customerTemplateId: CustomerTemplateId,
  ) => void;
  readonly postLoginResume: boolean;
  readonly continueAfterLogin: () => void;
  readonly loginRequired: boolean;
  readonly assistantOpen: boolean;
  readonly reportAssistantOpen: (open: boolean) => void;
  readonly beginAccountSwitch: () => void;
  readonly endAccountSwitch: (outcome: 'signed-out' | 'failed') => void;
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
  const [bindingNotice, setBindingNotice] = useState<string | null>(null);
  const [observationPaused, setObservationPaused] = useState(false);
  const [postLoginResume, setPostLoginResume] = useState(false);
  const [loginRequired, setLoginRequired] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [sessionRegistration, setSessionRegistration] = useState(0);
  const [bootstrapRetry, setBootstrapRetry] = useState(0);
  const [epochGuard] = useState<TourEpochGuard>(createEpochGuard);
  const pathname = usePathname();
  const sessionRef = useRef<TourSessionInfo | null>(null);
  const tourRef = useRef<DemoTourState | null>(null);
  const generationRef = useRef(0);
  const screenRef = useRef<TourScreenRegistration | null>(null);
  const bootstrapRef = useRef<string | null>(null);
  const bootstrapAttemptsRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const pollerRef = useRef<TourPoller | null>(null);
  const failuresRef = useRef(0);
  const evaluationStepRef = useRef<string | null>(null);
  const customerCandidateRef = useRef<{
    readonly caseId: string;
    readonly customerTemplateId: CustomerTemplateId;
  } | null>(null);
  const restoredRef = useRef<DemoTourState | null>(null);
  const pendingLoginResumeRef = useRef(false);

  const clearActiveTour = useCallback(() => {
    tourRef.current = null;
    customerCandidateRef.current = null;
    setTour(null);
    setSnapshot(null);
    setEvaluation(null);
    setResumeSuggestion(null);
    setBindingNotice(null);
    failuresRef.current = 0;
  }, []);

  const clearPrivateSnapshot = useCallback(() => {
    setSnapshot(null);
    setEvaluation(null);
    setResumeSuggestion(null);
  }, []);

  const retryStatus = useCallback(() => {
    failuresRef.current = 0;
    setLoginRequired(false);
    pollerRef.current?.retry();
  }, []);

  const reportAssistantOpen = useCallback((open: boolean) => {
    setAssistantOpen(open);
  }, []);

  const beginAccountSwitch = useCallback(() => {
    setPostLoginResume(false);
    setObservationPaused(true);
    pollerRef.current?.stop();
  }, []);

  const endAccountSwitch = useCallback((outcome: 'signed-out' | 'failed') => {
    if (outcome === 'failed') {
      setObservationPaused(false);
    }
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
    restoredRef.current = read.state;
  }, []);

  // A login page reached while a tour is stored is the only transition that
  // offers the explicit post-login Continue. Ordinary route changes also
  // detach and reattach the shell, but they are not logins and must not
  // resurface the offer or restart the post-login banner.
  useEffect(() => {
    if (
      pathname === '/login' &&
      (tourRef.current !== null || restoredRef.current !== null)
    ) {
      pendingLoginResumeRef.current = true;
    }
  }, [pathname, tour, restored]);

  useEffect(() => {
    if (restored === null) {
      return;
    }
    const sandboxId = session?.sandbox?.id ?? null;
    if (!restoredTourMatchesSandbox(restored, sandboxId)) {
      clearTourState(getSessionStorage());
      restoredRef.current = null;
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
        restoredRef.current = null;
        setRestored(null);
        clearActiveTour();
        epochGuard.advance();
      } else {
        restoredRef.current = reconciliation.state;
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
        restoredRef.current = null;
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
      setObservationPaused(false);
      setLoginRequired(false);
      if (
        pendingLoginResumeRef.current &&
        (tourRef.current !== null || restoredRef.current !== null)
      ) {
        pendingLoginResumeRef.current = false;
        setPostLoginResume(true);
      }
      sessionRef.current = next;
      setSession(next);
      setSessionRegistration((value) => value + 1);
      return () => {
        // Invalidate in-flight reads synchronously on shell detach. The
        // microtask only clears the visible session when no newer bridge
        // registration superseded this one.
        epochGuard.advance();
        queueMicrotask(() => {
          if (generationRef.current !== generation) {
            return;
          }
          generationRef.current += 1;
          sessionRef.current = null;
          clearPrivateSnapshot();
          setSession(null);
        });
      };
    },
    [epochGuard, clearActiveTour, clearPrivateSnapshot],
  );

  const registerScreen = useCallback((registration: TourScreenRegistration) => {
    const previous = screenRef.current;
    if (
      previous !== null &&
      previous.screen === registration.screen &&
      (previous.key ?? null) === (registration.key ?? null)
    ) {
      return () => {
        if (screenRef.current === registration) {
          screenRef.current = null;
          setActiveScreen(null);
        }
      };
    }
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
  const router = useRouter();

  const persistTour = useCallback((next: DemoTourState | null) => {
    tourRef.current = next;
    setTour(next);
    const storage = getSessionStorage();
    if (next === null) {
      clearTourState(storage);
    } else {
      const written = writeTourState(storage, next);
      if (!written.ok && written.outcome === 'unavailable') {
        setStorageAvailable(false);
      }
    }
  }, []);

  const adoptDefinitions = useCallback((tours: readonly DemoTour[]) => {
    setDefinitions((current) => current ?? tours);
  }, []);

  const tourBinding = useCallback(
    (state: DemoTourState, tour: DemoTour): TourTargetBinding => ({
      caseId: state.bindings.caseId,
      documentId: state.bindings.documentId,
      proposalId: state.bindings.proposalId,
      customerTemplateId: state.bindings.customerTemplateId,
      customerTemplateIds:
        tour.binding.kind === 'customer_case'
          ? tour.binding.customerTemplateIds
          : [],
    }),
    [],
  );

  const targetPath = useCallback(
    (state: DemoTourState, tour: DemoTour): string | null => {
      const step = tour.steps.find((candidate) => candidate.id === state.stepId);
      if (step === undefined) {
        return null;
      }
      const resolved = resolveTourTarget(step, tourBinding(state, tour));
      return resolved.kind === 'available' ? resolved.path : null;
    },
    [tourBinding],
  );

  const navigateTo = useCallback(
    (path: string | null) => {
      if (path === null) {
        return;
      }
      const hashIndex = path.indexOf('#');
      if (hashIndex >= 0) {
        const base = path.slice(0, hashIndex);
        if (window.location.pathname === base) {
          window.location.hash = path.slice(hashIndex + 1);
          return;
        }
      }
      router.push(path);
    },
    [router],
  );

  const activeDefinition = useCallback((): DemoTour | null => {
    const current = tourRef.current;
    if (current === null) {
      return null;
    }
    return definitions?.find((candidate) => candidate.id === current.tourId) ?? null;
  }, [definitions]);

  const start = useCallback(
    (tourId: DemoTourId, tours?: readonly DemoTour[]) => {
      const pool = tours ?? definitions;
      const sandboxId = sessionRef.current?.sandbox?.id;
      if (pool === null || sandboxId === undefined) {
        return;
      }
      const definition = pool.find((candidate) => candidate.id === tourId);
      if (definition === undefined) {
        return;
      }
      if (tours !== undefined) {
        adoptDefinitions(tours);
      }
      setPostLoginResume(false);
      setLoginRequired(false);
      const next = createTourState({
        sandboxId,
        tour: definition,
        now: new Date().toISOString(),
      });
      customerCandidateRef.current = null;
      setBindingNotice(null);
      persistTour(next);
      navigateTo(targetPath(next, definition));
    },
    [adoptDefinitions, definitions, navigateTo, persistTour, targetPath],
  );

  const resume = useCallback(() => {
    setPostLoginResume(false);
    const current = tourRef.current;
    if (current !== null) {
      const definition = definitions?.find(
        (candidate) => candidate.id === current.tourId,
      );
      if (definition !== undefined) {
        navigateTo(targetPath(current, definition));
      }
      return;
    }
    if (restored !== null) {
      tourRef.current = restored;
      setTour(restored);
      const definition = definitions?.find(
        (candidate) => candidate.id === restored.tourId,
      );
      if (definition !== undefined) {
        navigateTo(targetPath(restored, definition));
      }
    }
  }, [definitions, navigateTo, restored, targetPath]);

  const restart = useCallback(async () => {
    setPostLoginResume(false);
    const current = tourRef.current;
    const definition = activeDefinition();
    if (current === null || definition === null) {
      return;
    }
    const reader = createTourReader();
    const catalogResult = await reader.readCatalog();
    const catalog = catalogResult.ok ? catalogResult.value : null;
    const { bindings } = restartTourBindings({
      tour: definition,
      catalog,
      sandboxId: current.sandboxId,
      current: current.bindings,
    });
    const next = restartTour({
      state: current,
      tour: definition,
      now: new Date().toISOString(),
      bindings,
    });
    persistTour(next);
    navigateTo(targetPath(next, definition));
  }, [activeDefinition, navigateTo, persistTour, targetPath]);

  const exit = useCallback(() => {
    setPostLoginResume(false);
    setLoginRequired(false);
    pendingLoginResumeRef.current = false;
    clearTourState(getSessionStorage());
    restoredRef.current = null;
    setRestored(null);
    clearActiveTour();
  }, [clearActiveTour]);

  const finish = useCallback(() => {
    const current = tourRef.current;
    if (current === null) {
      return;
    }
    setPostLoginResume(false);
    persistTour(finishTour(current));
  }, [persistTour]);

  const goToStep = useCallback(
    (stepId: string) => {
      setPostLoginResume(false);
      const current = tourRef.current;
      const definition = activeDefinition();
      if (current === null || definition === null) {
        return;
      }
      const next = visitStep(current, definition, stepId);
      if (next === null) {
        return;
      }
      persistTour(next);
      navigateTo(targetPath(next, definition));
    },
    [activeDefinition, navigateTo, persistTour, targetPath],
  );

  const move = useCallback(
    (direction: -1 | 1) => {
      setPostLoginResume(false);
      const current = tourRef.current;
      const definition = activeDefinition();
      if (current === null || definition === null) {
        return;
      }
      const index = definition.steps.findIndex((step) => step.id === current.stepId);
      if (index < 0) {
        return;
      }
      let base = current;
      const step = definition.steps[index];
      if (
        direction === 1 &&
        step !== undefined &&
        step.completion.kind === 'manual' &&
        evaluation !== null &&
        evaluationStepRef.current === current.stepId &&
        evaluation.state === 'ready'
      ) {
        base = completeManualStep(base, definition, step.id);
      }
      const snapshotForApplicability =
        snapshot ??
        emptyTourSnapshot({
          sandboxId: base.sandboxId,
          observedAt: new Date().toISOString(),
        });
      for (let cursor = index + direction; cursor >= 0 && cursor < definition.steps.length; cursor += direction) {
        const candidate = definition.steps[cursor];
        if (candidate === undefined) {
          continue;
        }
        const applicability = evaluateApplicability({
          step: candidate,
          snapshot: snapshotForApplicability,
          bindings: base.bindings,
          state: base,
        });
        if (applicability === 'false') {
          continue;
        }
        const next = visitStep(base, definition, candidate.id);
        if (next === null) {
          continue;
        }
        persistTour(next);
        navigateTo(targetPath(next, definition));
        return;
      }
      if (direction === 1) {
        persistTour(finishTour(base));
      }
    },
    [
      activeDefinition,
      evaluation,
      navigateTo,
      persistTour,
      snapshot,
      targetPath,
    ],
  );

  const back = useCallback(() => move(-1), [move]);
  const next = useCallback(() => move(1), [move]);

  const showTarget = useCallback(() => {
    setPostLoginResume(false);
    const current = tourRef.current;
    const definition = activeDefinition();
    if (current === null || definition === null) {
      return;
    }
    navigateTo(targetPath(current, definition));
  }, [activeDefinition, navigateTo, targetPath]);

  const continueAfterLogin = useCallback(() => {
    setPostLoginResume(false);
    showTarget();
  }, [showTarget]);

  const setCollapsed = useCallback(
    (collapsed: boolean) => {
      const current = tourRef.current;
      if (current === null) {
        return;
      }
      persistTour(setTourCollapsed(current, collapsed));
    },
    [persistTour],
  );

  const customerReader = useCallback(
    () => ({
      readCase: (id: string) =>
        createTourReader()
          .readCase(id)
          .then((read) => (read.ok ? read.value : null)),
      readCaseRun: (id: string) =>
        createTourReader()
          .readRun(id)
          .then((read) =>
            read.ok && read.value !== null
              ? { runId: read.value.id, definitionName: read.value.definitionName }
              : null,
          ),
    }),
    [],
  );

  const persistBindingResult = useCallback(
    (result: Extract<CustomerCaseBindingResult, { kind: 'bound' }>): void => {
      const current = tourRef.current;
      if (current === null) {
        return;
      }
      const next = { ...current, bindings: result.bindings };
      persistTour(next);
      customerCandidateRef.current = null;
      setBindingNotice(null);
    },
    [persistTour],
  );

  const confirmCustomerCase = useCallback(
    async (caseId: string, customerTemplateId?: CustomerTemplateId | null) => {
      const current = tourRef.current;
      const definition = activeDefinition();
      const sandboxId = sessionRef.current?.sandbox?.id;
      if (current === null || definition === null || sandboxId === undefined) {
        return null;
      }
      const result = await bindCustomerCaseExplicit({
        tour: definition,
        sandboxId,
        caseId,
        customerTemplateId:
          customerTemplateId === undefined
            ? current.bindings.customerTemplateId
            : customerTemplateId,
        current: current.bindings,
        reader: customerReader(),
      });
      if (result.kind === 'bound') {
        persistBindingResult(result);
        pollerRef.current?.retry();
      } else {
        setBindingNotice(result.reason);
      }
      return result;
    },
    [activeDefinition, customerReader, persistBindingResult],
  );

  /**
   * Automatic C capture candidate from the customer launcher navigation. The
   * candidate is validated by the observation cycle (GET case/run) before the
   * binding is persisted; it never overrides an existing case binding.
   */
  const captureCustomerNavigation = useCallback(
    (caseId: string, customerTemplateId: CustomerTemplateId) => {
      const current = tourRef.current;
      const definition = activeDefinition();
      if (current === null || definition === null) {
        return;
      }
      if (current.stage !== 'playing' || current.bindings.caseId !== null) {
        return;
      }
      if (definition.binding.kind !== 'customer_case') {
        return;
      }
      customerCandidateRef.current = { caseId, customerTemplateId };
      setBindingNotice(null);
      pollerRef.current?.retry();
    },
    [activeDefinition],
  );

  const activeTourId = tour?.tourId ?? null;
  const activeStepId = tour?.stepId ?? null;
  const activeSandboxId = tour?.sandboxId ?? null;
  const activeStage = tour?.stage ?? null;
  const sessionKey = session === null ? null : sessionSignature(session);

  useEffect(() => {
    evaluationStepRef.current = null;
    setEvaluation(null);
    setResumeSuggestion(null);
  }, [activeStepId]);

  useEffect(() => {
    if (
      activeTourId === null ||
      activeStepId === null ||
      activeSandboxId === null ||
      activeStage !== 'playing' ||
      definitions === null ||
      sessionKey === null ||
      observationPaused ||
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
        let cycleBindings = loaded.bindings;
        if (
          tourDefinition.binding.kind === 'launch' &&
          cycleBindings.caseId === null &&
          snapshotWithFailures.catalog !== null
        ) {
          const captured = captureLaunchBinding({
            tour: tourDefinition,
            catalog: snapshotWithFailures.catalog,
            sandboxId: current.sandboxId,
            current: cycleBindings,
          });
          if (captured.kind === 'bound') {
            cycleBindings = captured.bindings;
          }
        }
        if (
          tourDefinition.binding.kind === 'customer_case' &&
          cycleBindings.caseId === null &&
          customerCandidateRef.current !== null
        ) {
          const candidate = customerCandidateRef.current;
          const captured = await captureCustomerCandidate({
            tour: tourDefinition,
            sandboxId: current.sandboxId,
            caseId: candidate.caseId,
            customerTemplateId: candidate.customerTemplateId,
            current: cycleBindings,
            reader: customerReader(),
          });
          if (disposed || epochGuard.current() !== epoch) {
            return { ok: true };
          }
          if (captured.kind === 'bound') {
            cycleBindings = captured.bindings;
            customerCandidateRef.current = null;
            setBindingNotice(null);
          } else if (captured.kind === 'waiting') {
            setBindingNotice(captured.reason);
          } else {
            customerCandidateRef.current = null;
            setBindingNotice(captured.reason);
          }
        }
        const stateForCycle =
          cycleBindings === current.bindings
            ? current
            : { ...current, bindings: cycleBindings };
        const roles = sessionRef.current?.account.roles ?? [];
        const nextEvaluation = evaluateStep(
          currentStep,
          snapshotWithFailures,
          stateForCycle,
          roles,
          observedAt,
        );
        evaluationStepRef.current = current.stepId;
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
        if (cycleBindings !== current.bindings) {
          const next = { ...current, bindings: cycleBindings };
          tourRef.current = next;
          setTour(next);
          const storage = getSessionStorage();
          if (storage !== null) {
            writeTourState(storage, next);
          }
          if (
            cycleBindings.runId !== current.bindings.runId ||
            cycleBindings.actionRevisionId !==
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
          setLoginRequired(true);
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
    sessionRegistration,
    observationPaused,
    epochGuard,
    clearActiveTour,
    customerReader,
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
      start,
      resume,
      restart,
      exit,
      finish,
      goToStep,
      back,
      next,
      showTarget,
      setCollapsed,
      bindingNotice,
      confirmCustomerCase,
      captureCustomerNavigation,
      postLoginResume,
      continueAfterLogin,
      loginRequired,
      assistantOpen,
      reportAssistantOpen,
      beginAccountSwitch,
      endAccountSwitch,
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
      start,
      resume,
      restart,
      exit,
      finish,
      goToStep,
      back,
      next,
      showTarget,
      setCollapsed,
      bindingNotice,
      confirmCustomerCase,
      captureCustomerNavigation,
      postLoginResume,
      continueAfterLogin,
      loginRequired,
      assistantOpen,
      reportAssistantOpen,
      beginAccountSwitch,
      endAccountSwitch,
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
