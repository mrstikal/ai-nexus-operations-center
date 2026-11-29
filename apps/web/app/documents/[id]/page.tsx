import { redirect } from 'next/navigation';
import { Feedback, StatusBadge } from '@nexus/ui';
import { RuntimeShell } from '../../../src/features/runtime/runtime-shell';
import { readSessionState } from '../../../src/lib/session';
import { NAVIGATION } from '../../../src/lib/navigation';
import { SignOutButton } from '../../sign-out-button';
import { DocumentDetail } from '../../../src/features/documents/document-detail';

export const dynamic = 'force-dynamic';

export default async function DocumentDetailPage({
  params,
}: {
  readonly params: Promise<{ readonly id: string }>;
}) {
  const state = await readSessionState();
  const { id } = await params;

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
        activeKey="documents"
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

  return (
    <RuntimeShell
      navigation={NAVIGATION}
      activeKey="documents"
      account={account}
      sandbox={state.sandbox}
      footer={<SignOutButton />}
    >
      <DocumentDetail documentId={id} canOperate={canOperate} />
    </RuntimeShell>
  );
}
