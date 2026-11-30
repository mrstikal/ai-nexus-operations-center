'use client';

import { useCallback, useEffect, useState } from 'react';
import type { DashboardSnapshot } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { DashboardRequestError, fetchDashboardSnapshot } from './api';
import { DashboardActivity } from './activity';
import { DashboardAttention } from './attention';
import { DashboardBriefingPanel } from './briefing';
import { DashboardMetrics } from './metrics';

export interface DashboardViewProps {
  readonly canOperate: boolean;
}

const STALE_AFTER_MS = 60_000;

export function DashboardView({ canOperate }: DashboardViewProps) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setSnapshot(await fetchDashboardSnapshot());
    } catch (caught) {
      setError(
        caught instanceof DashboardRequestError
          ? caught.message
          : 'The operations dashboard could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (loading) {
    return <Feedback variant="loading" title="Loading operations" testId="dashboard-loading" />;
  }
  if (error !== null || snapshot === null) {
    return (
      <Feedback
        variant="error"
        title="Operations dashboard unavailable"
        testId="dashboard-error"
        action={
          <button
            className="nexus-button nexus-button--quiet"
            onClick={() => {
              void load();
            }}
            type="button"
          >
            Try again
          </button>
        }
      >
        {error ?? 'No snapshot is available.'}
      </Feedback>
    );
  }

  const asOfMs = new Date(snapshot.asOf).getTime();
  const stale = Number.isFinite(asOfMs) && now - asOfMs > STALE_AFTER_MS;
  return (
    <div className="nexus-stack" data-testid="dashboard-view">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Operations overview</p>
          <h1>Northstar operations</h1>
          <p className="nexus-lede">
            Counts and costs are deterministic SQL aggregates over the active sandbox. The briefing
            is an explicit, budgeted job; refresh does not call a model.
          </p>
        </div>
        <div className="nexus-inline-status">
          <StatusBadge tone={stale ? 'review' : 'info'}>
            <span data-testid="dashboard-as-of">Snapshot {snapshot.asOf}</span>
          </StatusBadge>
          {stale ? (
            <StatusBadge tone="review">
              <span data-testid="dashboard-stale">Stale snapshot</span>
            </StatusBadge>
          ) : null}
        </div>
      </div>
      <DashboardMetrics snapshot={snapshot} />
      <div className="nexus-knowledge-layout">
        <DashboardAttention snapshot={snapshot} />
        <DashboardActivity snapshot={snapshot} />
      </div>
      <DashboardBriefingPanel canOperate={canOperate} />
    </div>
  );
}
