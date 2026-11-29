'use client';

import type { ReactNode } from 'react';
import { AppShell, type AppShellProps } from '@nexus/ui';
import { RuntimeModeBadge } from './mode-badge';

export interface RuntimeShellProps
  extends Omit<AppShellProps, 'modeSlot' | 'modeLabel' | 'modeDescription'> {
  readonly children: ReactNode;
}

export function RuntimeShell({ children, ...props }: RuntimeShellProps) {
  return (
    <AppShell {...props} modeSlot={<RuntimeModeBadge />}>
      {children}
    </AppShell>
  );
}
