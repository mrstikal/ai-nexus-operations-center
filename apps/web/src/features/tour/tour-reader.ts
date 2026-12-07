import {
  ActionProposalListResponseSchema,
  ActionProposalProgressSchema,
  CaseDetailSchema,
  DemoCatalogResponseSchema,
  DocumentExtractionViewSchema,
  DocumentVersionSchema,
  EvidenceListResponseSchema,
  RunDetailSchema,
  SandboxSummarySchema,
  type ActionProposalProgress,
  type CaseDetail,
  type DemoCatalogResponse,
  type DemoTourStep,
  type RunDetail,
  type SandboxSummary,
} from '@nexus/contracts';
import { applyProposalDiscovery, discoverTourProposal, type TerminalProposalDiagnostic, type TourCatalogView, type TourProposalPage } from '@tour/tour-bindings';
import type { DemoTourBindings, DemoTourState } from '@tour/tour-storage';
import {
  emptyTourSnapshot,
  type TourCustomerInputEvidence,
  type TourDocumentCorrectionEvidence,
  type TourFact,
  type TourSnapshot,
} from '@tour/tour-conditions';

/**
 * Endpoint-specific readers for tour observation. Every request is a bounded
 * same-origin GET with no-store caching and a 5 s timeout; failures are
 * explicit so an absent fact is never treated as a false condition.
 */

const REQUEST_TIMEOUT_MS = 5000;
const EVIDENCE_LIMIT = 50;
const PROPOSAL_LIMIT = 50;

export type TourRead<T> =
  | { readonly ok: true; readonly value: T | null }
  | { readonly ok: false; readonly status: number | null };

export interface TourReader {
  readonly readSandbox: (signal?: AbortSignal) => Promise<TourRead<SandboxSummary>>;
  readonly readCatalog: (signal?: AbortSignal) => Promise<TourRead<DemoCatalogResponse>>;
  readonly readCase: (
    caseId: string,
    signal?: AbortSignal,
  ) => Promise<TourRead<CaseDetail>>;
  readonly readRun: (
    caseId: string,
    signal?: AbortSignal,
  ) => Promise<TourRead<RunDetail>>;
  readonly readProposalProgress: (
    proposalId: string,
    signal?: AbortSignal,
  ) => Promise<TourRead<ActionProposalProgress>>;
  readonly readDocument: (
    documentId: string,
    signal?: AbortSignal,
  ) => Promise<TourRead<TourDocumentCorrectionEvidence>>;
  readonly readInputEvidence: (
    caseId: string,
    signal?: AbortSignal,
  ) => Promise<TourRead<TourCustomerInputEvidence>>;
  readonly listCaseProposals: (
    caseId: string,
    cursor: string | null,
    signal?: AbortSignal,
  ) => Promise<TourProposalPage | null>;
}

interface JsonResponse {
  readonly ok: boolean;
  readonly status: number;
  json: () => Promise<unknown>;
}

