import type {
  AssistantCaseSearchArgs,
  AssistantCaseSearchItem,
  AssistantCitation,
  AssistantConversationDetail,
  AssistantEvidenceArgs,
  AssistantEvidenceItem,
  AssistantMemoryArgs,
  AssistantMemoryItem,
  AssistantMode,
  AssistantRun,
  AssistantRunCreateRequest,
  AssistantRunEvent,
  AssistantRunStatus,
  Cost,
  ExecutionContext,
} from '@nexus/contracts';
import type { AdmittedOperationRecord } from '../admission/operations.js';

export interface AssistantCaseContext {
  readonly caseId: string;
  readonly title: string;
  readonly summary: string | null;
  readonly status: string;
  readonly version: number;
  readonly terminalReason: string | null;
  readonly verifiedDiscrepancyMinor: string | null;
  readonly discrepancyEvidenceId: string | null;
}

export interface AssistantToolOutcome {
  readonly toolName: 'cases.search' | 'evidence.get' | 'memory.get_approved';
  readonly ok: boolean;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly stable: unknown;
}

export interface AssistantEventDraft {
  readonly event: 'status' | 'tool' | 'text_delta' | 'final' | 'error';
  readonly data: Record<string, unknown>;
}

/** A claimed run plus the immutable pin copied from its admission. */
export interface AssistantRunClaim {
  readonly run: AssistantRun;
  readonly executionContext: ExecutionContext | null;
}

export interface AssistantStore {
  getActiveSandbox(): Promise<string | null>;
  getCaseContext(
    sandboxId: string,
    caseId: string,
  ): Promise<AssistantCaseContext | null>;
  findAdmission(
    sandboxId: string,
    admissionId: string,
  ): Promise<AdmittedOperationRecord | null>;
  createRun(input: {
    readonly sandboxId: string;
    readonly conversationId: string | null;
    readonly caseId: string | null;
    readonly question: string;
    readonly mode: AssistantMode;
    readonly admissionId: string | null;
    readonly executionContext: ExecutionContext | null;
    readonly configRevision: string;
    readonly maxMicrousd: string;
    readonly runId: string;
    readonly idempotencyKey: string;
  }): Promise<AssistantRun>;
  findRunByIdempotencyKey(
    sandboxId: string,
    idempotencyKey: string,
  ): Promise<AssistantRun | null>;
  getRun(sandboxId: string, runId: string): Promise<AssistantRun | null>;
  getConversation(
    sandboxId: string,
    conversationId: string,
  ): Promise<AssistantConversationDetail | null>;
  listEvents(input: {
    readonly sandboxId: string;
    readonly runId: string;
    readonly after: number;
    readonly limit: number;
  }): Promise<AssistantRunEvent[]>;
  cancelRun(
    sandboxId: string,
    runId: string,
  ): Promise<
    | { readonly ok: true; readonly run: AssistantRun }
    | { readonly ok: false; readonly conflict: 'NOT_FOUND' | 'TERMINAL' }
  >;
  claimNextRun(): Promise<AssistantRunClaim | null>;
  ensureBudgetAccount(run: AssistantRun): Promise<string>;
  appendEvents(
    sandboxId: string,
    runId: string,
    events: readonly AssistantEventDraft[],
  ): Promise<void>;
  finishRun(input: {
    readonly sandboxId: string;
    readonly runId: string;
    readonly answer: string;
    readonly citations: readonly AssistantCitation[];
    readonly cost: Cost | null;
    readonly events: readonly AssistantEventDraft[];
  }): Promise<AssistantRun>;
  failRun(input: {
    readonly sandboxId: string;
    readonly runId: string;
    readonly errorCode: string;
    readonly message: string;
  }): Promise<AssistantRun>;
  searchCases(
    sandboxId: string,
    args: AssistantCaseSearchArgs,
  ): Promise<AssistantCaseSearchItem[]>;
  getEvidence(
    sandboxId: string,
    args: AssistantEvidenceArgs,
  ): Promise<AssistantEvidenceItem | null>;
  searchApprovedMemory(
    sandboxId: string,
    args: AssistantMemoryArgs,
  ): Promise<AssistantMemoryItem[]>;
}

export type AssistantRunSeed = AssistantRunCreateRequest;
export type AssistantRunState = AssistantRunStatus;
