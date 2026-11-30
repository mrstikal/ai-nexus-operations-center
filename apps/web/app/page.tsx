import { redirect } from 'next/navigation';
import { Feedback, StatusBadge } from '@nexus/ui';
import { RuntimeShell } from '../src/features/runtime/runtime-shell';
import { DashboardView } from '../src/features/dashboard/dashboard';
import { readSessionState } from '../src/lib/session';
import { NAVIGATION } from '../src/lib/navigation';
import { SignOutButton } from './sign-out-button';

export const dynamic = 'force-dynamic';

function UnavailableShell({ message }: { readonly message: string }) {
  return (
    <main className="nexus-standalone" data-testid="unavailable-state">
      <div className="nexus-standalone__brand">
        <span className="nexus-brand__mark" aria-hidden="true">
          N
        </span>
        <span className="nexus-brand__text">
          <strong>NEXUS</strong>
          <span>Operations Center</span>
        </span>
      </div>
      <StatusBadge tone="info">Replay</StatusBadge>
      <Feedback
        variant="error"
        title="The authenticated shell is unavailable"
        action={
          <a className="nexus-button nexus-button--primary" href="/">
            Try again
          </a>
        }
      >
        {message}
      </Feedback>
    </main>
  );
}

export default async function HomePage() {
  const state = await readSessionState();

  if (state.kind === 'anonymous') {
    redirect('/login');
  }

  if (state.kind === 'unavailable') {
    return <UnavailableShell message={state.message} />;
  }

  const account = {
    displayName: state.user.displayName,
    username: state.user.username,
    roles: state.user.roles,
    expiresAt: state.expiresAt,
  };

  if (state.kind === 'forbidden') {
    return (
      <RuntimeShell
        navigation={NAVIGATION}
        activeKey="overview"
        account={account}
        sandbox={null}
        footer={<SignOutButton />}
      >
        <div className="nexus-page-heading">
          <div>
            <p className="nexus-eyebrow">Operations overview</p>
            <h1>Access denied</h1>
            <p className="nexus-lede">
              This signed-in account cannot inspect the active sandbox.
            </p>
          </div>
          <StatusBadge tone="danger">Forbidden</StatusBadge>
        </div>
        <Feedback variant="error" title="Viewer role required" testId="access-denied">
          {state.message} No sandbox, case, or evidence data is exposed to this account.
        </Feedback>
      </RuntimeShell>
    );
  }

  if (state.kind === 'read-only') {
    return (
      <RuntimeShell
        navigation={NAVIGATION}
        activeKey="overview"
        account={account}
        sandbox={null}
        footer={<SignOutButton />}
      >
        <div className="nexus-page-heading">
          <div>
            <p className="nexus-eyebrow">Operations overview</p>
            <h1>Read-only mode</h1>
            <p className="nexus-lede">
              The session is valid, but the sandbox context could not be loaded.
            </p>
          </div>
          <StatusBadge tone="review">Read-only</StatusBadge>
        </div>
        <Feedback variant="read-only" title="Sandbox context unavailable" testId="shell-readonly-state">
          {state.message}
        </Feedback>
      </RuntimeShell>
    );
  }

  return (
    <RuntimeShell
      navigation={NAVIGATION}
      activeKey="overview"
      account={account}
      sandbox={state.sandbox}
      footer={<SignOutButton />}
    >
      <DashboardView canOperate={state.user.roles.includes('operator')} />
    </RuntimeShell>
  );
}
