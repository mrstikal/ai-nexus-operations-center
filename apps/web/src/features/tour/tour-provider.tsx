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
  CaseTab,
  CustomerTemplateId,
  DemoTour,
  DemoTourId,
  SandboxSummary,
} from '@nexus/contracts';
import {
  CaseTabSchema,
  UuidSchema,
} from '@nexus/contracts';
import {
  clearTourState,
  emptyTourBindings,
  getSessionStorage,
  readTourState,
  writeTourState,
  type DemoTourBindings,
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
import { createTourReader, loadTourSnapshot, type TourReader } from './tour-reader';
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
  /** Actual selection owned by the screen, not the possibly stale URL. */
  readonly tab?: CaseTab | null;
  readonly proposalId?: string | null;
}

export interface TourTargetSelection {
  readonly pathname: string;
  readonly tab: CaseTab | null;
  readonly proposalId: string | null;
  readonly nonce: number;
}

export interface TourObservationStatus {
  readonly slow: boolean;
  readonly timedOut: boolean;
}

interface TourObservationResult {
  readonly state: DemoTourState;
  readonly definition: DemoTour;
  readonly evaluation: StepEvaluation;
  readonly snapshot: TourSnapshot;
  readonly previousBindings: DemoTourBindings;
  readonly trustedSandbox: boolean;
  readonly loginRequired: boolean;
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
  readonly observationStatus: TourObservationStatus;
  /** Pending exact tab/proposal selection requested by tour navigation. */
  readonly targetSelection: TourTargetSelection | null;
  /** Pending scroll/highlight request bound to the step that asked for it. */
  readonly highlightRequest: {
    readonly nonce: number;
    readonly stepId: string;
  } | null;
  readonly requestHighlight: () => void;
  readonly acknowledgeHighlight: () => void;
  readonly registerSession: (session: TourSessionInfo) => () => void;
  readonly registerScreen: (registration: TourScreenRegistration) => () => void;
  /** Reports the screen's actual tab/proposal selection for target equality. */
  readonly reportScreenView: (registration: TourScreenRegistration | null) => void;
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

function selectionFromPath(
  path: string,
): Omit<TourTargetSelection, 'nonce'> | null {
  const hashIndex = path.indexOf('#');
  const withoutHash = hashIndex >= 0 ? path.slice(0, hashIndex) : path;
  const questionIndex = withoutHash.indexOf('?');
  const pathname =
    questionIndex >= 0 ? withoutHash.slice(0, questionIndex) : withoutHash;
  const params = new URLSearchParams(
    questionIndex >= 0 ? withoutHash.slice(questionIndex + 1) : '',
  );
  const parsedTab = CaseTabSchema.safeParse(params.get('tab'));
  const rawProposal = params.get('proposal');
  const parsedProposal =
    rawProposal === null ? null : UuidSchema.safeParse(rawProposal);
  const tab = parsedTab.success ? parsedTab.data : null;
  const proposalId = parsedProposal?.success ? parsedProposal.data : null;
  if (tab === null && proposalId === null) {
    return null;
  }
  return { pathname, tab, proposalId };
}

function clearCaseRecords(bindings: DemoTourBindings): DemoTourBindings {
  return {
    ...bindings,
    caseId: null,
    documentId: null,
    runId: null,
    proposalId: null,
    actionRevisionId: null,
  };
}

/**
 * Restored ids are only hints until their server relationships are checked.
 * A successful read proves a mismatch and clears the affected identity;
 * unavailable reads keep the ids for the regular observation retry.
 */
async function validateRestoredBindings(
  state: DemoTourState,
  reader: TourReader,
  tour: DemoTour | undefined,
): Promise<DemoTourState | null> {
  const sandbox = await reader.readSandbox();
  if (!sandbox.ok || sandbox.value === null) {
    return state;
  }
  if (sandbox.value.id !== state.sandboxId) {
    return null;
  }

  let bindings = state.bindings;
  const caseId = bindings.caseId;
  if (caseId !== null) {
    const detail = await reader.readCase(caseId);
    if (detail.ok && detail.value !== null) {
      if (
        detail.value.id !== caseId ||
        detail.value.sandboxId !== state.sandboxId
      ) {
        return null;
      }
      if (bindings.runId !== null) {
        const run = await reader.readRun(caseId);
        if (
          run.ok &&
          run.value !== null &&
          (run.value.id !== bindings.runId || run.value.caseId !== caseId)
        ) {
          bindings = { ...bindings, runId: null };
        }
      }
      if (bindings.proposalId !== null) {
        const proposal = await reader.readProposalProgress(bindings.proposalId);
        if (proposal.ok && proposal.value !== null) {
          if (
            proposal.value.detail.proposal.caseId !== caseId ||
            proposal.value.detail.proposal.sandboxId !== state.sandboxId
          ) {
            bindings = {
              ...bindings,
              proposalId: null,
              actionRevisionId: null,
            };
          } else if (
            proposal.value.detail.revision.id !== bindings.actionRevisionId
          ) {
            bindings = {
              ...bindings,
              actionRevisionId: proposal.value.detail.revision.id,
            };
          }
        }
      }
      if (bindings.documentId !== null) {
        const document = await reader.readDocument(bindings.documentId);
        if (
          document.ok &&
          document.value !== null &&
          (document.value.documentId !== bindings.documentId ||
            document.value.caseId !== caseId)
        ) {
          bindings = { ...bindings, documentId: null };
        }
      }
    } else if (!detail.ok && detail.status === 404) {
      bindings =
        tour?.binding.kind === 'launch'
          ? emptyTourBindings()
          : clearCaseRecords(bindings);
    }
  }

  if (bindings === state.bindings) {
    return state;
  }
  return { ...state, bindings };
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
  const [screen, setScreen] = useState<TourScreenRegistration | null>(null);
  const [screenView, setScreenView] = useState<TourScreenRegistration | null>(null);
  const [bootstrapNotice, setBootstrapNotice] = useState<string | null>(null);
  const [bindingNotice, setBindingNotice] = useState<string | null>(null);
  const [observationPaused, setObservationPaused] = useState(false);
  const [observationStatus, setObservationStatus] = useState<TourObservationStatus>({
    slow: false,
    timedOut: false,
  });
  const [targetSelection, setTargetSelection] =
    useState<TourTargetSelection | null>(null);
  const [highlightRequest, setHighlightRequest] = useState<{
    readonly nonce: number;
    readonly stepId: string;
  } | null>(null);
  const highlightNonceRef = useRef(0);
  const selectionNonceRef = useRef(0);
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
  const observationPromiseRef = useRef<Promise<TourObservationResult | null> | null>(
    null,
  );
  const navigationObservationCountRef = useRef(0);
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
      const reader = createTourReader();
      const result = await reader.readCatalog(controller.signal);
      if (cancelled || controller.signal.aborted || epochGuard.current() !== epoch) {
        return;
      }
      if (!result.ok || result.value === null) {
        retryLater();
        return;
      }
      bootstrapAttemptsRef.current = 0;
      const reconciliation = reconcileStoredTour({
        state: restored,
        tours: result.value.tours,
        sandboxId,
      });
      if (reconciliation.state === null) {
        setDefinitions(result.value.tours);
        setBootstrapNotice(null);
        clearTourState(getSessionStorage());
        restoredRef.current = null;
        setRestored(null);
        clearActiveTour();
        epochGuard.advance();
        return;
      }
      const reconciled = reconciliation.state;
      const tourDefinition = result.value.tours.find(
        (candidate) => candidate.id === reconciled.tourId,
      );
      const validated = await validateRestoredBindings(
        reconciled,
        reader,
        tourDefinition,
      );
      if (cancelled || controller.signal.aborted || epochGuard.current() !== epoch) {
        return;
      }
      if (validated === null) {
        setDefinitions(result.value.tours);
        setBootstrapNotice(null);
        clearTourState(getSessionStorage());
        restoredRef.current = null;
        setRestored(null);
        clearActiveTour();
        epochGuard.advance();
        return;
      }
      const state = validated;
      restoredRef.current = state;
      setRestored(state);
      setDefinitions(result.value.tours);
      setBootstrapNotice(null);
      const storage = getSessionStorage();
      if (storage !== null) {
        writeTourState(storage, state);
      }
      tourRef.current = state;
      setTour(state);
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
          setScreen(null);
        }
      };
    }
    screenRef.current = registration;
    setScreen(registration);
    return () => {
      if (screenRef.current === registration) {
        screenRef.current = null;
        setScreen(null);
      }
    };
  }, []);

  /**
   * Screens report their actual tab/proposal selection so target equality is
   * not inferred from a URL that manual selection does not update. A matching
   * report acknowledges and clears a pending tour navigation request.
   */
  const reportScreenView = useCallback(
    (registration: TourScreenRegistration | null) => {
      // Without an active or restored tour no target equality is evaluated, so
      // unrelated screens never push state into the tour provider.
      if (tourRef.current === null && restoredRef.current === null) {
        return;
      }
      setScreenView(registration);
      setTargetSelection((current) => {
        if (current === null || registration === null) {
          return current;
        }
        if (current.pathname !== registration.screen) {
          return current;
        }
        const tabMatches =
          current.tab === null || registration.tab === current.tab;
        const proposalMatches =
          current.proposalId === null ||
          registration.proposalId === current.proposalId;
        return tabMatches && proposalMatches ? null : current;
      });
    },
    [],
  );

  const requestHighlight = useCallback(() => {
    const current = tourRef.current;
    if (current === null) {
      return;
    }
    highlightNonceRef.current += 1;
    setHighlightRequest({
      nonce: highlightNonceRef.current,
      stepId: current.stepId,
    });
  }, []);

  const acknowledgeHighlight = useCallback(() => {
    setHighlightRequest(null);
  }, []);

  const activeScreen = useMemo<TourScreenRegistration | null>(() => {
    if (screen === null) {
      return null;
    }
    if (screenView !== null && screenView.screen === screen.screen) {
      return {
        ...screen,
        tab: screenView.tab ?? null,
        proposalId: screenView.proposalId ?? null,
      };
    }
    return screen;
  }, [screen, screenView]);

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
      const selection = selectionFromPath(path);
      if (selection !== null) {
        selectionNonceRef.current += 1;
        setTargetSelection({ ...selection, nonce: selectionNonceRef.current });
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

  const isSameTour = useCallback(
    (expected: DemoTourState, latest: DemoTourState | null): boolean =>
      latest !== null &&
      latest.tourId === expected.tourId &&
      latest.sandboxId === expected.sandboxId &&
      latest.startedAt === expected.startedAt,
    [],
  );

  const isSameActiveStep = useCallback(
    (expected: DemoTourState): boolean => {
      const latest = tourRef.current;
      return (
        latest !== null &&
        isSameTour(expected, latest) &&
        latest.stepId === expected.stepId
      );
    },
    [isSameTour],
  );

  /**
   * One bounded observation shared by the scheduler and every explicit
   * navigation. It verifies the sandbox before bound records, applies only a
   * still-current step and returns the fresh evaluation used for movement.
   */
  const runObservation = useCallback(
    async (input?: {
      readonly signal?: AbortSignal;
      readonly isCurrent?: () => boolean;
    }) => {
      if (observationPromiseRef.current !== null) {
        return observationPromiseRef.current;
      }
      const work = (async (): Promise<TourObservationResult | null> => {
      const expected = tourRef.current;
      const definition = activeDefinition();
      if (expected === null || definition === null) {
        return null;
      }
      const currentStep = definition.steps.find(
        (candidate) => candidate.id === expected.stepId,
      );
      if (currentStep === undefined) {
        return null;
      }
      const epoch = epochGuard.current();
      const current = () =>
        epochGuard.current() === epoch &&
        isSameActiveStep(expected) &&
        (input?.isCurrent === undefined || input.isCurrent());
      const observedAt = new Date().toISOString();
      const progressFacts = [
        ...new Set(
          definition.steps.flatMap((step) => requiredFactsForStep(step)),
        ),
      ];
      const loaded = await loadTourSnapshot({
        step: currentStep,
        state: expected,
        reader: createTourReader(),
        now: observedAt,
        consecutiveFailures: failuresRef.current,
        progressFacts,
        ...(input?.signal === undefined ? {} : { signal: input.signal }),
      });
      if (!current()) {
        return null;
      }
      if (loaded.sandboxChanged) {
        clearTourState(getSessionStorage());
        clearActiveTour();
        epochGuard.advance();
        return null;
      }
      const trustedSandbox =
        !loaded.snapshot.failedFacts.includes('sandbox') &&
        loaded.snapshot.sandboxId === expected.sandboxId;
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
        definition.binding.kind === 'launch' &&
        cycleBindings.caseId === null &&
        snapshotWithFailures.catalog !== null
      ) {
        const captured = captureLaunchBinding({
          tour: definition,
          catalog: snapshotWithFailures.catalog,
          sandboxId: expected.sandboxId,
          current: cycleBindings,
        });
        if (captured.kind === 'bound') {
          cycleBindings = captured.bindings;
        }
      }
      if (
        definition.binding.kind === 'customer_case' &&
        cycleBindings.caseId === null &&
        customerCandidateRef.current !== null
      ) {
        const candidate = customerCandidateRef.current;
        const captured = await captureCustomerCandidate({
          tour: definition,
          sandboxId: expected.sandboxId,
          caseId: candidate.caseId,
          customerTemplateId: candidate.customerTemplateId,
          current: cycleBindings,
          reader: customerReader(),
        });
        if (!current()) {
          return null;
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
        cycleBindings === expected.bindings
          ? expected
          : { ...expected, bindings: cycleBindings };
      const roles = sessionRef.current?.account.roles ?? [];
      const nextEvaluation = evaluateStep(
        currentStep,
        snapshotWithFailures,
        stateForCycle,
        roles,
        observedAt,
      );
      evaluationStepRef.current = expected.stepId;
      setEvaluation(nextEvaluation);
      setResumeSuggestion(
        findResumeSuggestion({
          tour: definition,
          snapshot: snapshotWithFailures,
          state: stateForCycle,
          roles,
          now: observedAt,
        }),
      );
      if (cycleBindings !== expected.bindings) {
        const next = { ...expected, bindings: cycleBindings };
        tourRef.current = next;
        setTour(next);
        const storage = getSessionStorage();
        if (storage !== null) {
          writeTourState(storage, next);
        }
      }
      if (loaded.loginRequired) {
        setLoginRequired(true);
      }
      return {
        state: stateForCycle,
        definition,
        evaluation: nextEvaluation,
        snapshot: snapshotWithFailures,
        previousBindings: expected.bindings,
        trustedSandbox,
        loginRequired: loaded.loginRequired,
      };
      })();
      observationPromiseRef.current = work;
      try {
        return await work;
      } finally {
        if (observationPromiseRef.current === work) {
          observationPromiseRef.current = null;
        }
      }
    },
    [
      activeDefinition,
      clearActiveTour,
      customerReader,
      epochGuard,
      isSameActiveStep,
    ],
  );

  /**
   * Navigation never trusts stored ids. One fresh observation must verify the
   * sandbox and current revision; a failed or stale read keeps the user on the
   * current screen and lets the dock explain the state.
   */
  const refreshBeforeNavigation = useCallback(async () => {
    if (sessionRef.current?.sandbox == null) {
      return null;
    }
    // A user navigation may share an observation that a poll cycle started.
    // Do not let the cycle's visibility abort cancel that explicit action.
    navigationObservationCountRef.current += 1;
    let observed: TourObservationResult | null;
    try {
      observed = await runObservation();
    } finally {
      navigationObservationCountRef.current -= 1;
    }
    if (
      observed === null ||
      !observed.trustedSandbox ||
      observed.loginRequired ||
      !isSameActiveStep(observed.state)
    ) {
      return null;
    }
    return observed;
  }, [isSameActiveStep, runObservation]);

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
      epochGuard.advance();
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
    [adoptDefinitions, definitions, epochGuard, navigateTo, persistTour, targetPath],
  );

  const resume = useCallback(() => {
    setPostLoginResume(false);
    void (async () => {
      if (tourRef.current !== null) {
        const verified = await refreshBeforeNavigation();
        if (verified !== null) {
          const latest = tourRef.current;
          if (latest !== null && isSameTour(verified.state, latest)) {
            navigateTo(targetPath(latest, verified.definition));
          }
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
    })();
  }, [
    definitions,
    isSameTour,
    navigateTo,
    refreshBeforeNavigation,
    restored,
    targetPath,
  ]);

  const restart = useCallback(async () => {
    setPostLoginResume(false);
    const current = tourRef.current;
    const definition = activeDefinition();
    if (current === null || definition === null) {
      return;
    }
    const epoch = epochGuard.current();
    const generation = generationRef.current;
    const reader = createTourReader();
    const catalogResult = await reader.readCatalog();
    if (
      epochGuard.current() !== epoch ||
      generationRef.current !== generation
    ) {
      return;
    }
    const latest = tourRef.current;
    if (
      latest === null ||
      latest.tourId !== current.tourId ||
      latest.sandboxId !== current.sandboxId ||
      latest.startedAt !== current.startedAt
    ) {
      return;
    }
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
  }, [
    activeDefinition,
    epochGuard,
    navigateTo,
    persistTour,
    targetPath,
  ]);

  const exit = useCallback(() => {
    setPostLoginResume(false);
    setLoginRequired(false);
    pendingLoginResumeRef.current = false;
    epochGuard.advance();
    clearTourState(getSessionStorage());
    restoredRef.current = null;
    setRestored(null);
    clearActiveTour();
  }, [clearActiveTour, epochGuard]);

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
      void (async () => {
        const verified = await refreshBeforeNavigation();
        if (verified === null) {
          return;
        }
        const latest = tourRef.current;
        if (latest === null || !isSameTour(verified.state, latest)) {
          return;
        }
        const next = visitStep(latest, verified.definition, stepId);
        if (next === null) {
          return;
        }
        persistTour(next);
        navigateTo(targetPath(next, verified.definition));
      })();
    },
    [
      isSameTour,
      navigateTo,
      persistTour,
      refreshBeforeNavigation,
      targetPath,
    ],
  );

  const move = useCallback(
    (direction: -1 | 1) => {
      setPostLoginResume(false);
      void (async () => {
        const verified = await refreshBeforeNavigation();
        if (verified === null) {
          return;
        }
        const definition = verified.definition;
        const latest = tourRef.current;
        if (latest === null || !isSameTour(verified.state, latest)) {
          return;
        }
        const current = latest;
        const index = definition.steps.findIndex(
          (step) => step.id === current.stepId,
        );
        if (index < 0) {
          return;
        }
        let base = current;
        const step = definition.steps[index];
        if (
          direction === 1 &&
          step !== undefined &&
          step.completion.kind === 'manual' &&
          evaluationStepRef.current === current.stepId &&
          verified.evaluation.state === 'ready'
        ) {
          base = completeManualStep(base, definition, step.id);
        }
        const snapshotForApplicability =
          verified.snapshot ??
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
      })();
    },
    [
      isSameTour,
      navigateTo,
      persistTour,
      refreshBeforeNavigation,
      targetPath,
    ],
  );

  const back = useCallback(() => move(-1), [move]);
  const next = useCallback(() => move(1), [move]);

  const showTarget = useCallback(() => {
    setPostLoginResume(false);
    void (async () => {
      const verified = await refreshBeforeNavigation();
      if (verified === null) {
        return;
      }
      const latest = tourRef.current;
      if (latest === null || !isSameTour(verified.state, latest)) {
        return;
      }
      navigateTo(targetPath(latest, verified.definition));
    })();
  }, [
    isSameTour,
    navigateTo,
    refreshBeforeNavigation,
    targetPath,
  ]);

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

  const persistBindingResult = useCallback(
    (
      result: Extract<CustomerCaseBindingResult, { kind: 'bound' }>,
      expected: DemoTourState,
    ): boolean => {
      const current = tourRef.current;
      if (
        current === null ||
        current.tourId !== expected.tourId ||
        current.sandboxId !== expected.sandboxId ||
        current.startedAt !== expected.startedAt ||
        current.bindings.caseId !== expected.bindings.caseId ||
        current.bindings.runId !== expected.bindings.runId
      ) {
        return false;
      }
      const next = { ...current, bindings: result.bindings };
      persistTour(next);
      customerCandidateRef.current = null;
      setBindingNotice(null);
      return true;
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
      const epoch = epochGuard.current();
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
      if (epochGuard.current() !== epoch) {
        return null;
      }
      if (result.kind === 'bound') {
        if (!persistBindingResult(result, current)) {
          return null;
        }
        pollerRef.current?.retry();
      } else {
        const latest = tourRef.current;
        if (
          latest === null ||
          latest.tourId !== current.tourId ||
          latest.sandboxId !== current.sandboxId ||
          latest.startedAt !== current.startedAt
        ) {
          return null;
        }
        setBindingNotice(result.reason);
      }
      return result;
    },
    [
      activeDefinition,
      customerReader,
      epochGuard,
      persistBindingResult,
    ],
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
    setObservationStatus({ slow: false, timedOut: false });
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
    const epoch = epochGuard.current();
    let disposed = false;
    failuresRef.current = 0;
    const observationStep = definitions
      .find((candidate) => candidate.id === activeTourId)
      ?.steps.find((candidate) => candidate.id === activeStepId);
    const waitHint = observationStep?.waitHint;
    const poller = createTourPoller({
      intervalMs: 4000,
      ...(waitHint === undefined
        ? {}
        : {
            slowAfterMs: waitHint.slowAfterSeconds * 1000,
            maxWaitMs: waitHint.maxWaitSeconds * 1000,
          }),
      isVisible: () => document.visibilityState !== 'hidden',
      isCurrent: () => !disposed && epochGuard.current() === epoch,
      shouldAbortCycle: () => navigationObservationCountRef.current === 0,
      onStats: (stats) => {
        if (disposed) {
          return;
        }
        setObservationStatus((current) =>
          current.slow === stats.slow && current.timedOut === stats.timedOut
            ? current
            : { slow: stats.slow, timedOut: stats.timedOut },
        );
      },
      runCycle: async (signal) => {
        const observed = await runObservation({
          signal,
          isCurrent: () => !disposed && !signal.aborted,
        });
        if (disposed || signal.aborted || epochGuard.current() !== epoch) {
          return { ok: true };
        }
        if (observed === null) {
          return { ok: true };
        }
        const currentStep = observed.definition.steps.find(
          (candidate) => candidate.id === observed.state.stepId,
        );
        if (currentStep === undefined) {
          return { ok: true };
        }
        if (
          observed.previousBindings.runId !== observed.state.bindings.runId ||
          observed.previousBindings.actionRevisionId !==
            observed.state.bindings.actionRevisionId
        ) {
          failuresRef.current = 0;
          poller.retry();
        }
        const interval = pollingIntervalForEvaluation(
          currentStep,
          observed.evaluation,
        );
        if (interval === null) {
          poller.stop();
        } else {
          poller.updateInterval(interval);
        }
        if (observed.loginRequired) {
          return { ok: false, loginRequired: true };
        }
        const requiredFacts = requiredFactsForStep(currentStep);
        const caseIsPrimary = observed.state.bindings.caseId !== null;
        if (
          observed.snapshot.failedStatuses.some(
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
        return { ok: observed.snapshot.failedFacts.length === 0 };
      },
    });
    pollerRef.current = poller;
    poller.start();
    const refreshOnReturn = (): void => {
      if (document.visibilityState === 'hidden') {
        return;
      }
      // A completed or manual step has no periodic timer, but a returning tab
      // still gets one immediate validation instead of waiting for navigation.
      if (poller.isRunning()) {
        poller.visibilityChanged();
      } else {
        poller.refreshOnce();
      }
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        poller.visibilityChanged();
        return;
      }
      refreshOnReturn();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', refreshOnReturn);
    return () => {
      disposed = true;
      poller.stop();
      if (pollerRef.current === poller) {
        pollerRef.current = null;
      }
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', refreshOnReturn);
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
    runObservation,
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
      observationStatus,
      targetSelection,
      highlightRequest,
      requestHighlight,
      acknowledgeHighlight,
      registerSession,
      registerScreen,
      reportScreenView,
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
      observationStatus,
      targetSelection,
      highlightRequest,
      requestHighlight,
      acknowledgeHighlight,
      registerSession,
      registerScreen,
      reportScreenView,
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
