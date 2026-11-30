import type { DashboardSnapshot } from '@nexus/contracts';
import { StatusBadge } from '@nexus/ui';

export interface DashboardActivityProps {
  readonly snapshot: DashboardSnapshot;
}

export function DashboardActivity({ snapshot }: DashboardActivityProps) {
  const ai = snapshot.counts.ai;
  return (
    <section className="nexus-panel" aria-labelledby="dashboard-ai-heading" data-testid="dashboard-activity">
      <div className="nexus-panel__header">
        <h2 id="dashboard-ai-heading">AI activity and cost basis</h2>
        <div className="nexus-inline-status">
          <StatusBadge tone="info">Replay is zero actual spend</StatusBadge>
          {ai.uncertainCalls > 0 ? (
            <StatusBadge tone="review">{ai.uncertainCalls} uncertain call(s)</StatusBadge>
          ) : null}
        </div>
      </div>
      <dl className="nexus-detail-list">
        <div>
          <dt>Model calls</dt>
          <dd data-testid="dashboard-ai-calls">{ai.calls}</dd>
        </div>
        <div>
          <dt>Replay calls</dt>
          <dd>{ai.replayCalls} · zero actual spend</dd>
        </div>
        <div>
          <dt>Live calls</dt>
          <dd>{ai.liveCalls}</dd>
        </div>
        <div>
          <dt>Settled cost</dt>
          <dd>
            {ai.settledMicrousd} µUSD · settled calls use the ledger's reported or estimated basis
          </dd>
        </div>
        <div>
          <dt>Reserved / uncertain</dt>
          <dd>
            {ai.reservedMicrousd} µUSD · {ai.reservedCalls} reserved, {ai.uncertainCalls} uncertain
          </dd>
        </div>
        <div>
          <dt>Failed calls</dt>
          <dd>{ai.failedCalls}</dd>
        </div>
      </dl>
      <p className="nexus-hint">
        These are model-call ledger aggregates, not business savings. Replay cost is demo metadata;
        uncertain reservations remain visible until explicitly finalized.
      </p>
    </section>
  );
}
