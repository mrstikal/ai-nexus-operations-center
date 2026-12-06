'use client';

import type { DemoCatalogResponse, DemoTour } from '@nexus/contracts';
import { StatusBadge } from '@nexus/ui';
import { useTourProvider } from './tour-provider';

function LaunchState({
  tour,
  data,
}: {
  readonly tour: DemoTour;
  readonly data: DemoCatalogResponse;
}) {
  if (tour.binding.kind !== 'launch') {
    return (
      <p className="nexus-hint" data-testid={`tour-launch-${tour.id}`}>
        {tour.binding.kind === 'customer_case'
          ? 'Creates and binds an ordinary customer case; the tour never submits the claim.'
          : 'Observation only; no business record is created by the tour.'}
      </p>
    );
  }
  const scenarioId = tour.binding.scenarioId;
  const scenario = data.scenarios.find(
    (candidate) => candidate.id === scenarioId,
  );
  if (scenario === undefined) {
    return (
      <p className="nexus-hint" data-testid={`tour-launch-${tour.id}`}>
        Scenario {scenarioId} is not in the catalog.
      </p>
    );
  }
  return (
    <p className="nexus-hint" data-testid={`tour-launch-${tour.id}`}>
      {scenario.launchState === 'fixture_conflict'
        ? `Fixture conflict: ${scenario.launchMessage ?? 'the existing launch state conflicts with this fixture.'}`
        : scenario.latestLaunch === null
          ? `Scenario ${scenario.id} is not launched yet. Launch it with the existing controls first.`
          : `Existing launch for case ${scenario.latestLaunch.caseId}. A tour continues it; it never relaunches or resets.`}
    </p>
  );
}

export function DemoTourLibrary({
  data,
  canReset,
}: {
  readonly data: DemoCatalogResponse;
  readonly canReset: boolean;
}) {
  const { tour, definitions, start, resume, restart, exit } = useTourProvider();
  const tours = definitions ?? data.tours;

  return (
    <section
      className="nexus-stack"
      aria-labelledby="demo-tour-library-heading"
      data-testid="demo-tour-library"
    >
      <div className="nexus-panel__header">
        <div>
          <p className="nexus-eyebrow">Demo tours</p>
          <h2 id="demo-tour-library-heading">Guided walks on the real screens</h2>
        </div>
        <StatusBadge tone="info">One browser tab</StatusBadge>
      </div>
      <p className="nexus-hint">
        A tour keeps its own progress in this tab and observes actual workflow state. It never
        launches, resets, approves or submits a business action; every operation stays on its real
        screen control.
      </p>
      {!canReset ? (
        <p className="nexus-hint" data-testid="tour-reset-pointer">
          A used sandbox is reset only by an administrator through the existing reset flow.
        </p>
      ) : null}
      <div className="nexus-card-grid">
        {tours.map((candidate) => {
          const active = tour?.tourId === candidate.id;
          return (
            <article
              className="nexus-card"
              key={candidate.id}
              data-testid={`tour-card-${candidate.id}`}
            >
              <div className="nexus-card__header">
                <h3>{candidate.title}</h3>
                <StatusBadge tone={active ? 'success' : 'neutral'}>
                  {active ? 'Active' : candidate.durationLabel}
                </StatusBadge>
              </div>
              <p>{candidate.summary}</p>
              <dl className="nexus-detail-list">
                <div>
                  <dt>Steps</dt>
                  <dd data-testid={`tour-steps-${candidate.id}`}>
                    {candidate.steps.length}
                  </dd>
                </div>
                <div>
                  <dt>Required accounts</dt>
                  <dd>
                    {candidate.accounts.length === 0
                      ? 'Viewer only'
                      : candidate.accounts
                          .map((account) => `${account.role} (${account.username})`)
                          .join(', ')}
                  </dd>
                </div>
                <div>
                  <dt>Prerequisites</dt>
                  <dd>
                    {candidate.prerequisites.length === 0
                      ? 'None'
                      : candidate.prerequisites.join(' ')}
                  </dd>
                </div>
              </dl>
              <LaunchState tour={candidate} data={data} />
              <div className="nexus-form-actions">
                {active ? (
                  <>
                    <button
                      className="nexus-button nexus-button--primary"
                      data-testid={`tour-continue-${candidate.id}`}
                      onClick={resume}
                      type="button"
                    >
                      Continue tour
                    </button>
                    <button
                      className="nexus-button nexus-button--quiet"
                      data-testid={`tour-library-restart-${candidate.id}`}
                      onClick={() => void restart()}
                      type="button"
                    >
                      Restart
                    </button>
                    <button
                      className="nexus-button nexus-button--quiet"
                      data-testid={`tour-library-exit-${candidate.id}`}
                      onClick={exit}
                      type="button"
                    >
                      Exit
                    </button>
                  </>
                ) : (
                  <button
                    className="nexus-button nexus-button--primary"
                    data-testid={`tour-start-${candidate.id}`}
                    onClick={() => start(candidate.id, data.tours)}
                    type="button"
                  >
                    Start tour
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