export interface TourReaderOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}
export function createTourReader(options: TourReaderOptions = {}): TourReader {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  async function request(
    path: string,
    signal?: AbortSignal,
  ): Promise<JsonResponse | null> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      return (await fetchImpl(path, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: combined,
      })) as JsonResponse;
    } catch {
      return null;
    }
  }

  async function readJson<T>(
    path: string,
    schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } },
    signal?: AbortSignal,
    allowNotFound = false,
  ): Promise<TourRead<T>> {
    const response = await request(path, signal);
    if (response === null) {
      return { ok: false, status: null };
    }
    if (allowNotFound && response.status === 404) {
      return { ok: true, value: null };
    }
    if (!response.ok) {
      return { ok: false, status: response.status };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { ok: false, status: response.status };
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return { ok: false, status: response.status };
    }
    return { ok: true, value: parsed.data };
  }

  return {
    readSandbox: (signal?: AbortSignal) =>
      readJson('/api/v1/sandbox', SandboxSummarySchema, signal),

    readCatalog: (signal?: AbortSignal) =>
      readJson('/api/v1/demo/scenarios', DemoCatalogResponseSchema, signal),

    readCase: (caseId: string, signal?: AbortSignal) =>
      readJson(`/api/v1/cases/${caseId}`, CaseDetailSchema, signal),

    readRun: (caseId: string, signal?: AbortSignal) =>
      readJson(`/api/v1/cases/${caseId}/run`, RunDetailSchema, signal, true),

    readProposalProgress: (proposalId: string, signal?: AbortSignal) =>
      readJson(
        `/api/v1/proposals/${proposalId}/progress`,
        ActionProposalProgressSchema,
        signal,
      ),

    readDocument: async (documentId: string, signal?: AbortSignal) => {
      const detail = await readJson(
        `/api/v1/documents/${documentId}`,
        DocumentVersionSchema,
        signal,
      );
      if (!detail.ok || detail.value === null) {
        return detail.ok ? { ok: true, value: null } : detail;
      }
      const extraction = await readJson(
        `/api/v1/documents/${documentId}/extraction`,
        DocumentExtractionViewSchema,
        signal,
        true,
      );
      if (!extraction.ok || extraction.value === null) {
        return extraction.ok ? { ok: true, value: null } : extraction;
      }
      const latest = extraction.value.latest;
      const invoice = latest.fields.find((field) => field.field === 'invoice_number');
      return {
        ok: true,
        value: {
          documentId: detail.value.documentId,
          caseId: detail.value.caseId ?? '',
          versionId: detail.value.id,
          extractedDocumentId: latest.documentId,
          extractedVersionId: latest.documentVersionId,
          authoredByKind: latest.authoredByKind,
          revisionStatus: latest.revisionStatus,
          invoiceNumber: invoice?.value ?? null,
          reviewRequired: latest.reviewRequired,
        },
      };
    },

    readInputEvidence: async (caseId: string, signal?: AbortSignal) => {
      const result = await readJson(
        `/api/v1/cases/${caseId}/evidence?limit=${EVIDENCE_LIMIT}`,
        EvidenceListResponseSchema,
        signal,
      );
      if (!result.ok || result.value === null) {
        return result.ok ? { ok: true, value: null } : result;
      }
      for (const entry of result.value.items) {
        if (entry.kind !== 'human_input' || entry.caseId !== caseId) {
          continue;
        }
        const facts = entry.capturedFacts;
        if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
          continue;
        }
        const record = facts as Record<string, unknown>;
        if (
          record['artifact'] !== 'supply_human_input' ||
          typeof record['runId'] !== 'string'
        ) {
          continue;
        }
        const fields = record['fields'];
        if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
          continue;
        }
        return {
          ok: true,
          value: {
            caseId,
            runId: record['runId'],
            artifact: 'supply_human_input',
            fields: fields as Record<string, unknown>,
          },
        };
      }
      return { ok: true, value: null };
    },

    listCaseProposals: async (
      caseId: string,
      cursor: string | null,
      signal?: AbortSignal,
    ) => {
      const query = new URLSearchParams({ limit: String(PROPOSAL_LIMIT) });
      if (cursor !== null) {
        query.set('cursor', cursor);
      }
      const result = await readJson(
        `/api/v1/cases/${caseId}/proposals?${query.toString()}`,
        ActionProposalListResponseSchema,
        signal,
      );
      if (!result.ok || result.value === null) {
        return null;
      }
      return result.value;
    },
  };
}

export type TourReadKind =
  | 'sandbox'
  | 'catalog'
  | 'case'
  | 'run'
  | 'proposal'
  | 'document'
  | 'input';

/** Minimal fact set for one cycle; sandbox is always checked first. */
export function planTourReads(
  step: DemoTourStep,
  state: DemoTourState,
): readonly TourReadKind[] {
  const kinds = new Set<TourReadKind>(['sandbox']);
  const bindings = state.bindings;
  const completion = step.completion;
  if (
    completion.kind === 'launch_recorded' ||
    step.target.screen === 'demo.catalog' ||
    (bindings.caseId === null && completion.kind !== 'manual')
  ) {
    kinds.add('catalog');
  }
  const needsCase =
    bindings.caseId !== null ||
    step.target.screen === 'case' ||
    step.target.screen === 'approvals.proposal' ||
    step.target.screen === 'approvals.queue' ||
    completion.kind === 'case_status' ||
    completion.kind === 'customer_case_bound' ||
    step.appliesWhen?.kind === 'link_present';
  if (needsCase) {
    kinds.add('case');
  }
  const needsProposal =
    completion.kind === 'proposal_status' ||
    completion.kind === 'role_filled' ||
    completion.kind === 'execution_recorded' ||
    step.approvalRoleSource !== undefined ||
    step.target.screen === 'approvals.proposal';
  if (needsProposal) {
    kinds.add('proposal');
  }
  if (
    bindings.caseId !== null &&
    (completion.kind === 'run_status' ||
      completion.kind === 'proposal_status' ||
      completion.kind === 'role_filled' ||
      completion.kind === 'execution_recorded' ||
      completion.kind === 'human_input_recorded' ||
      needsProposal)
  ) {
    kinds.add('run');
  }
  if (
    step.target.screen === 'document' ||
    (completion.kind === 'human_input_recorded' &&
      completion.source === 'document_correction')
  ) {
    kinds.add('document');
  }
  if (
    completion.kind === 'human_input_recorded' &&
    completion.source === 'case_input'
  ) {
    kinds.add('input');
  }
  return [...kinds];
}

