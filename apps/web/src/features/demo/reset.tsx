'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SandboxResetLatestResponseSchema,
  SandboxResetResponseSchema,
  type SandboxReset,
} from '@nexus/contracts';
import { Feedback, StatusBadge, TextAreaField } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { idempotencyKey, loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';

function tone(state: SandboxReset['state']): 'info' | 'review' | 'success' | 'danger' | 'neutral' {
  switch (state) {
    case 'completed':
      return 'success';
    case 'blocked':
    case 'failed':
      return 'danger';
    case 'pending':
    case 'running':
      return 'info';
    default:
      return 'neutral';
  }
}

export function SandboxResetPanel() {
  const [reset, setReset] = useState<SandboxReset | null>(null);
  const [reason, setReason] = useState('Reset the local demo sandbox before a fresh walkthrough.');
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const keyRef = useRef<string | null>(null);

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    try {
      const response = await fetch('/api/v1/demo/reset', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setError(problem.message ?? 'The reset status could not be loaded.');
        return;
      }
      const parsed = SandboxResetLatestResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setError('The reset status response was not valid.');
        return;
      }
      setReset(parsed.data.reset);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') {
        return;
      }
      setError('The reset status could not reach the server.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadToken]);

  useEffect(() => {
    if (!reset || (reset.state !== 'pending' && reset.state !== 'running')) {
      return;
    }
    const timer = setInterval(() => setReloadToken((value) => value + 1), 1_500);
    return () => clearInterval(timer);
  }, [reset]);

  async function requestReset(): Promise<void> {
    if (pending) {
      return;
    }
    if (reason.trim() === '') {
      setError('A reset reason is required.');
      return;
    }
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      if (keyRef.current === null) {
        keyRef.current = idempotencyKey();
      }
      const response = await sendCommand(
        '/api/v1/demo/reset',
        { method: 'POST', key: keyRef.current, body: { reason: reason.trim() } },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = SandboxResetResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        keyRef.current = null;
        setError(outcome.problem.message ?? 'The sandbox reset could not be requested.');
        return;
      }
      keyRef.current = null;
      setReset(outcome.data.reset);
      setNotice(
        'The worker owns the lifecycle token and will run the ordered saga. Reads remain available; business mutations are paused until the switch completes.',
      );
      setReloadToken((value) => value + 1);
    } catch {
      setError('The reset request could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  async function resumeReset(): Promise<void> {
    if (!reset || pending) {
      return;
    }
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await sendCommand(
        `/api/v1/demo/reset/${reset.id}/resume`,
        { method: 'POST', key: idempotencyKey(), body: {} },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = SandboxResetResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        setError(outcome.problem.message ?? 'The reset could not be resumed.');
        return;
      }
      setReset(outcome.data.reset);
      setNotice('The same persisted saga will restart from the blocked step.');
      setReloadToken((value) => value + 1);
    } catch {
      setError('The resume request could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="nexus-panel" aria-labelledby="demo-reset-heading" data-testid="demo-reset">
      <div className="nexus-panel__header">
        <div>
          <p className="nexus-eyebrow">Admin · local only</p>
          <h2 id="demo-reset-heading">Safe sandbox reset</h2>
        </div>
        <StatusBadge tone={reset ? tone(reset.state) : 'neutral'}>
          {reset === null ? 'No reset yet' : reset.state}
        </StatusBadge>
      </div>
      <p className="nexus-hint">
        This saga never deletes a volume or truncates a table. It pauses mutations, drains runs,
        freezes and reconciles the old simulator sandbox, seeds a fresh inactive generation, activates
        it, switches the active sandbox atomically and retires the old history as read-only. Unknown
        effects keep the reset blocked.
      </p>
      {loading ? <Feedback variant="loading" title="Loading reset status" testId="demo-reset-loading" /> : null}
      {notice !== null ? (
        <Feedback variant="notice" title="Reset status" testId="demo-reset-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Reset action was not accepted" testId="demo-reset-error">
          {error}
        </Feedback>
      ) : null}

      {reset !== null ? (
        <dl className="nexus-detail-list" data-testid="demo-reset-status">
          <div>
            <dt>Reset</dt>
            <dd>
              <code>{reset.id}</code> · state {reset.state} · next step {reset.step}
            </dd>
          </div>
          <div>
            <dt>Source → target</dt>
            <dd>
              {reset.sourceSandboxId} → {reset.targetSandboxId ?? 'not created yet'}
            </dd>
          </div>
          <div>
            <dt>Failure</dt>
            <dd>
              {reset.failureCode === null
                ? 'None'
                : `${reset.failureCode}: ${reset.failureDetail ?? ''}`}
            </dd>
          </div>
          <div>
            <dt>Persisted steps</dt>
            <dd>
              {reset.steps.length === 0 ? (
                'No step receipt yet'
              ) : (
                <ol>
                  {reset.steps.map((step) => (
                    <li key={step.step}>
                      <strong>{step.step}</strong> · {step.expectedPriorState} · attempts{' '}
                      {step.attemptCount} · completed {step.completedAt ?? 'pending'}
                    </li>
                  ))}
                </ol>
              )}
            </dd>
          </div>
        </dl>
      ) : null}

      {reset?.state === 'blocked' ? (
        <div className="nexus-form-actions">
          <button
            className="nexus-button nexus-button--primary"
            data-testid="demo-reset-resume"
            disabled={pending}
            onClick={() => void resumeReset()}
            type="button"
          >
            {pending ? 'Resuming…' : 'Resume the persisted saga'}
          </button>
          <span className="nexus-hint">
            Resume only after the blocked condition is resolved; an unknown effect is never silently
            retried as a new command.
          </span>
        </div>
      ) : (
        <div className="nexus-stack">
          <TextAreaField
            id="demo-reset-reason"
            label="Reason"
            value={reason}
            onChange={setReason}
            hint="Required and audited. The request is idempotent by its key."
            maxLength={500}
            required
            testId="demo-reset-reason"
          />
          <div className="nexus-form-actions">
            <button
              className="nexus-button nexus-button--primary"
              data-testid="demo-reset-submit"
              disabled={pending || reset?.state === 'pending' || reset?.state === 'running'}
              onClick={() => void requestReset()}
              type="button"
            >
              {pending ? 'Requesting…' : 'Request safe reset'}
            </button>
            <span className="nexus-hint">
              Previous effects stay in the retired sandbox and remain auditable; they are not
              copied into the new generation.
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
