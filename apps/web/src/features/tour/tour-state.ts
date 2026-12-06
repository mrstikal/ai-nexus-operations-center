import type { DemoTour, DemoTourStep } from '@nexus/contracts';
import {
  emptyTourBindings,
  type DemoTourBindings,
  type DemoTourState,
} from '@tour/tour-storage';
import { tourBindingsAreCompatible } from '@tour/tour-bindings';

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function findStep(tour: DemoTour, stepId: string): DemoTourStep | null {
  return tour.steps.find((step) => step.id === stepId) ?? null;
}

export function createTourState(input: {
  readonly sandboxId: string;
  readonly tour: DemoTour;
  readonly now: string;
  readonly stepId?: string;
  readonly bindings?: DemoTourBindings;
}): DemoTourState {
  const first = input.tour.steps[0];
  if (first === undefined) {
    throw new Error('A demo tour must contain at least one step');
  }
  const stepId = input.stepId ?? first.id;
  if (findStep(input.tour, stepId) === null) {
    throw new Error('The requested demo tour step does not exist');
  }
  return {
    version: 1,
    sandboxId: input.sandboxId,
    tourId: input.tour.id,
    stepId,
    visitedStepIds: [stepId],
    manualDoneStepIds: [],
    bindings: input.bindings ?? emptyTourBindings(),
    collapsed: false,
    stage: 'playing',
    startedAt: input.now,
  };
}

/** Navigation records a visit; it never establishes completion. */
export function visitStep(
  state: DemoTourState,
  tour: DemoTour,
  stepId: string,
): DemoTourState | null {
  if (findStep(tour, stepId) === null) {
    return null;
  }
  return {
    ...state,
    stepId,
    visitedStepIds: unique([...state.visitedStepIds, stepId]).slice(-12),
  };
}

/**
 * Manual Next/Finish records observation completion only for a step whose
 * authored completion is `manual`. A business checkpoint is never completed
 * by navigation.
 */
export function completeManualStep(
  state: DemoTourState,
  tour: DemoTour,
  stepId: string,
): DemoTourState {
  const step = findStep(tour, stepId);
  if (step === null || step.completion.kind !== 'manual') {
    return state;
  }
  return {
    ...state,
    visitedStepIds: unique([...state.visitedStepIds, stepId]).slice(-12),
    manualDoneStepIds: unique([...state.manualDoneStepIds, stepId]).slice(-12),
  };
}

export function setTourCollapsed(
  state: DemoTourState,
  collapsed: boolean,
): DemoTourState {
  return { ...state, collapsed };
}

export function finishTour(state: DemoTourState): DemoTourState {
  return { ...state, stage: 'finished' };
}

export function restartTour(input: {
  readonly state: DemoTourState;
  readonly tour: DemoTour;
  readonly now: string;
  readonly bindings: DemoTourBindings;
}): DemoTourState {
  const first = input.tour.steps[0];
  if (first === undefined) {
    throw new Error('A demo tour must contain at least one step');
  }
  return {
    ...input.state,
    stepId: first.id,
    visitedStepIds: [first.id],
    manualDoneStepIds: [],
    bindings: input.bindings,
    collapsed: false,
    stage: 'playing',
    startedAt: input.now,
  };
}

export type TourReconcileOutcome =
  | 'ok'
  | 'sandbox-changed'
  | 'unknown-tour'
  | 'unknown-step'
  | 'incompatible-completion'
  | 'incompatible-binding';

export interface TourReconcileResult {
  readonly state: DemoTourState | null;
  readonly outcome: TourReconcileOutcome;
}

/**
 * Reconcile a structurally valid stored record against the authenticated
 * sandbox and the validated catalog. Unknown tours/steps, foreign sandboxes
 * and impossible completions or bindings are discarded rather than repaired
 * by guessing.
 */
export function reconcileStoredTour(input: {
  readonly state: DemoTourState;
  readonly tours: readonly DemoTour[];
  readonly sandboxId: string;
}): TourReconcileResult {
  const { state } = input;
  if (state.sandboxId !== input.sandboxId) {
    return { state: null, outcome: 'sandbox-changed' };
  }
  const tour = input.tours.find((candidate) => candidate.id === state.tourId);
  if (tour === undefined) {
    return { state: null, outcome: 'unknown-tour' };
  }
  const knownSteps = new Set(tour.steps.map((step) => step.id));
  if (
    !knownSteps.has(state.stepId) ||
    state.visitedStepIds.some((stepId) => !knownSteps.has(stepId))
  ) {
    return { state: null, outcome: 'unknown-step' };
  }
  const manualSteps = new Set(
    tour.steps
      .filter((step) => step.completion.kind === 'manual')
      .map((step) => step.id),
  );
  if (state.manualDoneStepIds.some((stepId) => !manualSteps.has(stepId))) {
    return { state: null, outcome: 'incompatible-completion' };
  }
  if (!tourBindingsAreCompatible(tour, state.bindings)) {
    return { state: null, outcome: 'incompatible-binding' };
  }
  return { state, outcome: 'ok' };
}

export interface TourEpochGuard {
  current(): number;
  advance(): number;
  isCurrent(epoch: number): boolean;
}

/** Session/sandbox changes advance the epoch so late reads can be ignored. */
export function createEpochGuard(): TourEpochGuard {
  let epoch = 0;
  return {
    current: () => epoch,
    advance: () => {
      epoch += 1;
      return epoch;
    },
    isCurrent: (value) => value === epoch,
  };
}

/**
 * A restored record may only survive while the confirmed session sandbox
 * matches it. An unknown (null) sandbox cannot prove a change.
 */
export function restoredTourMatchesSandbox(
  state: DemoTourState | null,
  sandboxId: string | null,
): boolean {
  if (state === null || sandboxId === null) {
    return true;
  }
  return state.sandboxId === sandboxId;
}