export interface LoadedTourSnapshot {
  readonly snapshot: TourSnapshot;
  readonly sandboxChanged: boolean;
  readonly bindings: DemoTourBindings;
  /** True when any read returned 401 so the caller can suspend the poller. */
  readonly loginRequired: boolean;
  /** Per-fact HTTP statuses for 401/403/404 handling by the caller. */
  readonly failedStatuses: ReadonlyArray<{
    readonly fact: TourFact;
    readonly status: number | null;
  }>;
}

/**
 * Run one bounded observation cycle. Sandbox identity is checked before any
 * bound-record read; a confirmed change returns immediately without touching
 * other resources.
 */
export async function loadTourSnapshot(input: {
  readonly step: DemoTourStep;
  readonly state: DemoTourState;
  readonly reader: TourReader;
  readonly now: string;
  readonly consecutiveFailures?: number;
  /** Facts needed by the progress summary beyond this step's own read plan. */
  readonly progressFacts?: readonly TourFact[];
  readonly signal?: AbortSignal;
}): Promise<LoadedTourSnapshot> {
  const { step, state, reader, now } = input;
  const failedFacts: TourFact[] = [];
  const failedStatuses: Array<{ fact: TourFact; status: number | null }> = [];
  const kinds = new Set(planTourReads(step, state));
  for (const fact of input.progressFacts ?? []) {
    if (fact === 'sandbox' || fact === 'links' || fact === 'catalog') {
      if (fact === 'catalog') {
        kinds.add('catalog');
      } else if (fact === 'links') {
        kinds.add('case');
      }
      continue;
    }
    kinds.add(fact);
  }
  let bindings = state.bindings;

  const sandbox = await reader.readSandbox(input.signal);
  if (!sandbox.ok || sandbox.value === null) {
    failedFacts.push('sandbox');
    failedStatuses.push({
      fact: 'sandbox',
      status: sandbox.ok ? null : sandbox.status,
    });
    return {
      snapshot: {
        ...emptyTourSnapshot({ sandboxId: null, observedAt: now }),
        failedFacts,
        consecutiveFailures: input.consecutiveFailures ?? 0,
      },
      sandboxChanged: false,
      bindings,
      loginRequired: failedStatuses.some((entry) => entry.status === 401),
      failedStatuses,
    };
  }
  if (sandbox.value.id !== state.sandboxId) {
    return {
      snapshot: {
        ...emptyTourSnapshot({ sandboxId: sandbox.value.id, observedAt: now }),
        consecutiveFailures: input.consecutiveFailures ?? 0,
      },
      sandboxChanged: true,
      bindings,
      loginRequired: false,
      failedStatuses: [],
    };
  }

  const catalogPromise = kinds.has('catalog')
    ? reader.readCatalog(input.signal)
    : Promise.resolve(null);
  const casePromise =
    kinds.has('case') && bindings.caseId !== null
      ? reader.readCase(bindings.caseId, input.signal)
      : Promise.resolve(null);
  const runPromise =
    kinds.has('run') && bindings.caseId !== null
      ? reader.readRun(bindings.caseId, input.signal)
      : Promise.resolve(null);
  const documentPromise =
    kinds.has('document') && bindings.documentId !== null
      ? reader.readDocument(bindings.documentId, input.signal)
      : Promise.resolve(null);
  const inputPromise =
    kinds.has('input') && bindings.caseId !== null
      ? reader.readInputEvidence(bindings.caseId, input.signal)
      : Promise.resolve(null);

  const [catalog, caseResult, runResult, document, customerInput] =
    await Promise.all([
      catalogPromise,
      casePromise,
      runPromise,
      documentPromise,
      inputPromise,
    ]);

  let catalogView: TourCatalogView | null = null;
  if (catalog !== null) {
    if (catalog.ok && catalog.value !== null) {
      catalogView = catalog.value;
    } else {
      failedFacts.push('catalog');
      failedStatuses.push({ fact: 'catalog', status: catalog.ok ? null : catalog.status });
    }
  }
  let caseDetail: CaseDetail | null = null;
  if (caseResult !== null) {
    if (caseResult.ok) {
      caseDetail = caseResult.value;
    } else {
      failedFacts.push('case');
      failedStatuses.push({ fact: 'case', status: caseResult.status });
    }
  }
  let run: RunDetail | null = null;
  if (runResult !== null) {
    if (runResult.ok) {
      run = runResult.value;
    } else {
      failedFacts.push('run');
      failedStatuses.push({ fact: 'run', status: runResult.status });
    }
  }
  if (document !== null && !document.ok) {
    failedFacts.push('document');
    failedStatuses.push({ fact: 'document', status: document.status });
  }
  if (customerInput !== null && !customerInput.ok) {
    failedFacts.push('input');
    failedStatuses.push({ fact: 'input', status: customerInput.status });
  }

  let progress: ActionProposalProgress | null = null;
  let terminalProposal: TerminalProposalDiagnostic | null;
  let boundTerminal: TerminalProposalDiagnostic | null = null;
  const needsProposalRead = kinds.has('proposal');
  if (needsProposalRead && bindings.proposalId !== null) {
    const result = await reader.readProposalProgress(
      bindings.proposalId,
      input.signal,
    );
    if (result.ok) {
      const candidate = result.value;
      if (
        candidate !== null &&
        bindings.caseId !== null &&
        candidate.detail.proposal.caseId !== bindings.caseId
      ) {
        // A stored proposal may only describe the bound case. Drop an
        // inconsistent derived identity and rediscover from the case itself.
        bindings = { ...bindings, proposalId: null, actionRevisionId: null };
      } else {
        progress = candidate;
        const status = progress?.detail.proposal.status;
        if (
          progress !== null &&
          (status === 'rejected' || status === 'superseded' || status === 'expired')
        ) {
          boundTerminal = {
            proposalId: progress.detail.proposal.id,
            actionRevisionId: progress.detail.revision.id,
            planHash: progress.detail.revision.planHash,
            status,
          };
          bindings = { ...bindings, proposalId: null, actionRevisionId: null };
        } else if (
          progress !== null &&
          progress.detail.proposal.id === bindings.proposalId &&
          progress.detail.revision.id !== bindings.actionRevisionId
        ) {
          // A replaced current revision must never keep the old identity.
          bindings = {
            ...bindings,
            actionRevisionId: progress.detail.revision.id,
          };
        }
      }
    } else {
      failedFacts.push('proposal');
      failedStatuses.push({ fact: 'proposal', status: result.status });
    }
  }
  if (
    needsProposalRead &&
    bindings.proposalId === null &&
    bindings.caseId !== null
  ) {
    const approvalWait =
      run?.waitReason?.kind === 'approval'
        ? {
            proposalId: run.waitReason.proposalId,
            actionRevisionId: run.waitReason.actionRevisionId,
          }
        : null;
    const discovery = await discoverTourProposal({
      caseId: bindings.caseId,
      sandboxId: state.sandboxId,
      approvalWait,
      reader: {
        listCaseProposals: (caseId, cursor) =>
          reader.listCaseProposals(caseId, cursor, input.signal),
      },
    });
    if (discovery.failed) {
      failedFacts.push('proposal');
      failedStatuses.push({ fact: 'proposal', status: null });
      // The bound proposal is already proven terminal; a failed replacement
      // search keeps that honest diagnostic until a later read can verify it.
      terminalProposal = boundTerminal;
    } else if (discovery.incomplete) {
      failedFacts.push('proposal');
      failedStatuses.push({ fact: 'proposal', status: null });
      terminalProposal = null;
    } else if (discovery.active !== null) {
      bindings = applyProposalDiscovery(bindings, discovery);
      const result = await reader.readProposalProgress(
        discovery.active.proposal.id,
        input.signal,
      );
      if (result.ok) {
        progress = result.value;
      } else {
        failedFacts.push('proposal');
        failedStatuses.push({ fact: 'proposal', status: result.status });
      }
      terminalProposal = null;
    } else {
      terminalProposal = discovery.terminal ?? boundTerminal;
    }
  } else {
    terminalProposal = boundTerminal;
  }

  const snapshot: TourSnapshot = {
    sandboxId: state.sandboxId,
    catalog: catalogView,
    caseDetail,
    run,
    proposal: progress,
    document: document !== null && document.ok ? document.value : null,
    customerInput: customerInput !== null && customerInput.ok ? customerInput.value : null,
    linksPresent:
      caseDetail !== null &&
      caseDetail.entityRefs.some(
        (ref) => ref.system === 'nexus' && ref.type.startsWith('dependency_'),
      ),
    terminalProposal,
    failedFacts,
    failedStatuses,
    consecutiveFailures: input.consecutiveFailures ?? 0,
    observedAt: now,
  };

  return {
    snapshot,
    sandboxChanged: false,
    bindings,
    loginRequired: failedStatuses.some((entry) => entry.status === 401),
    failedStatuses,
  };
}
