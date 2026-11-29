import {
  VerificationDisagreementRequestSchema,
  VerificationDisagreementResponseSchema,
  VerificationReviewArtifactSchema,
  VerificationViewSchema,
  type Actor,
  type VerificationDisagreementRequest,
  type VerificationDisagreementResponse,
  type VerificationDisputeKind,
  type VerificationResolution,
  type VerificationView,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';

export type VerificationControlErrorCode =
  | 'INVALID_REQUEST'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'IDEMPOTENCY_MISMATCH'
  | 'DEPENDENCY_UNAVAILABLE';

export class VerificationControlError extends Error {
  constructor(
    readonly code: VerificationControlErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VerificationControlError';
  }
}

const SAFETY_CODES = new Set([
  'INVALID_RECOMMENDATION',
  'UNKNOWN_OPTION',
  'INFEASIBLE_OPTION_SELECTED',
  'INCOMPLETE_OPTION_SELECTION',
  'MISSING_CLAIM_TARGET',
  'UNSUPPORTED_CLAIM_KIND',
  'CLAIM_VALUE_MISMATCH',
  'UNKNOWN_SHORTAGE',
  'MISSING_OPTION_SELECTION',
  'MISSING_CITATION_EVIDENCE',
  'WRONG_EVIDENCE_KIND',
  'STALE_CALCULATION_EVIDENCE',
  'FORGED_EVIDENCE',
  'IDENTITY_MISMATCH',
  'ARITHMETIC_MISMATCH',
  'AUTHORIZATION',
  'POLICY',
  'PERMISSION',
  'BUDGET',
  'STALE_EVIDENCE',
]);

const SAFETY_PATTERN =
  /identity|arithmetic|authoriz|policy|permission|budget|stale|forged|missing|unsupported|mismatch|infeasible|unknown/i;

export function classifyDispute(input: {
  readonly verdict: 'supported' | 'disputed' | 'insufficient' | null;
  readonly findings: readonly { readonly code: string }[];
}): VerificationDisputeKind {
  if (input.verdict !== 'disputed') {
    return 'insufficient_evidence';
  }
  const safety = input.findings.some(
    (finding) =>
      SAFETY_CODES.has(finding.code) || SAFETY_PATTERN.test(finding.code),
  );
  return safety ? 'safety' : 'interpretive';
}

export interface DisagreementResolution {
  readonly accepted: boolean;
  readonly action: VerificationResolution;
  readonly disputeKind: VerificationDisputeKind;
  readonly invalidateAnalysis: boolean;
  readonly reanalyse: boolean;
  readonly proceed: boolean;
  readonly approvesPlan: false;
  readonly code: string | null;
}

/**
 * A human may acknowledge only a non-safety interpretive dispute. Identity,
 * arithmetic, authorization, policy, permission, budget and stale/forged
 * evidence findings stay blocking; insufficient evidence always requires a
 * correction or a new analysis. No disagreement resolution approves a plan.
 */
export function resolveDisagreement(input: {
  readonly verdict: 'supported' | 'disputed' | 'insufficient' | null;
  readonly findings: readonly { readonly code: string }[];
  readonly request: Pick<VerificationDisagreementRequest, 'resolution'>;
}): DisagreementResolution {
  const disputeKind = classifyDispute(input);
  if (input.verdict === 'supported') {
    return {
      accepted: false,
      action: input.request.resolution,
      disputeKind,
      invalidateAnalysis: false,
      reanalyse: false,
      proceed: false,
      approvesPlan: false,
      code: 'REVIEW_ALREADY_SUPPORTED',
    };
  }
  if (input.request.resolution === 'acknowledge') {
    if (disputeKind !== 'interpretive') {
      return {
        accepted: false,
        action: input.request.resolution,
        disputeKind,
        invalidateAnalysis: false,
        reanalyse: false,
        proceed: false,
        approvesPlan: false,
        code: 'OVERRIDE_FORBIDDEN',
      };
    }
    return {
      accepted: true,
      action: 'acknowledge',
      disputeKind,
      invalidateAnalysis: false,
      reanalyse: false,
      proceed: true,
      approvesPlan: false,
      code: null,
    };
  }
  return {
    accepted: true,
    action: input.request.resolution,
    disputeKind,
    invalidateAnalysis: true,
    reanalyse: true,
    proceed: false,
    approvesPlan: false,
    code: null,
  };
}

export interface VerificationRunSnapshot {
  readonly runId: string;
  readonly status: string;
}

export interface VerificationArtifact {
  readonly id: string;
  readonly capturedFacts: Record<string, unknown>;
  readonly createdAt: string;
}

export interface VerificationControlStore {
  activeSandboxId(): Promise<string | null>;
  findLatestRun(
    sandboxId: string,
    caseId: string,
  ): Promise<VerificationRunSnapshot | null>;
  loadLatestCaseArtifact(
    sandboxId: string,
    caseId: string,
    artifact: string,
  ): Promise<VerificationArtifact | null>;
  saveArtifact(input: {
    readonly sandboxId: string;
    readonly caseId: string;
    readonly runId: string;
    readonly kind: 'human_input';
    readonly capturedFacts: Record<string, unknown>;
    readonly sourceRef?: null;
    readonly requestId: string;
    readonly correlationId: string;
    readonly actor: Actor;
  }): Promise<string>;
  findCommandReplay(input: {
    readonly sandboxId: string;
    readonly actor: Actor;
    readonly route: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly requestHash: string; readonly response: unknown } | null>;
  recordCommandReplay(input: {
    readonly sandboxId: string;
    readonly actor: Actor;
    readonly route: string;
    readonly idempotencyKey: string;
    readonly requestHash: string;
    readonly resourceType: string;
    readonly resourceId: string;
    readonly response: unknown;
  }): Promise<void>;
}

export interface VerificationResume {
  resume(input: {
    readonly sandboxId: string;
    readonly runId: string;
    readonly request: { readonly cause: 'human_input' };
    readonly actor: Actor;
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<unknown>;
}

const DISAGREEMENT_ROUTE = 'verification.disagreement';

function allowedResolutions(
  status: string,
  disputeKind: VerificationDisputeKind | null,
): VerificationResolution[] {
  if (status === 'disputed' && disputeKind === 'interpretive') {
    return ['acknowledge', 'correct_input', 'reanalyse'];
  }
  if (status === 'disputed' || status === 'insufficient' || status === 'unavailable') {
    return ['correct_input', 'reanalyse'];
  }
  return [];
}

export class VerificationControlService {
  constructor(
    private readonly store: VerificationControlStore,
    private readonly resume: VerificationResume,
  ) {}

  async view(caseId: string): Promise<VerificationView> {
    const sandboxId = await this.store.activeSandboxId();
    if (sandboxId === null) {
      throw new VerificationControlError('NOT_FOUND', 'No active sandbox exists');
    }
    const run = await this.store.findLatestRun(sandboxId, caseId);
    if (!run) {
      throw new VerificationControlError('NOT_FOUND', 'The case has no workflow run');
    }
    const artifact = await this.store.loadLatestCaseArtifact(
      sandboxId,
      caseId,
      'verification_review',
    );
    if (!artifact) {
      return VerificationViewSchema.parse({
        caseId,
        runId: run.runId,
        status: 'not_required',
        verdict: null,
        reasons: [],
        findings: [],
        evidenceIds: [],
        blockedReason: null,
        disputeKind: null,
        deterministicVerification: 'not_evaluated',
        allowedResolutions: [],
        reviewer: null,
        createdAt: null,
      });
    }
    const parsed = VerificationReviewArtifactSchema.safeParse(
      artifact.capturedFacts,
    );
    if (!parsed.success) {
      return VerificationViewSchema.parse({
        caseId,
        runId: run.runId,
        status: 'unavailable',
        verdict: null,
        reasons: [],
        findings: [],
        evidenceIds: [],
        blockedReason: 'INVALID_REVIEW_ARTIFACT',
        disputeKind: 'insufficient_evidence',
        deterministicVerification: 'not_evaluated',
        allowedResolutions:
          run.status === 'waiting_input'
            ? ['correct_input', 'reanalyse']
            : [],
        reviewer: null,
        createdAt: artifact.createdAt,
      });
    }
    const review = parsed.data;
    if (review.runId !== undefined && review.runId !== run.runId) {
      // A review from another run must not describe this run's state.
      return VerificationViewSchema.parse({
        caseId,
        runId: run.runId,
        status: 'not_required',
        verdict: null,
        reasons: [],
        findings: [],
        evidenceIds: [],
        blockedReason: null,
        disputeKind: null,
        deterministicVerification: 'not_evaluated',
        allowedResolutions: [],
        reviewer: null,
        createdAt: null,
      });
    }
    const disputeKind =
      review.verdict === null
        ? null
        : classifyDispute({ verdict: review.verdict, findings: review.findings });
    // The review artifact proves the deterministic step passed when it was
    // written, but only a settled review state can claim that pass. A queued or
    // running run may be re-executing the deterministic check after a
    // correction; a failed run has already failed it.
    const deterministicVerification =
      run.status === 'waiting_input' ||
      run.status === 'waiting_approval' ||
      run.status === 'waiting_dependency' ||
      run.status === 'blocked' ||
      run.status === 'completed'
        ? 'passed'
        : 'not_evaluated';
    return VerificationViewSchema.parse({
      caseId,
      runId: run.runId,
      status: review.status,
      verdict: review.verdict,
      reasons: review.reasons,
      findings: review.findings,
      evidenceIds: review.evidenceIds,
      blockedReason: review.blockedReason,
      disputeKind,
      deterministicVerification,
      allowedResolutions:
        run.status === 'waiting_input'
          ? allowedResolutions(review.status, disputeKind)
          : [],
      reviewer: review.reviewer,
      createdAt: artifact.createdAt,
    });
  }

  async disagree(input: {
    readonly caseId: string;
    readonly body: unknown;
    readonly idempotencyKey: string;
    readonly actor: Actor;
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<VerificationDisagreementResponse> {
    const parsed = VerificationDisagreementRequestSchema.safeParse(input.body);
    if (!parsed.success) {
      throw new VerificationControlError(
        'INVALID_REQUEST',
        'Disagreement request does not match its contract',
      );
    }
    const request = parsed.data;
    const sandboxId = await this.store.activeSandboxId();
    if (sandboxId === null) {
      throw new VerificationControlError('NOT_FOUND', 'No active sandbox exists');
    }
    // Replay lookup comes before any run/review state guard: the first call
    // resumes the run out of `waiting_input`, so a retry with the same key must
    // return the recorded response instead of a 409 from the changed state.
    const requestHash = canonicalJsonSha256({
      caseId: input.caseId,
      request,
    });
    const replay = await this.store.findCommandReplay({
      sandboxId,
      actor: input.actor,
      route: DISAGREEMENT_ROUTE,
      idempotencyKey: input.idempotencyKey,
    });
    if (replay) {
      if (replay.requestHash !== requestHash) {
        throw new VerificationControlError(
          'IDEMPOTENCY_MISMATCH',
          'Idempotency key was reused with a different request body',
        );
      }
      return VerificationDisagreementResponseSchema.parse({
        ...(replay.response as object),
        deduplicated: true,
      });
    }
    const run = await this.store.findLatestRun(sandboxId, input.caseId);
    if (!run) {
      throw new VerificationControlError('NOT_FOUND', 'The case has no workflow run');
    }
    if (run.status !== 'waiting_input') {
      throw new VerificationControlError(
        'CONFLICT',
        'The case is not waiting for human input',
      );
    }
    const artifact = await this.store.loadLatestCaseArtifact(
      sandboxId,
      input.caseId,
      'verification_review',
    );
    const review = artifact
      ? VerificationReviewArtifactSchema.safeParse(artifact.capturedFacts)
      : null;
    if (!artifact || !review?.success) {
      throw new VerificationControlError(
        'CONFLICT',
        'The case has no blocking verification review',
      );
    }
    if (
      review.data.runId !== undefined &&
      review.data.runId !== run.runId
    ) {
      throw new VerificationControlError(
        'CONFLICT',
        'The latest verification review belongs to a different run',
      );
    }
    if (
      review.data.status !== 'disputed' &&
      review.data.status !== 'insufficient' &&
      review.data.status !== 'unavailable'
    ) {
      throw new VerificationControlError(
        'CONFLICT',
        'The verification review does not require a disagreement',
      );
    }
    const resolution = resolveDisagreement({
      verdict: review.data.verdict,
      findings: review.data.findings,
      request,
    });
    if (!resolution.accepted) {
      throw new VerificationControlError(
        'FORBIDDEN',
        resolution.code ?? 'DISAGREEMENT_NOT_ALLOWED',
      );
    }
    if (request.fields.length > 0) {
      const fields: Record<string, string> = {};
      for (const field of request.fields) {
        fields[field.field] = field.value;
      }
      await this.store.saveArtifact({
        sandboxId,
        caseId: input.caseId,
        runId: run.runId,
        kind: 'human_input',
        capturedFacts: {
          artifact: 'supply_human_input',
          fields,
          reason: request.reason,
        },
        sourceRef: null,
        requestId: input.requestId,
        correlationId: input.correlationId,
        actor: input.actor,
      });
    }
    await this.store.saveArtifact({
      sandboxId,
      caseId: input.caseId,
      runId: run.runId,
      kind: 'human_input',
      capturedFacts: {
        artifact: 'verification_disagreement',
        reviewEvidenceId: artifact.id,
        recommendationEvidenceId: review.data.recommendationEvidenceId,
        resolution: request.resolution,
        disputeKind: resolution.disputeKind,
        reason: request.reason,
        idempotencyKey: input.idempotencyKey,
      },
      sourceRef: null,
      requestId: input.requestId,
      correlationId: input.correlationId,
      actor: input.actor,
    });
    await this.resume.resume({
      sandboxId,
      runId: run.runId,
      request: { cause: 'human_input' },
      actor: input.actor,
      requestId: input.requestId,
      correlationId: input.correlationId,
    });
    const response = VerificationDisagreementResponseSchema.parse({
      caseId: input.caseId,
      runId: run.runId,
      accepted: true,
      action: request.resolution,
      disputeKind: resolution.disputeKind,
      invalidateAnalysis: resolution.invalidateAnalysis,
      reanalyse: resolution.reanalyse,
      status: 'queued',
      deduplicated: false,
    });
    await this.store.recordCommandReplay({
      sandboxId,
      actor: input.actor,
      route: DISAGREEMENT_ROUTE,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      resourceType: 'case',
      resourceId: input.caseId,
      response,
    });
    return response;
  }
}
