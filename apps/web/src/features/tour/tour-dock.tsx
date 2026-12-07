'use client';

import { useEffect, useMemo, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { CustomerTemplateIdSchema } from '@nexus/contracts';
import type { DemoTour, DemoTourStep } from '@nexus/contracts';
import { StatusBadge } from '@nexus/ui';
import { SignOutButton } from '../../../app/sign-out-button';
import { useTourHighlight } from './tour-anchors';
import { useTourProvider } from './tour-provider';
import {
  emptyTourSnapshot,
  completionHolds,
  evaluateApplicability,
  type TourStepState,
} from './tour-conditions';
import { resolveTourTarget, type TourTargetBinding } from './tour-targets';

const STATE_LABEL: Record<TourStepState, string> = {
  prerequisite_missing: 'Prerequisite missing',
  role_mismatch: 'Role needed',
  waiting_system: 'Waiting for the system',
  ready: 'Ready',
  done: 'Done',
  different_outcome: 'Different outcome',
  status_unavailable: 'Status unavailable',
};

const STATE_TONE: Record<
  TourStepState,
  'success' | 'review' | 'danger' | 'neutral' | 'info'
> = {
  prerequisite_missing: 'review',
  role_mismatch: 'review',
  waiting_system: 'info',
  ready: 'info',
  done: 'success',
  different_outcome: 'review',
  status_unavailable: 'neutral',
};

function bindingFor(tour: DemoTour, bindings: TourTargetBinding): TourTargetBinding {
  return {
    ...bindings,
    customerTemplateIds:
      tour.binding.kind === 'customer_case'
        ? tour.binding.customerTemplateIds
        : [],
  };
}

function pathsMatch(
  targetPath: string,
  pathname: string,
  searchParams: URLSearchParams,
  actual: { readonly tab: string | null; readonly proposalId: string | null },
): boolean {
  const hashIndex = targetPath.indexOf('#');
  const withoutHash = hashIndex >= 0 ? targetPath.slice(0, hashIndex) : targetPath;
  const questionIndex = withoutHash.indexOf('?');
  const targetPathname =
    questionIndex >= 0 ? withoutHash.slice(0, questionIndex) : withoutHash;
  if (targetPathname !== pathname) {
    return false;
  }
  const targetParams = new URLSearchParams(
    questionIndex >= 0 ? withoutHash.slice(questionIndex + 1) : '',
  );
  const targetTab = targetParams.get('tab');
  if (targetTab !== null && targetTab !== (actual.tab ?? searchParams.get('tab'))) {
    return false;
  }
  const targetProposal = targetParams.get('proposal');
  if (
    targetProposal !== null &&
    targetProposal !== (actual.proposalId ?? searchParams.get('proposal'))
  ) {
    return false;
  }
  if (
    (targetParams.get('customerTemplate') ?? null) !==
    (searchParams.get('customerTemplate') ?? null)
  ) {
    return false;
  }
  return true;
}

function stepIndex(tour: DemoTour, stepId: string): number {
  return tour.steps.findIndex((candidate) => candidate.id === stepId);
}

export function TourPlayerHost() {
  const provider = useTourProvider();
  const {
    tour,
    restored,
    definitions,
    snapshot,
    evaluation,
    resumeSuggestion,
    goToStep,
    back,
    next,
    finish,
    exit,
    restart,
    showTarget,
    setCollapsed,
    retryStatus,
    registerScreen,
    storageAvailable,
    bindingNotice,
    captureCustomerNavigation,
    postLoginResume,
    continueAfterLogin,
    loginRequired,
    beginAccountSwitch,
    endAccountSwitch,
    assistantOpen,
    session,
    activeScreen,
    bootstrapNotice,
    observationStatus,
    highlightRequest,
    requestHighlight,
    acknowledgeHighlight,
    retryBootstrap,
  } = provider;
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get('tab');
  const proposalParam = searchParams.get('proposal');
  const customerTemplateValues = searchParams.getAll('customerTemplate');
  const customerTemplateParam =
    customerTemplateValues.length === 1 ? customerTemplateValues[0] : null;
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const lastStepRef = useRef<string | null>(null);

  const definition = useMemo(() => {
    if (tour === null) {
      return null;
    }
    return definitions?.find((candidate) => candidate.id === tour.tourId) ?? null;
  }, [definitions, tour]);

  useEffect(() => {
    if (tour === null || definition === null) {
      return;
    }
    return registerScreen({
      screen: pathname,
      key: tabParam ?? proposalParam,
    });
  }, [definition, pathname, registerScreen, tabParam, proposalParam, tour]);

  const customerAwaitsBinding =
    tour !== null &&
    definition !== null &&
    tour.stage === 'playing' &&
    definition.binding.kind === 'customer_case' &&
    tour.bindings.caseId === null;
  useEffect(() => {
    if (!customerAwaitsBinding || customerTemplateParam === null || pathname === null) {
      return;
    }
    const match =
      /^\/cases\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
        pathname,
      );
    if (match === null) {
      return;
    }
    const caseId = match[1];
    if (caseId === undefined) {
      return;
    }
    const template = CustomerTemplateIdSchema.safeParse(customerTemplateParam);
    if (!template.success) {
      return;
    }
    captureCustomerNavigation(caseId, template.data);
  }, [
    captureCustomerNavigation,
    customerAwaitsBinding,
    customerTemplateParam,
    pathname,
  ]);

  useEffect(() => {
    if (tour === null) {
      return;
    }
    if (lastStepRef.current !== null && lastStepRef.current !== tour.stepId) {
      headingRef.current?.focus();
    }
    lastStepRef.current = tour.stepId;
  }, [tour]);

  const currentIndex =
    tour === null || definition === null ? -1 : stepIndex(definition, tour.stepId);
  const currentStep: DemoTourStep | undefined =
    definition === null || currentIndex < 0 ? undefined : definition.steps[currentIndex];
  const binding =
    tour === null || definition === null
      ? null
      : bindingFor(definition, {
          caseId: tour.bindings.caseId,
          documentId: tour.bindings.documentId,
          proposalId: tour.bindings.proposalId,
          customerTemplateId: tour.bindings.customerTemplateId,
        });
  const target =
    currentStep === undefined || binding === null
      ? null
      : resolveTourTarget(currentStep, binding);
  const actualTab = activeScreen?.tab ?? null;
  const actualProposal = activeScreen?.proposalId ?? null;
  const onTarget =
    target === null || target.kind === 'unavailable'
      ? true
      : pathsMatch(target.path, pathname, searchParams, {
          tab: actualTab,
          proposalId: actualProposal,
        });
  const { status: highlightStatus, show: showHighlight } = useTourHighlight({
    anchorId:
      target !== null && target.kind === 'available' ? target.anchorId : null,
    anchorKey:
      target !== null && target.kind === 'available' ? target.anchorKey : null,
    scopeKey: `${tour?.stepId ?? ''}:${pathname}`,
  });
  const previousStepIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (highlightRequest === null) {
      return;
    }
    if (highlightRequest.stepId !== tour?.stepId) {
      acknowledgeHighlight();
      return;
    }
    if (highlightStatus === 'found' || highlightStatus === 'missing') {
      acknowledgeHighlight();
      return;
    }
    if (onTarget && highlightStatus === 'idle') {
      showHighlight();
    }
  }, [
    acknowledgeHighlight,
    highlightRequest,
    highlightStatus,
    onTarget,
    showHighlight,
    tour?.stepId,
  ]);

  useEffect(() => {
    const stepId = tour?.stepId ?? null;
    const previous = previousStepIdRef.current;
    previousStepIdRef.current = stepId;
    if (
      previous !== null &&
      stepId !== null &&
      previous !== stepId &&
      window.matchMedia('(max-width: 480px)').matches
    ) {
      setCollapsed(true);
    }
  }, [tour?.stepId, setCollapsed]);

  useEffect(() => {
    if (assistantOpen && window.matchMedia('(max-width: 768px)').matches) {
      setCollapsed(true);
    }
  }, [assistantOpen, setCollapsed]);

  useEffect(() => {
    const element = document.getElementById('demo-tour-dock');
    if (element === null) {
      return;
    }
    const writeHeight = (): void => {
      const height = Math.ceil(element.getBoundingClientRect().height);
      document.documentElement.style.setProperty(
        '--nexus-tour-dock-height',
        `${height}px`,
      );
    };
    writeHeight();
    if (typeof ResizeObserver !== 'function') {
      return () => {
        document.documentElement.style.removeProperty('--nexus-tour-dock-height');
      };
    }
    const observer = new ResizeObserver(writeHeight);
    observer.observe(element);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty('--nexus-tour-dock-height');
    };
  }, [
    assistantOpen,
    bootstrapNotice,
    restored,
    tour?.collapsed,
    tour?.stage,
    tour?.stepId,
  ]);

  const showMe = (): void => {
    if (onTarget) {
      showHighlight();
      return;
    }
    requestHighlight();
    showTarget();
  };

  const onDockKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape' && tour !== null && !tour.collapsed) {
      event.stopPropagation();
      setCollapsed(true);
    }
  };

  const dockModifier = assistantOpen ? ' nexus-tour-dock--assistant' : '';

  if (tour === null) {
    if (restored === null) {
      return null;
    }
    return (
      <aside
        className={`nexus-tour-dock${dockModifier}`}
        aria-label="Demo tour"
        id="demo-tour-dock"
        data-testid="demo-tour-dock"
        onKeyDown={onDockKeyDown}
      >
        <p className="nexus-eyebrow">Demo tour</p>
        <h2 className="nexus-tour-dock__heading" tabIndex={-1} ref={headingRef}>
          Restoring your tour
        </h2>
        {bootstrapNotice === null ? (
          <p className="nexus-hint" data-testid="tour-restore-pending">
            Your saved tour progress is being checked against the catalog.
          </p>
        ) : (
          <p className="nexus-hint" data-testid="tour-bootstrap-notice" role="alert">
            {bootstrapNotice}
          </p>
        )}
        <div className="nexus-tour-dock__actions">
          <button
            className="nexus-button nexus-button--primary"
            data-testid="tour-bootstrap-retry"
            disabled={bootstrapNotice === null}
            onClick={retryBootstrap}
            type="button"
          >
            Retry
          </button>
          <button
            className="nexus-button nexus-button--quiet"
            data-testid="tour-bootstrap-exit"
            onClick={exit}
            type="button"
          >
            Exit tour
          </button>
        </div>
      </aside>
    );
  }
  if (definition === null) {
    return null;
  }
  const applicabilitySnapshot =
    snapshot ??
    emptyTourSnapshot({
      sandboxId: tour.sandboxId,
      observedAt: new Date().toISOString(),
    });
  const sessionRoles = session?.account.roles ?? [];
  const doneStepIds = new Set(
    definition.steps
      .filter(
        (step) =>
          completionHolds({
            step,
            snapshot: applicabilitySnapshot,
            state: tour,
            bindings: tour.bindings,
          }).holds,
      )
      .map((step) => step.id),
  );
  const skippedStepIds = new Set(
    definition.steps
      .filter(
        (step) =>
          evaluateApplicability({
            step,
            snapshot: applicabilitySnapshot,
            bindings: tour.bindings,
            state: tour,
          }) === 'false',
      )
      .map((step) => step.id),
  );
  const doneCount = doneStepIds.size;
  const skippedCount = skippedStepIds.size;
  const suggestedStep =
    resumeSuggestion?.stepId === null || resumeSuggestion?.stepId === undefined
      ? null
      : (definition.steps.find(
          (step) => step.id === resumeSuggestion.stepId,
        ) ?? null);
  const progressText =
    currentIndex < 0
      ? 'Step unavailable'
      : `Step ${currentIndex + 1} of ${definition.steps.length}, ${doneCount} done, ${skippedCount} skipped`;
  const liveMessage =
    evaluation === null
      ? `Tour ${definition.title}. ${progressText}.`
      : `Tour ${definition.title}. ${progressText}. ${STATE_LABEL[evaluation.state]}.${
          evaluation.effectiveRequiredRole === null
            ? ''
            : ` Required role ${evaluation.effectiveRequiredRole}.`
        }`;
  const storageNote = storageAvailable ? null : (
    <p className="nexus-hint" data-testid="tour-storage-unavailable" role="status">
      Browser storage is unavailable. This tour continues in memory; progress will not survive a
      reload.
    </p>
  );
  const captureNote =
    bindingNotice === null ? null : (
      <p className="nexus-hint" data-testid="tour-binding-notice">
        {bindingNotice}
      </p>
    );

  if (tour.stage === 'finished') {
    return (
      <aside
        className={`nexus-tour-dock nexus-tour-dock--end${dockModifier}`}
        aria-label="Demo tour"
        id="demo-tour-dock"
        data-testid="demo-tour-dock"
        onKeyDown={onDockKeyDown}
      >
        <p
          className="nexus-sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="tour-live-region"
        >
          {liveMessage}
        </p>
        <h2 className="nexus-tour-dock__heading" tabIndex={-1} ref={headingRef}>
          Demo tour complete
        </h2>
        {storageNote}
        <p data-testid="tour-end-card">
          {definition.title} is finished. You can inspect the current record, restart the walk or
          exit; no business action runs automatically.
        </p>
        <div className="nexus-tour-dock__actions">
          <button
            className="nexus-button nexus-button--primary"
            data-testid="tour-open-target"
            onClick={showTarget}
            type="button"
          >
            Open current record
          </button>
          <button
            className="nexus-button"
            data-testid="tour-restart"
            onClick={() => void restart()}
            type="button"
          >
            Restart
          </button>
          <button
            className="nexus-button nexus-button--quiet"
            data-testid="tour-exit"
            onClick={exit}
            type="button"
          >
            Exit tour
          </button>
        </div>
      </aside>
    );
  }

  if (tour.collapsed) {
    return (
      <aside
        className={`nexus-tour-dock nexus-tour-dock--collapsed${dockModifier}`}
        aria-label="Demo tour"
        id="demo-tour-dock"
        data-testid="demo-tour-dock"
        onKeyDown={onDockKeyDown}
      >
        <p
          className="nexus-sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="tour-live-region"
        >
          {liveMessage}
        </p>
        <p className="nexus-eyebrow">Demo tour</p>
        <p className="nexus-tour-dock__collapsed-title">{definition.title}</p>
        <p className="nexus-hint" data-testid="tour-collapsed-summary">
          {progressText}
          {evaluation ? ` · ${STATE_LABEL[evaluation.state]}` : ''}
        </p>
        {storageNote}
        {captureNote}
        <button
          className="nexus-button nexus-button--primary"
          data-testid="tour-expand"
          onClick={() => setCollapsed(false)}
          type="button"
        >
          Expand tour
        </button>
      </aside>
    );
  }

  const waiting = evaluation?.state === 'waiting_system';
  const paused =
    observationStatus.timedOut &&
    evaluation !== null &&
    evaluation.state !== 'done' &&
    evaluation.state !== 'different_outcome';
  const slow =
    observationStatus.slow &&
    !paused &&
    evaluation !== null &&
    evaluation.state !== 'done' &&
    evaluation.state !== 'different_outcome';
  const canRetry =
    evaluation?.state === 'status_unavailable' ||
    evaluation?.state === 'prerequisite_missing' ||
    paused;
  const effectiveRole = evaluation?.effectiveRequiredRole ?? null;
  // Offer a switch only when the role is the actual blocker. A missing or
  // deleted record (prerequisite_missing) cannot be fixed by changing
  // accounts, and terminal states already hide the offer.
  const needsSwitch =
    effectiveRole !== null &&
    evaluation !== null &&
    evaluation.applicability !== 'false' &&
    !sessionRoles.includes(effectiveRole) &&
    (evaluation.state === 'role_mismatch' ||
      (evaluation.state === 'ready' && evaluation.missingRoles.length > 0));

  return (
    <aside
      className={`nexus-tour-dock${dockModifier}`}
      aria-label="Demo tour"
      id="demo-tour-dock"
      data-testid="demo-tour-dock"
      onKeyDown={onDockKeyDown}
    >
      <p
        className="nexus-sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="tour-live-region"
      >
        {liveMessage}
      </p>
      <div className="nexus-tour-dock__header">
        <div>
          <p className="nexus-eyebrow">Demo tour · {definition.durationLabel}</p>
          <h2 className="nexus-tour-dock__heading" tabIndex={-1} ref={headingRef}>
            {definition.title}
          </h2>
          <p className="nexus-hint" data-testid="tour-progress-text">
            {progressText}
          </p>
        </div>
        <div className="nexus-tour-dock__badges">
          {evaluation ? (
            <StatusBadge tone={STATE_TONE[evaluation.state]}>
              {STATE_LABEL[evaluation.state]}
            </StatusBadge>
          ) : (
            <StatusBadge tone="info">Observing</StatusBadge>
          )}
          <button
            className="nexus-button nexus-button--quiet"
            data-testid="tour-collapse"
            onClick={() => setCollapsed(true)}
            type="button"
          >
            Collapse
          </button>
        </div>
      </div>

      {postLoginResume ? (
        <div className="nexus-tour-dock__notice" data-testid="tour-post-login">
          <p className="nexus-hint">
            You are signed in. Continue the tour at its exact step screen; nothing navigates
            automatically.
          </p>
          <button
            className="nexus-button nexus-button--primary"
            data-testid="tour-post-login-continue"
            onClick={continueAfterLogin}
            type="button"
          >
            Continue tour
          </button>
        </div>
      ) : null}

      {loginRequired ? (
        <div className="nexus-tour-dock__notice" data-testid="tour-login-required">
          <p className="nexus-hint">
            Your session expired. Sign in again to continue this tour; its id-only progress is
            kept.
          </p>
          <SignOutButton
            label="Sign in again"
            onSettled={endAccountSwitch}
            onStart={beginAccountSwitch}
            testId="tour-sign-in-again"
          />
        </div>
      ) : null}

      {currentStep !== undefined ? (
        <>
          <p className="nexus-tour-dock__step-title" data-testid="tour-title">
            {currentIndex + 1}. {currentStep.title}
          </p>
          <p className="nexus-tour-dock__status" data-testid="tour-status">
            {evaluation?.status ?? 'Reading the current checkpoint…'}
          </p>
          {paused ? (
            <p className="nexus-hint" data-testid="tour-polling-paused">
              {waiting
                ? 'Status updates paused after the wait window — the worker may still be running. Retry status when ready.'
                : 'Status updates paused — Retry status when ready.'}
            </p>
          ) : slow ? (
            <p className="nexus-hint" data-testid="tour-polling-slow">
              This is taking longer than usual; status is still being checked.
            </p>
          ) : null}
          {storageNote}
          {captureNote}

          {needsSwitch && effectiveRole !== null ? (
            <div className="nexus-tour-dock__notice" data-testid="tour-switch-account">
              <p className="nexus-hint">
                Signed in as {session?.account.username ?? 'an account without this role'}. The
                server requires {effectiveRole} to complete this step.
              </p>
              <SignOutButton
                label="Switch account"
                onSettled={endAccountSwitch}
                onStart={beginAccountSwitch}
                testId="tour-switch-account-button"
              />
            </div>
          ) : null}
          <p className="nexus-tour-dock__action" data-testid="tour-action">
            {evaluation?.action ?? 'No action is required yet.'}
          </p>
          <div className="nexus-tour-dock__context">
            <p>{currentStep.context}</p>
            <p>{currentStep.purpose}</p>
            <p>
              <strong>Demonstrates:</strong> {currentStep.demonstrates.text}
            </p>
          </div>
          <ul className="nexus-tour-dock__look-for">
            {currentStep.lookFor.map((entry) => (
              <li key={entry}>{entry}</li>
            ))}
          </ul>

          {!onTarget ? (
            <p className="nexus-tour-dock__off-target" data-testid="tour-off-target">
              This is not the step screen.{' '}
              <button
                className="nexus-button nexus-button--quiet"
                data-testid="tour-off-target-open"
                onClick={showMe}
                type="button"
              >
                Go to step screen
              </button>
            </p>
          ) : null}

          {highlightStatus === 'missing' ? (
            <p className="nexus-tour-dock__notice" data-testid="tour-highlight-missing">
              The control for this step is not on this screen yet.{' '}
              <button
                className="nexus-button nexus-button--quiet"
                data-testid="tour-highlight-retry"
                onClick={showHighlight}
                type="button"
              >
                Retry highlight
              </button>
            </p>
          ) : null}

          {waiting && currentStep.waitHint !== undefined ? (
            <details className="nexus-tour-dock__details">
              <summary>If this step stays here</summary>
              <ul>
                {currentStep.waitHint.ifStuck.map((hint) => (
                  <li key={hint}>{hint}</li>
                ))}
              </ul>
            </details>
          ) : null}

          {resumeSuggestion !== null && resumeSuggestion.reason !== '' ? (
            <div className="nexus-tour-dock__notice" data-testid="tour-resume-hint">
              <p className="nexus-hint">{resumeSuggestion.reason}</p>
              {suggestedStep !== null && suggestedStep.id !== currentStep.id ? (
                <button
                  className="nexus-button"
                  data-testid="tour-resume-accept"
                  onClick={() => goToStep(suggestedStep.id)}
                  type="button"
                >
                  Go to “{suggestedStep.title}”
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="nexus-tour-dock__jump">
            <label className="nexus-field" htmlFor="tour-jump-select">
              <span className="nexus-field__label">Jump to step</span>
              <select
                className="nexus-field__input"
                data-testid="tour-jump"
                id="tour-jump-select"
                value={tour.stepId}
                onChange={(event) => goToStep(event.target.value)}
              >
                {definition.steps.map((step, index) => (
                  <option key={step.id} value={step.id}>
                    {index + 1}. {step.title}
                    {doneStepIds.has(step.id)
                      ? ' — done'
                      : skippedStepIds.has(step.id)
                        ? ' — skipped'
                        : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="nexus-tour-dock__actions">
            <button
              className="nexus-button"
              data-testid="tour-back"
              onClick={back}
              type="button"
            >
              Back
            </button>
            <button
              className="nexus-button nexus-button--quiet"
              data-testid="tour-show-target"
              onClick={showMe}
              type="button"
            >
              Show me
            </button>
            {canRetry ? (
              <button
                className="nexus-button"
                data-testid="tour-retry-status"
                onClick={retryStatus}
                type="button"
              >
                Retry status
              </button>
            ) : null}
            <button
              className="nexus-button nexus-button--primary"
              data-testid="tour-next"
              onClick={next}
              type="button"
            >
              Next
            </button>
            <button
              className="nexus-button"
              data-testid="tour-finish"
              onClick={finish}
              type="button"
            >
              Finish
            </button>
            <button
              className="nexus-button nexus-button--quiet"
              data-testid="tour-exit"
              onClick={exit}
              type="button"
            >
              Exit tour
            </button>
          </div>
        </>
      ) : (
        <p role="alert">The current tour step is not part of the catalog. Exit or restart.</p>
      )}
    </aside>
  );
}
