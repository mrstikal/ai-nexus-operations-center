import { redirect } from 'next/navigation';
import { UuidSchema } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { RuntimeShell } from '../../src/features/runtime/runtime-shell';
import { readSessionState } from '../../src/lib/session';
import { NAVIGATION } from '../../src/lib/navigation';
import { tourAnchorProps } from '../../src/features/tour/tour-anchor-attributes';
import { SignOutButton } from '../sign-out-button';
import { ApprovalCenter } from '../../src/features/actions/approval-table';

export const dynamic = 'force-dynamic';

const APPROVER_ROLES = new Set(['approver_ops', 'approver_finance']);

export default async function ApprovalsPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly proposal?: string | string[] }>;
}) {
  const state = await readSessionState();
  const query = await searchParams;
  const initialProposalId =
    typeof query.proposal === 'string' && UuidSchema.safeParse(query.proposal).success
      ? query.proposal
      : null;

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
        activeKey="approvals"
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

  const canApprove = state.user.roles.some((role) => APPROVER_ROLES.has(role));
  if (!canApprove) {
    return (
      <RuntimeShell
        navigation={NAVIGATION}
        activeKey="approvals"
        account={account}
        sandbox={state.sandbox}
        footer={<SignOutButton />}
      >
        <div {...tourAnchorProps('approvals.queue')}>
          <Feedback
            variant="read-only"
            title="Approval center requires an approval role"
            testId="approvals-forbidden"
          >
            Your account holds no approver_ops or approver_finance role. You can still inspect cases and
            evidence, but decisions are made only by the exact role slots shown on each revision.
          </Feedback>
        </div>
      </RuntimeShell>
    );
  }

  return (
    <RuntimeShell
      navigation={NAVIGATION}
      activeKey="approvals"
      account={account}
      sandbox={state.sandbox}
      footer={<SignOutButton />}
    >
      <ApprovalCenter roles={state.user.roles} initialProposalId={initialProposalId} />
    </RuntimeShell>
  );
}
