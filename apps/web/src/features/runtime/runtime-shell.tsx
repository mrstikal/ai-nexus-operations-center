'use client';

import type { ReactNode } from 'react';
import type { SandboxSummary } from '@nexus/contracts';
import { AppShell, type AppShellProps } from '@nexus/ui';
import { TourSessionBridge } from '../tour/tour-session-bridge';
import { RuntimeModeBadge } from './mode-badge';

export interface RuntimeShellProps
  extends Omit<
    AppShellProps,
    'modeSlot' | 'modeLabel' | 'modeDescription' | 'sandbox'
  > {
  readonly sandbox: SandboxSummary | null;
  readonly children: ReactNode;
}

export function RuntimeShell({ children, sandbox, account, ...props }: RuntimeShellProps) {
  return (
    <AppShell
      {...props}
      account={account}
      sandbox={sandbox}
      modeSlot={<RuntimeModeBadge />}
    >
      <TourSessionBridge account={account} sandbox={sandbox} />
      {children}
    </AppShell>
  );
}
