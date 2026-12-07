'use client';

import { useEffect, useState } from 'react';
import { StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { useRuntimeMode } from './mode-context';

export function RuntimeModeBadge() {
  const { capabilities, error, refresh } = useRuntimeMode();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    // The anchor identifies the live shell only. A hidden streaming fallback
    // can stay in the document until hydration and must not duplicate it.
    setMounted(true);
    // The badge renders only inside the authenticated shell. Fetching here
    // (rather than in the root provider) means the login page never probes the
    // endpoint without a session and the shell always refreshes after sign-in.
    refresh();
  }, [refresh]);

  const anchor = mounted ? tourAnchorProps('dashboard.runtime') : {};

  if (error) {
    return (
      <div className="nexus-mode" data-testid="mode-badge" {...anchor}>
        <StatusBadge tone="danger">Runtime unknown</StatusBadge>
        <span className="nexus-mode__detail">{error}</span>
      </div>
    );
  }
  if (!capabilities) {
    return (
      <div className="nexus-mode" data-testid="mode-badge" {...anchor}>
        <StatusBadge tone="neutral">Runtime</StatusBadge>
        <span className="nexus-mode__detail">Checking live prerequisites</span>
      </div>
    );
  }
  const label =
    capabilities.mode === 'live'
      ? capabilities.consequentialLive
        ? 'Live'
        : 'Live preflight'
      : 'Replay';
  const detail =
    capabilities.disabledReason ??
    (capabilities.mode === 'live' && !capabilities.consequentialLive
      ? 'Consequential live execution is disabled until F28'
      : capabilities.mode === 'live'
        ? 'Live model calls enabled'
        : 'No live model calls');
  return (
    <div className="nexus-mode" data-testid="mode-badge" {...anchor}>
      <StatusBadge tone={capabilities.mode === 'live' ? 'success' : 'info'}>
        {label}
      </StatusBadge>
      <span className="nexus-mode__detail">
        {detail}
        {capabilities.businessDate ? ` · business date ${capabilities.businessDate}` : ''}
      </span>
    </div>
  );
}
