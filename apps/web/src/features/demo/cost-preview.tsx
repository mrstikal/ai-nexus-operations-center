import type { DemoCostPreview } from '@nexus/contracts';
import { StatusBadge } from '@nexus/ui';

/**
 * Replay actual cost and the disabled live budget are different facts.
 * They are rendered separately so a zero replay label can never imply a zero
 * live maximum or a measured live estimate.
 */
export function DemoCostPreviewPanel({ cost }: { readonly cost: DemoCostPreview }) {
  return (
    <section
      className="nexus-panel"
      aria-labelledby="demo-cost-heading"
      data-testid="demo-cost-preview"
    >
      <div className="nexus-panel__header">
        <div>
          <p className="nexus-eyebrow">Cost and mode</p>
          <h2 id="demo-cost-heading">What a launch can cost</h2>
        </div>
        <StatusBadge tone={cost.live.enabled ? 'info' : 'neutral'}>
          {cost.live.enabled ? 'Live enabled' : 'Live disabled'}
        </StatusBadge>
      </div>
      <dl className="nexus-detail-list">
        <div>
          <dt>Replay actual cost</dt>
          <dd data-testid="demo-replay-actual">
            {cost.replayLabel} · {cost.replayActualMicrousd} µUSD actual
          </dd>
        </div>
        <div>
          <dt>Live maximum</dt>
          <dd data-testid="demo-live-maximum">
            {cost.live.maximumLabel} · {cost.live.maximumUsdMicrousd} µUSD ceiling, not an estimate
            or a charge
          </dd>
        </div>
        <div>
          <dt>Tariff-date estimate</dt>
          <dd data-testid="demo-live-estimate">
            {cost.live.estimateLabel} Tariff date {cost.live.tariffDate}; snapshot{' '}
            <code>{cost.live.pricingSnapshotRevision}</code> ({cost.live.pricingSnapshotPath}).
          </dd>
        </div>
        <div>
          <dt>Live prerequisites</dt>
          <dd data-testid="demo-live-disabled">
            {cost.live.enabled ? (
              'Live mode declares that its admission preflight passed.'
            ) : (
              <ul>
                {cost.live.disabledReasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            )}
          </dd>
        </div>
      </dl>
      <p className="nexus-hint">
        Replay outputs are authored and replayed deterministically; they are not measured live model
        behavior. A live attempt is never silently replaced by replay.
      </p>
    </section>
  );
}
