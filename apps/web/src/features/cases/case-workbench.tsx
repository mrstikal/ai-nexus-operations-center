'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  ActionProposalListResponseSchema,
  CaseDetailSchema,
  CaseHistoryResponseSchema,
  CaseTabSchema,
  DocumentListResponseSchema,
  EvidenceListResponseSchema,
  EvidenceSchema,
  RunDetailSchema,
  RunEventsPageSchema,
  SupplyCalculationResultSchema,
  VerificationViewSchema,
  type ActionProposalDetail,
  type CaseDetail,
  type CaseHistoryItem,
  type CaseTab,
  type CustomerTemplateId,
  type DocumentVersion,
  type Evidence,
  type RunDetail,
  type RunEvent,
  type SupplyCalculationResult,
  type VerificationView,
} from '@nexus/contracts';
import { Feedback, StatusBadge, Tabs } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { useTourProvider } from '../tour/tour-provider';
import { Alternatives } from './alternatives';
import { caseTone } from './case-table';
import { EvidencePanel } from './evidence-panel';
import { History } from './history';
import { InputForm } from './input-form';
import { MemoryReview } from './memory-review';
import { Overview } from './overview';
import { RunTrace, type ModelCostSummary } from './run-trace';
import { VerificationPanel } from './verification-panel';
import { NoActionControl, ProposalEditor } from '../actions/proposal-editor';
import { AssistantPanel } from '../assistant/panel';
import { CustomerContext } from '../customer/customer-context';
import { LinkedCases } from '../customer/linked-cases';
import { customerModelFrom, isCustomerArtifactEvidence } from '../customer/model';
import { CustomerRequestIntake } from '../customer/request-intake';
import { Resolution } from '../customer/resolution';
import { ResponseDraft } from '../customer/response-draft';
import {
  Discrepancies,
  reconciliationReportFrom,
} from '../documents/discrepancies';

const MAX_EVENTS = 200;
const MAX_EVIDENCE = 20;

const CASE_TAB_LABELS: Record<CaseTab, string> = {
  overview: 'Overview',
  alternatives: 'Alternatives',
  reconciliation: 'Reconciliation',
  evidence: 'Evidence',
  verification: 'Verification',
  memory: 'Memory',
  history: 'History',
  trace: 'Run trace',
  actions: 'Actions',
  resolution: 'Resolution',
  communication: 'Communication',
  links: 'Links',
};

interface LoadedData {
  readonly caseDetail: CaseDetail;
  readonly proposals: readonly ActionProposalDetail[];
  readonly history: readonly CaseHistoryItem[];
  readonly evidence: readonly Evidence[];
  readonly evidenceLinkedCount: number;
  readonly documents: readonly DocumentVersion[];
  readonly run: RunDetail | null;
  readonly verification: VerificationView | null;
  readonly verificationEvidence: readonly Evidence[];
}

function isCustomerCase(data: LoadedData): boolean {
  const model = customerModelFrom(data.evidence);
  return (
    data.run?.definitionName === 'customer-v1' ||
    model.investigation !== null ||
    model.claim !== null ||
    isCustomerArtifactEvidence(data.evidence)
  );
}

function availableCaseTabs(data: LoadedData | null, canOperate: boolean): Set<CaseTab> {
  const keys = new Set<CaseTab>();
  if (data === null) {
    return keys;
  }
  if (isCustomerCase(data)) {
    keys.add('overview');
    keys.add('resolution');
    keys.add('communication');
    keys.add('links');
  } else {
    keys.add('overview');
    keys.add('alternatives');
    if (reconciliationReportFrom(data.evidence) !== null) {
      keys.add('reconciliation');
    }
    if (
      data.caseDetail.entityRefs.some(
        (ref) => ref.system === 'nexus' && ref.type.startsWith('dependency_'),
      )
    ) {
      keys.add('links');
    }
  }
  keys.add('evidence');
  if (data.verification !== null) {
    keys.add('verification');
  }
  if (['resolved', 'escalated', 'cancelled'].includes(data.caseDetail.status)) {
    keys.add('memory');
  }
  keys.add('history');
  keys.add('trace');
  if (canOperate) {
    keys.add('actions');
  }
  return keys;
}

