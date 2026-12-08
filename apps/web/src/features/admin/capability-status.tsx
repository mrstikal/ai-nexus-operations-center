'use client';

import type { AdminLiveStatus } from '@nexus/contracts';
import { StatusBadge } from '@nexus/ui';

export interface CapabilityStatusProps {
  readonly status: AdminLiveStatus;
}

export function CapabilityStatus({ status }: CapabilityStatusProps) {
  return (
    <section className="nexus-panel" aria-labelledby="capability-heading" data-testid="capability-status">
      <div className="nexus-panel__header">
        <h2 id="capability-heading">Runtime capability</h2>
        <StatusBadge tone={status.liveReady ? 'success' : 'neutral'}>
          {status.liveReady ? 'Live preflight ready' : 'Replay'}
        </StatusBadge>
      </div>
      <p className="nexus-hint">
        Replay is always available with zero actual spend. A missing key, expired validation or
        rejected privacy attestation disables live execution only; it never silently downgrades a
        live request to replay.
      </p>
      {status.disabledReason !== null ? (
        <p className="nexus-hint" data-testid="capability-disabled-reason">
          Live is disabled: {status.disabledReason}
        </p>
      ) : (
        <p className="nexus-hint" data-testid="capability-live-ready">
          Live preflight prerequisites are satisfied for this sandbox.
        </p>
      )}
      {status.blockers.length > 0 ? (
        <ul className="nexus-hint" data-testid="capability-blockers">
          {status.blockers.map((blocker) => (
            <li key={blocker.code}>
              {blocker.code}: {blocker.message}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
