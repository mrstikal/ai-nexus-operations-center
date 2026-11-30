import { redirect } from 'next/navigation';
import { Feedback, StatusBadge } from '@nexus/ui';
import { RuntimeShell } from '../../../../src/features/runtime/runtime-shell';
import { readSessionState } from '../../../../src/lib/session';
import { NAVIGATION } from '../../../../src/lib/navigation';
import { SignOutButton } from '../../../sign-out-button';
import { AdminEvaluationDetail } from '../../../../src/features/admin/evaluations';

export const dynamic = 'force-dynamic';

export default async function AdminEvaluationDetailPage({
  params,
  searchParams,
}: {
  readonly params: Promise<{ readonly id: string }>;
  readonly searchParams: Promise<{ readonly baseline?: string }>;
}) {
  const state = await readSessionState();
  const { id } = await params;
  const { baseline } = await searchParams;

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
        activeKey="admin"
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

  if (!state.user.roles.includes('admin')) {
    return (
      <RuntimeShell
        navigation={NAVIGATION}
        activeKey="admin"
        account={account}
        sandbox={state.sandbox}
        footer={<SignOutButton />}
      >
        <Feedback variant="error" title="Administrator role required" testId="admin-denied">
          Evaluation reports are restricted to administrators.
        </Feedback>
      </RuntimeShell>
    );
  }

  return (
    <RuntimeShell
      navigation={NAVIGATION}
      activeKey="admin"
      account={account}
      sandbox={state.sandbox}
      footer={<SignOutButton />}
    >
      <AdminEvaluationDetail runId={id} initialBaseline={baseline ?? null} />
    </RuntimeShell>
  );
}