function calculationFrom(evidence: readonly Evidence[]): SupplyCalculationResult | null {
  for (const entry of evidence) {
    if (entry.kind !== 'calculation') {
      continue;
    }
    const facts = entry.capturedFacts;
    if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
      continue;
    }
    const parsed = SupplyCalculationResultSchema.safeParse(
      (facts as { result?: unknown }).result,
    );
    if (parsed.success) {
      return parsed.data;
    }
  }
  return null;
}

function recommendationFrom(evidence: readonly Evidence[]): Evidence | null {
  return (
    evidence.find((entry) => {
      if (entry.kind !== 'ai_recommendation') {
        return false;
      }
      const facts = entry.capturedFacts;
      return (
        facts !== null &&
        typeof facts === 'object' &&
        !Array.isArray(facts) &&
        (facts as { artifact?: unknown }).artifact === 'supply_recommendation'
      );
    }) ?? null
  );
}

function recommendedOptionFrom(recommendation: Evidence | null): string | null {
  if (recommendation === null) {
    return null;
  }
  const facts = recommendation.capturedFacts;
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
    return null;
  }
  const value = (facts as { recommendedOptionId?: unknown }).recommendedOptionId;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function modelCostFrom(recommendation: Evidence | null): ModelCostSummary | null {  if (recommendation === null) {
    return null;
  }
  const facts = recommendation.capturedFacts;
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
    return null;
  }
  const model = (facts as { model?: unknown }).model;
  if (model === null || typeof model !== 'object' || Array.isArray(model)) {
    return null;
  }
  const cost = (model as { cost?: unknown }).cost;
  if (cost === null || typeof cost !== 'object' || Array.isArray(cost)) {
    return null;
  }
  const amountMicrousd = (cost as { amountMicrousd?: unknown }).amountMicrousd;
  const basis = (cost as { basis?: unknown }).basis;
  if (typeof amountMicrousd !== 'string' || typeof basis !== 'string') {
    return null;
  }
  const provider = (model as { provider?: unknown }).provider;
  const name = (model as { model?: unknown }).model;
  return {
    provider: typeof provider === 'string' ? provider : null,
    model: typeof name === 'string' ? name : null,
    amountMicrousd,
    basis,
  };
}

