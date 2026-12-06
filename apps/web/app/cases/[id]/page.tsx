import { redirect } from 'next/navigation';
import {
  CaseTabSchema,
  CustomerTemplateIdSchema,
  UuidSchema,
  type CaseTab,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { RuntimeShell } from '../../../src/features/runtime/runtime-shell';
import { readSessionState } from '../../../src/lib/session';
import { NAVIGATION } from '../../../src/lib/navigation';
import { SignOutButton } from '../../sign-out-button';
import { CaseWorkbench } from '../../../src/features/cases/case-workbench';

export const dynamic = 'force-dynamic';

export default async function CaseDetailPage({
  params,
  searchParams,
}: {
  readonly params: Promise<{ readonly id: string }>;
  readonly searchParams: Promise<{
    readonly tab?: string | string[];
    readonly customerTemplate?: string | string[];
    readonly evidence?: string | string[];
  }>;
}) {
  const state = await readSessionState();
  const { id } = await params;
  const query = await searchParams;
  const parsedTemplate =
    typeof query.customerTemplate === 'string'
      ? CustomerTemplateIdSchema.safeParse(query.customerTemplate)
      : null;
  const customerTemplateId = parsedTemplate?.success ? parsedTemplate.data : null;
  const evidenceId =
    typeof query.evidence === 'string' && UuidSchema.safeParse(query.evidence).success
      ? query.evidence
      : null;
  const parsedTab =
    typeof query.tab === 'string' ? CaseTabSchema.safeParse(query.tab) : null;
  const requestedTab: CaseTab | null = parsedTab?.success ? parsedTab.data : null;
  // A valid evidence id keeps its long-standing precedence over the tab query.
  const initialTab: CaseTab | null = evidenceId !== null ? 'evidence' : requestedTab;

  if (state.kind === 'anonymous') {
    redirect('/login');
  }

  if (state.kind === 'unavailable') {
    return (
      <main className="nexus-standalone" data-testid="unavailable-state">
        <StatusBadge tone="info">Replay</StatusBadge>
        <Feedback variant="error" title="The authenticated shell is unavailable">
          {state.message}
        </Feedback>
      </main>
    );
  }

  const account = {
    displayName: state.user.displayName,
    username: state.user.username,
    roles: state.user.roles,
    expiresAt: state.expiresAt,
  };

  if (state.kind === 'forbidden' || state.kind === 'read-only') {
    return (
      <RuntimeShell
        navigation={NAVIGATION}
        activeKey="cases"
        account={account}
        sandbox={null}
        footer={<SignOutButton />}
      >
        <Feedback
          variant={state.kind === 'forbidden' ? 'error' : 'read-only'}
          title={state.kind === 'forbidden' ? 'Access denied' : 'Read-only mode'}
          testId={state.kind === 'forbidden' ? 'access-denied' : 'readonly-state'}
        >
          {state.message}
        </Feedback>
      </RuntimeShell>
    );
  }

  const canOperate = state.user.roles.includes('operator');
  const canReviewMemory =
    state.user.roles.includes('operator') || state.user.roles.includes('admin');

  return (
    <RuntimeShell
      navigation={NAVIGATION}
      activeKey="cases"
      account={account}
      sandbox={state.sandbox}
      footer={<SignOutButton />}
    >
      <CaseWorkbench
        caseId={id}
        canOperate={canOperate}
        canReviewMemory={canReviewMemory}
        customerTemplateId={customerTemplateId}
        initialTab={initialTab}
        initialEvidenceId={evidenceId}
      />
    </RuntimeShell>
  );
}
