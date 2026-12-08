'use client';

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  ExecutionAdmissionSchema,
  ExecutionPreviewSchema,
  type ExecutionMode,
  type ExecutionPreview,
  type OperationKind,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { idempotencyKey, loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';
import { executionInputHash, formatMicrousd } from './input-hash';

const DEFAULT_MAX: Record<OperationKind, string> = {
  supply: '200000',
  reconciliation: '150000',
  customer: '150000',
  document: '50000',
  assistant: '50000',
  briefing: '30000',
  indexing: '500000',
};

export interface ExecutionLaunchInput {
  readonly admissionId: string;
  readonly mode: ExecutionMode;
  readonly maxMicrousd: string;
}

export interface ExecutionAdmissionControlsProps {
  readonly operationKind: OperationKind;
  readonly inputParts: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly defaultMaxMicrousd?: string;
  readonly disabled: boolean;
  readonly pending: boolean;
  readonly launchTestId: string;
  readonly onLaunch: (input: ExecutionLaunchInput) => void | Promise<void>;
  readonly resetKey?: string;
}

/**
 * Reusable F84 Replay/Live controls. Mode, caller-lowered maximum and live
 * consent are previewed and admitted through the F83 boundary before the
 * ordinary launch command runs. Any input, mode or maximum change discards the
 * old preview/admission, so a changed operation can never reuse consent.
 */
export function ExecutionAdmissionControls({
  operationKind,
  inputParts,
  requiredCapabilities,
  defaultMaxMicrousd,
  disabled,
  pending,
  launchTestId,
  onLaunch,
  resetKey,
}: ExecutionAdmissionControlsProps) {
  const [mode, setMode] = useState<ExecutionMode>('replay');
  const instanceKey = useId().replaceAll(':', '');
  const headingId = `execution-heading-${operationKind}-${instanceKey}`;
  const [maxMicrousd, setMaxMicrousd] = useState(
    defaultMaxMicrousd ?? DEFAULT_MAX[operationKind],
  );
  const [consent, setConsent] = useState(false);
  const [preview, setPreview] = useState<ExecutionPreview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [admitting, setAdmitting] = useState(false);
  const inputKey = useMemo(() => inputParts.join('\u0000'), [inputParts]);

  const reset = useCallback(() => {
    setPreview(null);
    setNotice(null);
    setError(null);
    // Consent is bound to one displayed preview and must never survive an
    // input, mode, maximum or operation-identity change.
    setConsent(false);
  }, []);

  useEffect(() => {
    reset();
  }, [inputKey, mode, maxMicrousd, resetKey, reset]);

  async function checkPreview(): Promise<ExecutionPreview | null> {
    setChecking(true);
    setError(null);
    setNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return null;
      }
      const inputHash = await executionInputHash(inputParts);
      const response = await sendCommand(
        '/api/v1/execution/previews',
        {
          method: 'POST',
          body: {
            operationKind,
            mode,
            maxMicrousd: mode === 'replay' ? '0' : maxMicrousd,
            inputHash,
          },
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = ExecutionPreviewSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        setError(
          outcome.problem.message ??
            'The execution prerequisites could not be inspected.',
        );
        return null;
      }
      setPreview(outcome.data);
      if (!outcome.data.readiness.ready) {
        setError(
          'The operation is not ready for live execution. Resolve every prerequisite before authorizing spend.',
        );
      }
      return outcome.data;
    } catch {
      setError('The execution preview could not reach the server.');
      return null;
    } finally {
      setChecking(false);
    }
  }

  async function authorizeAndLaunch(): Promise<void> {
    if (pending || admitting) {
      return;
    }
    if (mode === 'live' && !consent) {
      setError('Explicit spending consent is required for a live operation.');
      return;
    }
    const current = preview ?? (await checkPreview());
    if (current === null) {
      return;
    }
    if (mode === 'live' && !current.readiness.ready) {
      setError(
        'The live operation has blocking prerequisites. No admission or provider call was made.',
      );
      return;
    }
    setAdmitting(true);
    setError(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await sendCommand(
        '/api/v1/execution/admissions',
        {
          method: 'POST',
          key: idempotencyKey(),
          body: {
            previewId: current.previewId,
            maxMicrousd: current.maxMicrousd,
            consent: mode === 'live' ? consent : false,
          },
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = ExecutionAdmissionSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        setError(outcome.problem.message ?? 'The execution admission was refused.');
        setPreview(null);
        return;
      }
      setNotice(
        `${outcome.data.mode === 'live' ? 'Live' : 'Replay'} execution admitted: revision ${outcome.data.config.configRevision}, maximum ${formatMicrousd(outcome.data.maxMicrousd)}.`,
      );
      await onLaunch({
        admissionId: outcome.data.admissionId,
        mode: outcome.data.mode,
        maxMicrousd: outcome.data.maxMicrousd,
      });
    } catch {
      setError('The execution admission could not reach the server.');
    } finally {
      setAdmitting(false);
    }
  }

  const busy = disabled || pending || checking || admitting;

  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby={headingId}
      data-testid="execution-controls"
    >
      <div className="nexus-panel__header">
        <h3 id={headingId}>Execution authorization</h3>
        <StatusBadge tone={mode === 'live' ? 'review' : 'info'}>
          {mode === 'live' ? 'Live admission' : 'Replay'}
        </StatusBadge>
      </div>
      <p className="nexus-hint">
        Replay uses the recorded inference adapter and spends nothing. Live runs the same business
        services with the configured production adapter; it requires an admitted model revision,
        readiness and explicit spending consent.
      </p>
      <fieldset className="nexus-form-grid" disabled={busy}>
        <legend className="nexus-field__label">Mode</legend>
        <label className="nexus-field" htmlFor={`execution-mode-replay-${operationKind}-${instanceKey}`}>
          <span>
            <input
              checked={mode === 'replay'}
              data-testid="execution-mode-replay"
              id={`execution-mode-replay-${operationKind}-${instanceKey}`}
              name={`execution-mode-${operationKind}-${instanceKey}`}
              onChange={() => {
                setMode('replay');
                setConsent(false);
              }}
              type="radio"
            />{' '}
            Replay (network-free, zero inference spend)
          </span>
        </label>
        <label className="nexus-field" htmlFor={`execution-mode-live-${operationKind}-${instanceKey}`}>
          <span>
            <input
              checked={mode === 'live'}
              data-testid="execution-mode-live"
              id={`execution-mode-live-${operationKind}-${instanceKey}`}
              name={`execution-mode-${operationKind}-${instanceKey}`}
              onChange={() => {
                setMode('live');
                setConsent(false);
              }}
              type="radio"
            />{' '}
            Live (explicit spending admission)
          </span>
        </label>
        <label className="nexus-field" htmlFor={`execution-max-${operationKind}-${instanceKey}`}>
          <span className="nexus-field__label">Maximum (micro-USD)</span>
          <input
            className="nexus-field__input"
            data-testid="execution-max"
            id={`execution-max-${operationKind}-${instanceKey}`}
            inputMode="numeric"
            maxLength={16}
            onChange={(event) => {
              setMaxMicrousd(event.target.value.trim());
              setConsent(false);
            }}
            pattern="^(?:0|[1-9][0-9]{0,15})$"
            readOnly={mode === 'replay'}
            value={mode === 'replay' ? '0' : maxMicrousd}
          />
          <span className="nexus-hint">
            A caller may only lower the server hard ceiling. Replay always records zero.
          </span>
        </label>
        {mode === 'live' ? (
          <label className="nexus-field" htmlFor={`execution-consent-${operationKind}-${instanceKey}`}>
            <span>
              <input
                checked={consent}
                data-testid="execution-consent"
                id={`execution-consent-${operationKind}-${instanceKey}`}
                onChange={(event) => setConsent(event.target.checked)}
                type="checkbox"
              />{' '}
              I authorize this live operation up to the disclosed maximum. This is not a reusable
              consent for another request.
            </span>
          </label>
        ) : null}
        <div className="nexus-field" data-testid="execution-required-capabilities">
          <span className="nexus-field__label">Required capabilities</span>
          <ul>
            {requiredCapabilities.map((capability) => (
              <li key={capability}>{capability}</li>
            ))}
          </ul>
        </div>
        <div className="nexus-form-actions">
          <button
            className="nexus-button"
            data-testid="execution-preview-submit"
            disabled={busy}
            onClick={() => {
              void checkPreview();
            }}
            type="button"
          >
            {checking ? 'Checking…' : 'Check prerequisites'}
          </button>
          <button
            className="nexus-button nexus-button--primary"
            data-testid={launchTestId}
            disabled={busy || (mode === 'live' && !consent)}
            onClick={() => {
              void authorizeAndLaunch();
            }}
            type="button"
          >
            {pending || admitting
              ? 'Launching…'
              : mode === 'live'
                ? 'Authorize and launch live'
                : 'Launch replay'}
          </button>
        </div>
      </fieldset>
      {preview !== null ? (
        <div data-testid="execution-preview">
          <dl className="nexus-detail-list">
            <div>
              <dt>Model revision</dt>
              <dd data-testid="execution-config-revision">
                {preview.config.configRevision}
                {preview.config.revisionId === null ? '' : ` (${preview.config.revisionId})`}
              </dd>
            </div>
            <div>
              <dt>Configuration hash</dt>
              <dd>
                <code>{preview.config.configHash.slice(0, 16)}…</code>
              </dd>
            </div>
            <div>
              <dt>Server hard ceiling</dt>
              <dd>{formatMicrousd(preview.hardCapMicrousd)}</dd>
            </div>
            <div>
              <dt>Admitted maximum</dt>
              <dd data-testid="execution-admitted-maximum">
                {formatMicrousd(preview.maxMicrousd)}
              </dd>
            </div>
            <div>
              <dt>Readiness</dt>
              <dd data-testid="execution-readiness">
                {preview.readiness.ready
                  ? 'Ready'
                  : preview.readiness.blockers
                      .map((blocker) => `${blocker.code}: ${blocker.message}`)
                      .join('; ')}
              </dd>
            </div>
            <div>
              <dt>Consent</dt>
              <dd>{preview.requiresConsent ? 'Required for live' : 'Not required'}</dd>
            </div>
          </dl>
          <p className="nexus-hint">
            Preview expires {preview.expiresAt}. Changing the input, mode or maximum invalidates it.
          </p>
        </div>
      ) : null}
      {notice !== null ? (
        <Feedback variant="notice" title="Admission" testId="execution-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Execution was not authorized" testId="execution-error">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