async function fetchEvidence(ids: readonly string[]): Promise<Evidence[]> {
  const unique = [...new Set(ids)].slice(0, MAX_EVIDENCE);
  const results = await Promise.allSettled(
    unique.map(async (id) => {
      const response = await fetch(`/api/v1/evidence/${id}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (!response.ok) {
        return null;
      }
      const parsed = EvidenceSchema.safeParse(await response.json());
      return parsed.success ? parsed.data : null;
    }),
  );
  return results.flatMap((result) =>
    result.status === 'fulfilled' && result.value !== null ? [result.value] : [],
  );
}

export interface CaseWorkbenchProps {
  readonly caseId: string;
  readonly canOperate: boolean;
  readonly canReviewMemory?: boolean;
  readonly customerTemplateId?: CustomerTemplateId | null;
  readonly initialTab?: CaseTab | null;
  readonly initialEvidenceId?: string | null;
}

export function CaseWorkbench({
  caseId,
  canOperate,
  canReviewMemory = false,
  customerTemplateId = null,
  initialTab = null,
  initialEvidenceId = null,
}: CaseWorkbenchProps) {
  const [data, setData] = useState<LoadedData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<CaseTab>(
    initialEvidenceId === null ? (initialTab ?? 'overview') : 'evidence',
  );
  const [requestedTab, setRequestedTab] = useState<CaseTab | null>(
    initialEvidenceId === null ? initialTab : 'evidence',
  );
  const [tabNotice, setTabNotice] = useState<string | null>(null);
  const [selectedEvidence, setSelectedEvidence] = useState<string | null>(initialEvidenceId);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [connection, setConnection] = useState<'connecting' | 'live' | 'polling' | 'closed' | 'error'>('connecting');
  const [cancelling, setCancelling] = useState(false);
  const [cancelMessage, setCancelMessage] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [verificationNotice, setVerificationNotice] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const pathname = usePathname();
  const tourProvider = useTourProvider();
  const [bindingTourCase, setBindingTourCase] = useState(false);
  const [tourBindingError, setTourBindingError] = useState<string | null>(null);
  const eventsRef = useRef<RunEvent[]>([]);
  const lastEventId = useRef(0);
  const sourceRef = useRef<EventSource | null>(null);
  const pollTimer = useRef<number | null>(null);
  const dataRef = useRef<LoadedData | null>(null);
  const skipNextTabReloadRef = useRef(
    initialTab !== null || initialEvidenceId !== null,
  );
  const lastTargetSelectionRef = useRef(0);
  const tourActive =
    tourProvider.tour !== null || tourProvider.restored !== null;

  useEffect(() => {
    const request = initialEvidenceId !== null ? 'evidence' : initialTab;
    if (request === null) {
      return;
    }
    setRequestedTab(request);
  }, [initialEvidenceId, initialTab]);

  useEffect(() => {
    if (initialEvidenceId !== null) {
      setSelectedEvidence(initialEvidenceId);
    }
  }, [initialEvidenceId]);

  useEffect(() => {
    tourProvider.reportScreenView({ screen: pathname, tab });
    return () => tourProvider.reportScreenView(null);
  }, [pathname, tab, tourActive, tourProvider.reportScreenView]);

  useEffect(() => {
    const selection = tourProvider.targetSelection;
    if (selection === null || selection.pathname !== pathname) {
      return;
    }
    if (selection.nonce === lastTargetSelectionRef.current) {
      return;
    }
    lastTargetSelectionRef.current = selection.nonce;
    if (selection.tab !== null) {
      setRequestedTab(selection.tab);
      if (selection.tab !== 'evidence') {
        setSelectedEvidence(null);
      }
    }
  }, [pathname, tourProvider.targetSelection]);

  const availableTabs = useMemo(
    () => availableCaseTabs(data, canOperate),
    [data, canOperate],
  );

  useEffect(() => {
    if (data === null) {
      return;
    }
    if (requestedTab === null) {
      setTab((current) => (availableTabs.has(current) ? current : 'overview'));
      return;
    }
    if (availableTabs.has(requestedTab)) {
      setTab(requestedTab);
      setTabNotice(null);
    } else {
      setTab('overview');
      setTabNotice(
        `The requested ${CASE_TAB_LABELS[requestedTab]} panel is not available for this case yet. Showing Overview instead.`,
      );
    }
    if (skipNextTabReloadRef.current) {
      skipNextTabReloadRef.current = false;
    } else {
      // An explicit tour transition must show freshly read workflow facts,
      // not the snapshot that was loaded before the panel became available.
      setReloadToken((value) => value + 1);
    }
    setRequestedTab(null);
  }, [availableTabs, data, requestedTab]);

  const mergeEvents = useCallback((incoming: readonly RunEvent[]) => {    const byId = new Map(eventsRef.current.map((event) => [event.id, event]));
    for (const event of incoming) {
      byId.set(event.id, event);
    }
    const merged = [...byId.values()].sort((left, right) => left.id - right.id).slice(-MAX_EVENTS);
    eventsRef.current = merged;
    lastEventId.current = merged.at(-1)?.id ?? 0;
    setEvents(merged);
  }, []);

  const load = useCallback(async (signal: AbortSignal) => {
    if (dataRef.current === null) {
      setLoading(true);
    }
    setError(null);
    try {
      const [caseResponse, proposalResponse, historyResponse, documentResponse, runResponse, verificationResponse, caseEvidenceResponse] =
        await Promise.all([
          fetch(`/api/v1/cases/${caseId}`, { cache: 'no-store', credentials: 'same-origin', signal }),
          fetch(`/api/v1/cases/${caseId}/proposals?limit=25`, { cache: 'no-store', credentials: 'same-origin', signal }),
          fetch(`/api/v1/cases/${caseId}/history?limit=25`, { cache: 'no-store', credentials: 'same-origin', signal }),
          fetch('/api/v1/documents?limit=100', { cache: 'no-store', credentials: 'same-origin', signal }),
          fetch(`/api/v1/cases/${caseId}/run`, { cache: 'no-store', credentials: 'same-origin', signal }),
          fetch(`/api/v1/cases/${caseId}/verification`, {
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          }),
          fetch(`/api/v1/cases/${caseId}/evidence?limit=50`, {
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          }),
        ]);
      if (!caseResponse.ok) {
        const problem = await readProblem(caseResponse);
        setError(problem.message ?? 'The case could not be loaded.');
        return;
      }
      const caseParsed = CaseDetailSchema.safeParse(await caseResponse.json());
      if (!caseParsed.success) {
        setError('The case response was not valid.');
        return;
      }
      const proposalsParsed = proposalResponse.ok
        ? ActionProposalListResponseSchema.safeParse(await proposalResponse.json())
        : null;
      const historyParsed = historyResponse.ok
        ? CaseHistoryResponseSchema.safeParse(await historyResponse.json())
        : null;
      const documentsParsed = documentResponse.ok
        ? DocumentListResponseSchema.safeParse(await documentResponse.json())
        : null;
      const runParsed =
        runResponse.ok ? RunDetailSchema.safeParse(await runResponse.json()) : null;
      const verificationParsed =
        verificationResponse.ok
          ? VerificationViewSchema.safeParse(await verificationResponse.json())
          : null;
      const caseEvidenceParsed =
        caseEvidenceResponse.ok
          ? EvidenceListResponseSchema.safeParse(await caseEvidenceResponse.json())
          : null;
      const verification = verificationParsed?.success ? verificationParsed.data : null;
      const proposals = proposalsParsed?.success ? proposalsParsed.data.items : [];
      const latest = proposals[0] ?? null;
      const evidenceIds = latest
        ? [...new Set(latest.revision.items.flatMap((item) => item.evidenceIds))]
        : [];
      const persistedEvidence = caseEvidenceParsed?.success ? caseEvidenceParsed.data.items : [];
      // Keep the proposal/action item evidence order stable for the workbench
      // previews, then append case-scoped evidence that no plan references yet
      // (for example an escalation investigation).
      const proposalEvidence = await fetchEvidence(evidenceIds);
      const proposalIds = new Set(proposalEvidence.map((entry) => entry.id));
      const evidenceById = new Map<string, Evidence>();
      for (const entry of [
        ...proposalEvidence,
        ...persistedEvidence.filter((entry) => !proposalIds.has(entry.id)),
      ]) {
        evidenceById.set(entry.id, entry);
      }
      const evidence = [...evidenceById.values()].slice(0, MAX_EVIDENCE * 3);
      const verificationEvidenceIds = verification
        ? [
            ...new Set([
              ...verification.evidenceIds,
              ...verification.findings.flatMap((finding) => finding.evidenceIds),
            ]),
          ]
        : [];
      const verificationEvidence = await fetchEvidence(verificationEvidenceIds);
      const loaded: LoadedData = {
        caseDetail: caseParsed.data,
        proposals,
        history: historyParsed?.success ? historyParsed.data.items : [],
        evidence,
        evidenceLinkedCount: evidenceById.size,
        documents: documentsParsed?.success
          ? documentsParsed.data.items.filter((document) => document.caseId === caseId)
          : [],
        run: runParsed?.success ? runParsed.data : null,
        verification,
        verificationEvidence,
      };
      dataRef.current = loaded;
      setData(loaded);
    } catch (caught) {
      if (!signal.aborted) {
        setError(
          caught instanceof Error && caught.name === 'AbortError'
            ? 'The case request was cancelled.'
            : 'The case could not reach the server.',
        );
      }
    } finally {
      if (!signal.aborted) {
        setLoading(false);
      }
    }
  }, [caseId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadToken]);

  const loadEventsPage = useCallback(async (after: number): Promise<RunEvent[]> => {
    const run = data?.run;
    if (!run) {
      return [];
    }
    const response = await fetch(
      `/api/v1/runs/${run.id}/events/page?after=${after}&limit=200`,
      { cache: 'no-store', credentials: 'same-origin' },
    );
    if (!response.ok) {
      return [];
    }
    const parsed = RunEventsPageSchema.safeParse(await response.json());
    return parsed.success ? [...parsed.data.items] : [];
  }, [data?.run]);

  useEffect(() => {
    const run = data?.run;
    eventsRef.current = [];
    lastEventId.current = 0;
    setEvents([]);
    if (!run) {
      setConnection('closed');
      return;
    }
    let stopped = false;
    setConnection('connecting');
    void (async () => {
      const initial = await loadEventsPage(0);
      if (stopped) {
        return;
      }
      mergeEvents(initial);
      if (['completed', 'failed', 'cancelled'].includes(run.status)) {
        setConnection('closed');
        return;
      }
      if (typeof window.EventSource !== 'function') {
        setConnection('polling');
        return;
      }
      const source = new EventSource(
        `/api/v1/runs/${run.id}/events?after=${lastEventId.current}`,
      );
      sourceRef.current = source;
      const handle = (event: MessageEvent<string>): void => {
        try {
          const parsed = JSON.parse(event.data) as Omit<RunEvent, 'id'>;
          const id = Number(event.lastEventId);
          if (!Number.isInteger(id) || id <= 0) {
            return;
          }
          mergeEvents([{ ...parsed, id } as RunEvent]);
          if (parsed.event === 'status' || parsed.event === 'final') {
            // Workflow transitions change evidence, proposal and wait facts;
            // reload the bounded read model instead of appending only events.
            setReloadToken((value) => value + 1);
          }
          if (parsed.event === 'final' || parsed.event === 'error') {
            source.close();
            setConnection('closed');
          }
        } catch {
          setConnection('error');
        }
      };
      for (const type of ['step', 'status', 'text_delta', 'final', 'error'] as const) {
        source.addEventListener(type, handle as EventListener);
      }
      source.onopen = () => {
        if (!stopped) {
          setConnection('live');
        }
      };
      source.onerror = () => {
        if (stopped) {
          return;
        }
        source.close();
        sourceRef.current = null;
        setConnection('polling');
      };
    })();
    return () => {
      stopped = true;
      sourceRef.current?.close();
      sourceRef.current = null;
      if (pollTimer.current !== null) {
        window.clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [data?.run, loadEventsPage, mergeEvents]);

  useEffect(() => {
    if (connection !== 'polling') {
      return;
    }
    pollTimer.current = window.setInterval(() => {
      void (async () => {
        const page = await loadEventsPage(lastEventId.current);
        mergeEvents(page);
      })();
    }, 3000);
    return () => {
      if (pollTimer.current !== null) {
        window.clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [connection, loadEventsPage, mergeEvents]);

  const cancelRun = useCallback(async () => {
    const run = data?.run;
    if (!run) {
      return;
    }
    setCancelling(true);
    setCancelMessage(null);
    try {
      const challenge = await fetch('/api/v1/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (!challenge.ok) {
        setCancelMessage('The cancellation security token could not be loaded.');
        return;
      }
      const token = (await challenge.json()) as { csrfToken?: unknown };
      const response = await fetch(`/api/v1/runs/${run.id}/cancel`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          ...(typeof token.csrfToken === 'string' ? { 'x-csrf-token': token.csrfToken } : {}),
        },
        body: JSON.stringify({ cause: 'operator_request' }),
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setCancelMessage(problem.message ?? 'Cancellation was rejected.');
        return;
      }
      setCancelMessage('Cancellation recorded. Unresolved effects remain visible until reconciled.');
      const runResponse = await fetch(`/api/v1/cases/${caseId}/run`, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (runResponse.ok) {
        const parsed = RunDetailSchema.safeParse(await runResponse.json());
        if (parsed.success) {
          setData((current) => (current ? { ...current, run: parsed.data } : current));
        }
      }
    } catch {
      setCancelMessage('Cancellation could not reach the server.');
    } finally {
      setCancelling(false);
    }
  }, [caseId, data?.run]);

  const refreshAfterAction = useCallback((message: string) => {
    setActionNotice(message);
    setReloadToken((value) => value + 1);
  }, []);

  const refreshAfterVerification = useCallback((message: string) => {
    setVerificationNotice(message);
    setReloadToken((value) => value + 1);
  }, []);

  useEffect(() => {
    if (tab !== 'verification') {
      setVerificationNotice(null);
    }
  }, [tab]);

  if (loading) {
    return <Feedback variant="loading" title="Loading case" testId="case-loading" />;
  }
  if (error !== null || data === null) {
    return (
      <Feedback variant="error" title="Case unavailable" testId="case-error">
        {error ?? 'The case could not be loaded.'}
      </Feedback>
    );
  }

  const latest = data.proposals[0] ?? null;
  const calculation = calculationFrom(data.evidence);
  const recommendation = recommendationFrom(data.evidence);
  const reconciliation = reconciliationReportFrom(data.evidence);
  const recommendedOptionId = recommendedOptionFrom(recommendation);
  const waitPrompt =
    data.run?.waitReason?.kind === 'human_input' ? data.run.waitReason.prompt : null;
  const verification = data.verification;
  const customerModel = customerModelFrom(data.evidence);
  const isCustomer = isCustomerCase(data);
  const hasDependencyLinks = data.caseDetail.entityRefs.some(
    (ref) => ref.system === 'nexus' && ref.type.startsWith('dependency_'),
  );
  const tabs = [
    ...(isCustomer
      ? [
          {
            key: 'overview',
            label: 'Request',
            panel: (
              <CustomerContext
                caseDetail={data.caseDetail}
                model={customerModel}
                run={data.run}
                prompt={waitPrompt}
              />
            ),
          },
          {
            key: 'resolution',
            label: 'Resolution',
            panel: <Resolution investigation={customerModel.investigation} />,
          },
          {
            key: 'communication',
            label: 'Communication',
            panel: (
              <ResponseDraft model={customerModel} proposal={latest} run={data.run} />
            ),
          },
          {
            key: 'links',
            label: 'Links',
            panel: (
              <LinkedCases caseDetail={data.caseDetail} model={customerModel} run={data.run} />
            ),
          },
        ]
      : [
          {
            key: 'overview',
            label: 'Overview',
            panel: (
              <Overview
                caseDetail={data.caseDetail}
                proposal={latest}
                calculation={calculation}
                recommendation={recommendation}
                recommendedOptionId={recommendedOptionId}
                run={data.run}
                documents={data.documents}
                evidenceCount={data.evidence.length}
                evidenceLinkedCount={data.evidenceLinkedCount}
              />
            ),
          },
          {
            key: 'alternatives',
            label: 'Alternatives',
            panel: (
              <Alternatives
                calculation={calculation}
                recommendedOptionId={recommendedOptionId}
              />
            ),
          },
          ...(reconciliation
            ? [
                {
                  key: 'reconciliation',
                  label: 'Reconciliation',
                  panel: (
                    <Discrepancies
                      evidence={data.evidence}
                      documents={data.documents}
                      proposalId={latest?.proposal.id ?? null}
                    />
                  ),
                },
              ]
            : []),
          ...(hasDependencyLinks
            ? [
                {
                  key: 'links',
                  label: 'Links',
                  panel: (
                    <LinkedCases
                      caseDetail={data.caseDetail}
                      model={customerModel}
                      run={data.run}
                    />
                  ),
                },
              ]
            : []),
        ]),
    {
      key: 'evidence',
      label: 'Evidence',
      panel: (
        <EvidencePanel
          evidence={data.evidence}
          documents={data.documents}
          selectedId={selectedEvidence}
          onSelect={setSelectedEvidence}
        />
      ),
    },
    ...(verification
      ? [
          {
            key: 'verification',
            label: 'Verification',
            panel: (
              <div className="nexus-stack">
                {verificationNotice ? (
                  <Feedback
                    variant="notice"
                    title="Resolution recorded"
                    testId="verification-notice"
                  >
                    {verificationNotice}
                  </Feedback>
                ) : null}
                <VerificationPanel
                  caseId={caseId}
                  verification={verification}
                  evidence={data.verificationEvidence}
                  canOperate={canOperate}
                  awaitingHumanInput={waitPrompt !== null}
                  onSubmitted={refreshAfterVerification}
                />
              </div>
            ),
          },
        ]
      : []),
    ...(data.caseDetail.status === 'resolved' ||
    data.caseDetail.status === 'escalated' ||
    data.caseDetail.status === 'cancelled'
      ? [
          {
            key: 'memory',
            label: 'Memory',
            panel: (
              <MemoryReview
                caseId={caseId}
                caseStatus={data.caseDetail.status}
                canReview={canReviewMemory}
              />
            ),
          },
        ]
      : []),
    { key: 'history', label: 'History', panel: <History history={data.history} run={data.run} proposalId={latest?.proposal.id ?? null} revisionId={latest?.revision.id ?? null} /> },
    {
      key: 'trace',
      label: 'Run trace',
      panel: (
        <RunTrace
          run={data.run}
          events={events}
          connection={connection}
          cancelling={cancelling}
          cancelMessage={cancelMessage}
          modelCost={modelCostFrom(recommendation)}
          canCancel={canOperate}
          onCancel={() => {
            void cancelRun();
          }}
        />
      ),
    },
    ...(canOperate
      ? [
          {
            key: 'actions',
            label: 'Actions',
            panel: (
              <div className="nexus-stack" data-testid="case-actions">
                {actionNotice ? (
                  <Feedback variant="notice" title="Control recorded" testId="action-notice">
                    {actionNotice}
                  </Feedback>
                ) : null}
                {waitPrompt ? (
                  <div {...tourAnchorProps('case.input')}>
                    {isCustomer ? (
                      <CustomerRequestIntake
                        caseId={caseId}
                        prompt={waitPrompt}
                        templateId={customerTemplateId}
                        initialMessage={data.caseDetail.sourceContent ?? null}
                        onSubmitted={refreshAfterAction}
                      />
                    ) : (
                      <InputForm
                        caseId={caseId}
                        prompt={waitPrompt}
                        onSubmitted={refreshAfterAction}
                      />
                    )}
                  </div>
                ) : null}
                {latest ? (
                  <div {...tourAnchorProps('case.actions.revision')}>
                    <ProposalEditor
                      key={latest.revision.id}
                      detail={latest}
                      onChanged={(_detail, message) => refreshAfterAction(message)}
                      onConflict={refreshAfterAction}
                    />
                  </div>
                ) : (
                  <div {...tourAnchorProps('case.actions.revision')}>
                    <Feedback variant="empty" title="No editable proposal">
                      This case has no current proposal. Edit, clarification and reanalysis require an
                      existing revision.
                    </Feedback>
                  </div>
                )}
                <NoActionControl
                  caseId={caseId}
                  caseStatus={data.caseDetail.status}
                  onChanged={refreshAfterAction}
                />
              </div>
            ),
          },
        ]
      : []),
  ];

  return (
    <div className="nexus-stack" data-testid="case-workbench">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">
            <Link href="/cases">Cases</Link> / {data.caseDetail.id.slice(0, 8)}…
          </p>
          <h1>{data.caseDetail.title}</h1>
          <p className="nexus-lede">
            Verified facts come from the deterministic calculation and persisted evidence. Model text
            is labeled interpretation; missing data stays unresolved.
          </p>
        </div>
        <div className="nexus-inline-status">
          <StatusBadge tone={caseTone(data.caseDetail.status)}>{data.caseDetail.status}</StatusBadge>
          {!canOperate ? <StatusBadge tone="neutral">Viewer read-only</StatusBadge> : null}
          {canOperate ? (
            <AssistantPanel
              calculation={calculation}
              canOperate={canOperate}
              caseId={caseId}
              caseTitle={data.caseDetail.title}
              onClarificationSubmitted={refreshAfterAction}
              onOpenChange={tourProvider.reportAssistantOpen}
              proposal={latest}
              reconciliation={reconciliation?.report ?? null}
              run={data.run}
            />
          ) : null}
        </div>
      </div>
      {tabNotice !== null ? (
        <Feedback
          variant="notice"
          title="Requested panel unavailable"
          testId="case-tab-notice"
        >
          {tabNotice}
        </Feedback>
      ) : null}
      {isCustomer &&
      tourProvider.tour !== null &&
      tourProvider.tour.tourId === 'customer-5m' &&
      tourProvider.tour.bindings.caseId === null ? (
        <Feedback
          variant="notice"
          title="Continue the customer tour with this case"
          testId="tour-bind-customer"
        >
          <p>
            This workbench is a validated customer-v1 case in the active sandbox. Bind it
            explicitly to the customer tour; the tour never creates or changes the claim.
          </p>
          <button
            className="nexus-button nexus-button--primary"
            data-testid="tour-use-case"
            disabled={bindingTourCase}
            onClick={() => {
              setBindingTourCase(true);
              setTourBindingError(null);
              void tourProvider
                .confirmCustomerCase(caseId, customerTemplateId)
                .then((result) => {
                  if (result !== null && result.kind !== 'bound') {
                    setTourBindingError(result.reason);
                  }
                })
                .catch(() => {
                  setTourBindingError('The case could not be bound to the tour.');
                })
                .finally(() => setBindingTourCase(false));
            }}
            type="button"
          >
            {bindingTourCase ? 'Binding…' : 'Use this case for the tour'}
          </button>
          {tourBindingError !== null ? (
            <p className="nexus-error-text" role="alert">
              {tourBindingError}
            </p>
          ) : null}
        </Feedback>
      ) : null}
      <div {...tourAnchorProps('case.tab', tab)}>
        <Tabs
          tabs={tabs}
          activeKey={tab}
          onChange={(key) => {
            const parsed = CaseTabSchema.safeParse(key);
            if (parsed.success) {
              setTab(parsed.data);
              setTabNotice(null);
            }
          }}
          label="Case detail"
          testId="case-tabs"
        />
      </div>
    </div>
  );
}
