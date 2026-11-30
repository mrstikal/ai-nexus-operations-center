import { redirect } from 'next/navigation';
import { UuidSchema } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { RuntimeShell } from '../../../src/features/runtime/runtime-shell';
import { readSessionState } from '../../../src/lib/session';
import { NAVIGATION } from '../../../src/lib/navigation';
import { SignOutButton } from '../../sign-out-button';
import { KnowledgeDocumentDetail } from '../../../src/features/knowledge/detail';

export const dynamic = 'force-dynamic';

export default async function KnowledgeDocumentPage({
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
        activeKey="knowledge"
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

  const valid = UuidSchema.safeParse(id).success;

  return (
    <RuntimeShell
      navigation={NAVIGATION}
      activeKey="knowledge"
      account={account}
      sandbox={state.sandbox}
      footer={<SignOutButton />}
    >
      {valid ? (
        <KnowledgeDocumentDetail
          canAdmin={state.user.roles.includes('admin')}
          canSearch={state.user.roles.includes('operator')}
          documentId={id}
        />
      ) : (
        <Feedback variant="error" title="Invalid knowledge document" testId="knowledge-invalid-id">
          The knowledge document identifier is not a valid UUID.
        </Feedback>
      )}
    </RuntimeShell>
  );
}
