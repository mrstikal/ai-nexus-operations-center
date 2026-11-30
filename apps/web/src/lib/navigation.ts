import type { ShellNavItem } from '@nexus/ui';

export const NAVIGATION: readonly ShellNavItem[] = [
  { key: 'overview', label: 'Overview', href: '/' },
  { key: 'cases', label: 'Cases', href: '/cases' },
  { key: 'documents', label: 'Documents', href: '/documents' },
  { key: 'knowledge', label: 'Knowledge', href: '/knowledge' },
  { key: 'approvals', label: 'Approvals', href: '/approvals' },
  { key: 'demo', label: 'Demo', href: '/demo' },
  { key: 'admin', label: 'Admin', href: '/admin/models' },
];
