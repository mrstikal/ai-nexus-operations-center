'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DemoCatalogResponseSchema,
  DemoLaunchResponseSchema,
  type DemoCatalogResponse,
  type DemoCatalogScenario,
} from '@nexus/contracts';
import { Feedback } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { idempotencyKey, loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';
import { CustomerRequestLauncher } from '../customer/request-intake';
import { DemoTourLibrary } from '../tour/tour-library';
import { DemoCatalogPanel } from './catalog';
import { DemoCostPreviewPanel } from './cost-preview';
import { SandboxResetPanel } from './reset';

export interface DemoLauncherProps {
  readonly canLaunch: boolean;
  readonly canReset: boolean;
}

export function DemoLauncher({ canLaunch, canReset }: DemoLauncherProps) {
  const [catalog, setCatalog] = useState<DemoCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const keysRef = useRef(new Map<string, string>());

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/v1/demo/scenarios', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setError(problem.message ?? 'The demo catalog could not be loaded.');
        setCatalog(null);
        return;
      }
      const parsed = DemoCatalogResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setError('The demo catalog response was not valid.');
        setCatalog(null);
        return;
      }
      setCatalog(parsed.data);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') {
        return;
      }
      setError('The demo catalog could not reach the server.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadToken]);

  async function launch(scenario: DemoCatalogScenario, admissionId: string): Promise<void> {
    if (pendingId !== null) {
      return;
    }
    setPendingId(scenario.id);
    setError(null);
    setNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      let key = keysRef.current.get(scenario.id);
      if (key === undefined) {
        key = idempotencyKey();
        keysRef.current.set(scenario.id, key);
      }
      const response = await sendCommand(
        `/api/v1/demo/scenarios/${scenario.id}/launch`,
        { method: 'POST', key, body: { admissionId } },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = DemoLaunchResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        keysRef.current.delete(scenario.id);
        setError(
          outcome.problem.message ??
            'The scenario could not be launched. No existing run was overwritten.',
        );
        setReloadToken((value) => value + 1);
        return;
      }
      keysRef.current.delete(scenario.id);
      setNotice(
        outcome.data.deduplicated
          ? `This launch key already started case ${outcome.data.caseId}; the original result was reused.`
          : `Launch recorded for case ${outcome.data.caseId}. The shared workflow journal owns the run; open the case to follow its progress.`,
      );
      setReloadToken((value) => value + 1);
    } catch {
      setError('The launch request could not reach the server.');
    } finally {
      setPendingId(null);
    }
  }

  if (loading && catalog === null) {
    return (
      <Feedback variant="loading" title="Loading the replay catalog" testId="demo-loading">
        The launcher reads the checked-in scenario manifest and the latest launch state.
      </Feedback>
    );
  }

  if (error !== null && catalog === null) {
    return (
      <Feedback variant="error" title="The demo catalog is unavailable" testId="demo-error">
        {error}
      </Feedback>
    );
  }

  const data = catalog;
  if (data === null) {
    return null;
  }

  return (
    <section className="nexus-stack" aria-labelledby="demo-heading">
      <p className="nexus-eyebrow" id="demo-heading">
        Demo library
      </p>
      {notice !== null ? (
        <Feedback variant="notice" title="Launch status" testId="demo-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Launch was not accepted" testId="demo-error">
          {error}
        </Feedback>
      ) : null}

      <DemoCostPreviewPanel cost={data.cost} />
      <DemoTourLibrary data={data} canReset={canReset} />
      <DemoCatalogPanel
        data={data}
        canLaunch={canLaunch}
        pendingId={pendingId}
        onLaunch={launch}
      />
      <CustomerRequestLauncher canLaunch={canLaunch} />
      {canReset ? <SandboxResetPanel /> : null}

      <section className="nexus-panel" aria-labelledby="demo-provenance-heading">
        <div className="nexus-panel__header">
          <h2 id="demo-provenance-heading">Fixture provenance</h2>
        </div>
        <p className="nexus-hint">
          {data.fixtureProvenance.note} {data.fixtureProvenance.license}.
        </p>
      </section>
    </section>
  );
}
