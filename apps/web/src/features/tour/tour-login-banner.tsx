'use client';

import { useTourProvider } from './tour-provider';

/**
 * Storage-only login continuity banner. It reads the already validated tour
 * definitions from the root provider and the bounded id-only stored record;
 * it performs no request and never names an account for a dynamic
 * missing-roles step whose private role facts were invalidated.
 */
export function TourLoginBanner() {
  const { tour, restored, definitions } = useTourProvider();
  const state = tour ?? restored;
  if (state === null) {
    return null;
  }
  const definition =
    definitions?.find((candidate) => candidate.id === state.tourId) ?? null;
  const step =
    definition?.steps.find((candidate) => candidate.id === state.stepId) ?? null;
  // The generic fallback applies when the definition cache is unavailable and
  // for a dynamic missing-roles step whose private role facts were invalidated
  // at logout. Neither case may name an account; the nominal requiredRole of a
  // dynamic step is not the currently missing role.
  let account: { readonly username: string } | null = null;
  if (definition !== null && step !== null && step.approvalRoleSource === undefined) {
    account =
      definition.accounts.find((candidate) => candidate.role === step.requiredRole) ?? null;
  }

  return (
    <section
      aria-label="Demo tour progress"
      className="nexus-login__tour"
      data-testid="tour-login-banner"
    >
      <p className="nexus-eyebrow">Demo tour</p>
      <p data-testid="tour-login-message">Demo tour in progress — sign in to continue</p>
      <p className="nexus-hint" data-testid="tour-login-ids">
        {state.tourId} / {state.stepId}
      </p>
      {account !== null ? (
        <p className="nexus-hint" data-testid="tour-login-account">
          Sign in as {account.username} ({step?.requiredRole}) to continue at the same step.
        </p>
      ) : null}
    </section>
  );
}
