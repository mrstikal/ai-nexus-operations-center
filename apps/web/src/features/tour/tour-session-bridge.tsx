'use client';

import { useEffect, useMemo } from 'react';
import type { SandboxSummary } from '@nexus/contracts';
import { useTourSessionRegistration } from './tour-provider';

export interface TourSessionBridgeProps {
  readonly account: {
    readonly displayName: string;
    readonly username: string;
    readonly roles: readonly string[];
    readonly expiresAt?: string;
  };
  readonly sandbox: SandboxSummary | null;
}

/**
 * Shell-owned bridge: passes the authenticated identity and the full sandbox
 * summary to the root tour provider. It renders nothing and never starts a
 * tour, reads private records or mutates auth state.
 */
export function TourSessionBridge({ account, sandbox }: TourSessionBridgeProps) {
  const registerSession = useTourSessionRegistration();
  const rolesKey = account.roles.join(',');
  const expiresAt = account.expiresAt ?? null;
  const sandboxFacts = useMemo<SandboxSummary | null>(
    () =>
      sandbox === null
        ? null
        : {
            id: sandbox.id,
            name: sandbox.name,
            status: sandbox.status,
            businessEffectiveAt: sandbox.businessEffectiveAt,
          },
    [sandbox?.id, sandbox?.name, sandbox?.status, sandbox?.businessEffectiveAt],
  );

  useEffect(() => {
    return registerSession({
      account: {
        displayName: account.displayName,
        username: account.username,
        roles: account.roles,
        expiresAt,
      },
      sandbox: sandboxFacts,
    });
  }, [
    registerSession,
    account.displayName,
    account.username,
    rolesKey,
    expiresAt,
    sandboxFacts,
  ]);

  return null;
}
