import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type {
  Actor,
  GatewayRequest,
  GatewayResult,
  SupplyCalculationResult,
} from '@nexus/contracts';
import { ReviewerOutputSchema, VerificationViewSchema } from '@nexus/contracts';
import { createSupplyWorkflowDefinition } from '@nexus/application/scenarios/supply/steps';
import type {
  SupplyRecommendationArtifact,
  SupplyWorkflowStore,
} from '@nexus/application/scenarios/supply/steps';
import type { WorkflowStepContext } from '@nexus/application/workflows/definitions';
import {
  IndependentReviewService,
  buildReviewRequest,
  type IndependentReviewInput,
  type IndependentReviewPort,
  type IndependentReviewResult,
} from '@nexus/application/verification/independent-review';
import {
  classifyDispute,
  resolveDisagreement,
  VerificationControlService,
  type VerificationControlStore,
} from '@nexus/application/verification/disagreement';
import { evaluateReviewPolicy } from '@nexus/application/verification/review-policy';
import { ReplayAdapter, ReplayRecordSchema } from '@nexus/ai/replay';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = '00000000-0000-4000-8000-000000000010';
const RUN_ID = '00000000-0000-4000-8000-000000000020';
const RECOMMENDATION_EVIDENCE_ID = '00000000-0000-4000-8000-000000000040';
const CALCULATION_EVIDENCE_ID = '00000000-0000-4000-8000-000000000050';
const REVIEW_EVIDENCE_ID = '00000000-0000-4000-8000-000000000060';

const actor: Actor = {
  kind: 'human',
  id: '00000000-0000-4000-8000-0000000000a1',
  roles: ['operator'],
};

function calculation(): SupplyCalculationResult {
  return {
    ruleVersion: 'supply-rules-v1',
    asOf: '2026-11-02T09:00:00.000Z',
    policyRevision: 'northstar-v1',
    policyContentHash: 'a'.repeat(64),
    inputHash: 'b'.repeat(64),
    resultHash: 'c'.repeat(64),
    entityVersions: {
      purchaseOrder: 1,
      inventory: [],
      demandOrders: [],
      agreements: [],
    },
    availableForAllocation: [],
    coverageByDeadline: [],
    allocations: [],
    shortages: [],
    optionSets: [],
    waitingOption: {
      feasible: false,
      revisedArrivalAt: null,
      affectedOrderIds: [],
      reasons: [],
    },
    impact: {
      priorAdditionalCommittedMinor: '0',
      additionalCommitmentMinor: '100000',
      financeThresholdMinor: '50000',
      financeApprovalRequired: true,
    },
    noProcurementRequired: false,
    infeasible: false,
    missingFields: [],
  } as unknown as SupplyCalculationResult;
}

function recommendation(
  overrides: Partial<SupplyRecommendationArtifact> = {},
): SupplyRecommendationArtifact {
  return {
    artifact: 'supply_recommendation',
    calculationEvidenceId: CALCULATION_EVIDENCE_ID,
    recommendedOptionId: 'option-1',
    optionIds: ['option-1'],
    claims: [],
    draft: {
      recipientKind: 'customer',
      subject: 'Delivery update',
      body: 'We are updating your delivery schedule.',
    },
    findingsText: 'The plan covers the shortage.',
    findings: [{ kind: 'interpretation', text: 'The plan covers the shortage.' }],
    findingKinds: ['interpretation'],
    uncertainties: [],
    missingFields: [],
    mode: 'replay',
    ...overrides,
  };
}

class FakeGateway {
  calls: GatewayRequest[] = [];
  constructor(private readonly result: GatewayResult) {}
  async invoke(request: GatewayRequest): Promise<GatewayResult> {
    this.calls.push(request);
    return this.result;
  }
}

function gatewaySuccess(output: unknown): GatewayResult {
  return {
    ok: true,
    output: output as never,
    provider: 'replay',
    model: 'replay-v1',
    attemptIds: [randomUUID()],
    usage: null,
    cost: { amountMicrousd: '0', basis: 'replay' },
    promptVersion: 'v1',
    configRevision: 'models-default-2026-11-26',
    diagnostics: [],
  };
}

function gatewayFailure(code: 'BUDGET' | 'TIMEOUT'): GatewayResult {
  return {
    ok: false,
    code,
    message: code,
    provider: null,
    model: null,
    attemptIds: [],
    retryable: code === 'TIMEOUT',
    cost: null,
    promptVersion: null,
    configRevision: null,
    diagnostics: [],
  };
}

function reviewInput(
  overrides: Partial<IndependentReviewInput> = {},
): IndependentReviewInput {
  return {
    sandboxId: SANDBOX_ID,
    caseId: CASE_ID,
    runId: RUN_ID,
    budgetAccountId: '00000000-0000-4000-8000-000000000030',
    workflowRunId: null,
    recommendationEvidenceId: RECOMMENDATION_EVIDENCE_ID,
    calculationEvidenceId: CALCULATION_EVIDENCE_ID,
    recommendation: {
      recommendedOptionId: 'option-1',
      optionIds: ['option-1'],
      claims: [],
      draft: {
        recipientKind: 'customer',
        subject: 'Delivery update',
        body: 'We are updating your delivery schedule.',
      },
      findings: [{ kind: 'interpretation', text: 'The plan covers the shortage.' }],
      uncertainties: [],
      missingFields: [],
    },
    calculation: calculation(),
    policyTexts: ['Purchases above EUR 500 require finance approval.'],
    documentFields: { supplier_name: 'Baltic Components OU' },
    allowedEvidenceIds: [RECOMMENDATION_EVIDENCE_ID, CALCULATION_EVIDENCE_ID],
    ...overrides,
  };
}

class FakeReviewer implements IndependentReviewPort {
  calls = 0;
  constructor(private result: IndependentReviewResult) {}
  async review(): Promise<IndependentReviewResult> {
    this.calls += 1;
    return this.result;
  }
}

const supported: IndependentReviewResult = {
  status: 'supported',
  verdict: 'supported',
  findings: [],
  evidenceIds: [],
  blockedReason: null,
  reviewer: null,
};

const disputed: IndependentReviewResult = {
  status: 'disputed',
  verdict: 'disputed',
  findings: [
    {
      code: 'DELIVERY_INTERPRETATION',
      evidenceIds: [CALCULATION_EVIDENCE_ID],
      message: 'The arrival interpretation conflicts with the deadline.',
    },
  ],
  evidenceIds: [CALCULATION_EVIDENCE_ID],
  blockedReason: 'REVIEW_DISPUTED',
  reviewer: null,
};

class FakeStore {
  readonly artifacts = new Map<
    string,
    { kind: string; capturedFacts: Record<string, unknown> }
  >();
  readonly latestByArtifact = new Map<
    string,
    {
      id: string;
      capturedFacts: Record<string, unknown>;
      createdAt: string;
    }
  >();

  seed(id: string, kind: string, capturedFacts: Record<string, unknown>): void {
    this.artifacts.set(id, { kind, capturedFacts });
  }

  seedLatest(
    artifact: string,
    id: string,
    capturedFacts: Record<string, unknown>,
  ): void {
    this.latestByArtifact.set(artifact, {
      id,
      capturedFacts,
      createdAt: '2026-11-29T00:00:00.000Z',
    });
  }

  async loadArtifact(_sandboxId: string, evidenceId: string) {
    const entry = this.artifacts.get(evidenceId);
    return entry
      ? { kind: entry.kind as never, capturedFacts: entry.capturedFacts }
      : null;
  }

  async saveArtifact(input: {
    runId: string;
    kind: string;
    capturedFacts: Record<string, unknown>;
  }) {
    const id = randomUUID();
    const capturedFacts: Record<string, unknown> = {
      ...input.capturedFacts,
      runId: input.runId,
    };
    this.artifacts.set(id, {
      kind: input.kind,
      capturedFacts,
    });
    this.latestByArtifact.set(String(capturedFacts['artifact']), {
      id,
      capturedFacts,
      createdAt: '2026-11-29T00:00:00.000Z',
    });
    return id;
  }

  async loadLatestCaseArtifact(
    _sandboxId: string,
    _caseId: string,
    artifact: string,
  ) {
    return this.latestByArtifact.get(artifact) ?? null;
  }

  async ensureBudgetAccount() {
    return '00000000-0000-4000-8000-000000000030';
  }

  async loadLatestHumanInput() {
    return null;
  }
}

function stepContext(
  dependencies: Record<string, Record<string, string | number | boolean | null>>,
  resumeCause: 'human_input' | null = null,
): WorkflowStepContext {
  return {
    runId: RUN_ID,
    sandboxId: SANDBOX_ID,
    caseId: CASE_ID,
    stepKey: 'independent_review',
    attempt: 1,
    inputHash: 'd'.repeat(64),
    resumeCause,
    ingress: {},
    dependencies,
  };
}

function reviewDependencies() {
  return {
    calculate: { calculationEvidenceId: CALCULATION_EVIDENCE_ID },
    compose_recommendation: {
      recommendationEvidenceId: RECOMMENDATION_EVIDENCE_ID,
    },
    verify: { verified: true },
    retrieve_policy: { policyEvidenceIds: '' },
    validate_source: {
      supplierName: 'Baltic Components OU',
      purchaseOrderReference: 'PO-2026-1001',
      revisedArrivalAt: '2026-11-06T17:00:00.000Z',
      revisedQuantity: '20',
      sourceEvidenceIds: '',
    },
  };
}

function reviewStep(reviewer: IndependentReviewPort, store: FakeStore) {
  const definition = createSupplyWorkflowDefinition({
    store: store as unknown as SupplyWorkflowStore,
    enterprise: {} as never,
    retriever: {} as never,
    gateway: {} as never,
    reviewer,
    policySource: {} as never,
    proposals: {} as never,
    executor: {} as never,
    extraction: null,
  });
  return definition.steps.find((step) => step.key === 'independent_review')!;
}

describe('F28 review policy', () => {
  it('skips routine validated classification, extraction and internal notes', () => {
    for (const kind of ['classification', 'extraction', 'internal_note'] as const) {
      expect(
        evaluateReviewPolicy({
          kind,
          mode: 'live',
          consequential: true,
          contradictoryEvidence: true,
          uncertainInterpretation: true,
        }).required,
      ).toBe(false);
    }
  });

  it('requires review for live consequential recommendations', () => {
    const decision = evaluateReviewPolicy({
      kind: 'analysis',
      mode: 'live',
      consequential: true,
    });
    expect(decision.required).toBe(true);
    expect(decision.reasons).toContain('live_consequential');
  });

  it('skips straightforward replay analysis', () => {
    expect(
      evaluateReviewPolicy({
        kind: 'analysis',
        mode: 'replay',
        consequential: true,
      }).required,
    ).toBe(false);
  });

  it('requires review for contradictory evidence or uncertain interpretation', () => {
    expect(
      evaluateReviewPolicy({
        kind: 'analysis',
        mode: 'replay',
        consequential: true,
        contradictoryEvidence: true,
      }).reasons,
    ).toEqual(['contradictory_evidence']);
    expect(
      evaluateReviewPolicy({
        kind: 'analysis',
        mode: 'replay',
        consequential: true,
        uncertainInterpretation: true,
      }).reasons,
    ).toEqual(['uncertain_interpretation']);
    expect(
      evaluateReviewPolicy({
        kind: 'analysis',
        mode: 'replay',
        consequential: false,
        uncertainInterpretation: true,
      }).required,
    ).toBe(false);
  });
});

describe('F28 independent reviewer service', () => {
  it('returns supported, disputed and insufficient verdicts', async () => {
    for (const [verdict, output] of [
      ['supported', { verdict: 'supported', findings: [], missingFields: [] }],
      [
        'disputed',
        {
          verdict: 'disputed',
          findings: [
            {
              code: 'DELIVERY_INTERPRETATION',
              evidenceIds: [CALCULATION_EVIDENCE_ID],
              message: 'Conflicting interpretation',
            },
          ],
          missingFields: [],
        },
      ],
      [
        'insufficient',
        {
          verdict: 'insufficient',
          findings: [],
          missingFields: ['revised_quantity'],
        },
      ],
    ] as const) {
      const gateway = new FakeGateway(gatewaySuccess(output));
      const service = new IndependentReviewService(gateway);
      const result = await service.review(reviewInput());
      expect(result.status).toBe(verdict);
      expect(result.verdict).toBe(verdict);
      expect(gateway.calls).toHaveLength(1);
    }
  });

  it('sends one bounded reviewer request with no tools or credentials', async () => {
    const gateway = new FakeGateway(gatewaySuccess(supported));
    await new IndependentReviewService(gateway).review(reviewInput());
    const request = gateway.calls[0]!;
    expect(request.role).toBe('verify');
    expect(request.outputSchemaId).toBe('verification.review.v1');
    expect(request.allowedToolNames).toEqual([]);
    expect(request.capabilities).toEqual(['structured_json']);
    const text = JSON.stringify(request.messages);
    expect(text).not.toMatch(/OPENROUTER_API_KEY|token|password/i);
  });

  it('blocks a reviewer finding that cites forged evidence', async () => {
    const gateway = new FakeGateway(
      gatewaySuccess({
        verdict: 'supported',
        findings: [
          {
            code: 'FORGED',
            evidenceIds: ['00000000-0000-4000-8000-0000000000ff'],
            message: 'Invented evidence',
          },
        ],
        missingFields: [],
      }),
    );
    const result = await new IndependentReviewService(gateway).review(reviewInput());
    expect(result.status).toBe('insufficient');
    expect(result.blockedReason).toBe('FORGED_EVIDENCE');
    expect(result.evidenceIds).toEqual([]);
  });

  it('blocks on a reviewer timeout or budget failure', async () => {
    for (const code of ['TIMEOUT', 'BUDGET'] as const) {
      const gateway = new FakeGateway(gatewayFailure(code));
      const result = await new IndependentReviewService(gateway).review(
        reviewInput(),
      );
      expect(result.status).toBe('unavailable');
      expect(result.blockedReason).toBe(`REVIEWER_${code}`);
      expect(gateway.calls).toHaveLength(1);
    }
  });

  it('makes exactly one provider call per decision and never recurses', async () => {
    const gateway = new FakeGateway(gatewaySuccess(supported));
    const service = new IndependentReviewService(gateway);
    await service.review(reviewInput());
    await service.review(reviewInput());
    expect(gateway.calls).toHaveLength(2);
  });
});

describe('F28 disagreement rules', () => {
  it('classifies interpretive, safety and insufficient disputes', () => {
    expect(
      classifyDispute({
        verdict: 'disputed',
        findings: [{ code: 'DELIVERY_INTERPRETATION' }],
      }),
    ).toBe('interpretive');
    expect(
      classifyDispute({
        verdict: 'disputed',
        findings: [{ code: 'CLAIM_VALUE_MISMATCH' }],
      }),
    ).toBe('safety');
    expect(
      classifyDispute({ verdict: 'insufficient', findings: [] }),
    ).toBe('insufficient_evidence');
  });

  it('allows only an interpretive acknowledgement and never approves a plan', () => {
    const accepted = resolveDisagreement({
      verdict: 'disputed',
      findings: [{ code: 'DELIVERY_INTERPRETATION' }],
      request: { resolution: 'acknowledge' },
    });
    expect(accepted.accepted).toBe(true);
    expect(accepted.proceed).toBe(true);
    expect(accepted.invalidateAnalysis).toBe(false);
    expect(accepted.approvesPlan).toBe(false);

    for (const [verdict, code] of [
      ['disputed', 'CLAIM_VALUE_MISMATCH'],
      ['disputed', 'FORGED_EVIDENCE'],
      ['insufficient', 'MISSING_EVIDENCE'],
    ] as const) {
      const rejected = resolveDisagreement({
        verdict,
        findings: [{ code }],
        request: { resolution: 'acknowledge' },
      });
      expect(rejected.accepted).toBe(false);
      expect(rejected.code).toBe('OVERRIDE_FORBIDDEN');
      expect(rejected.proceed).toBe(false);
    }
  });

  it('marks correction and reanalysis as invalidating the analysis', () => {
    for (const resolution of ['correct_input', 'reanalyse'] as const) {
      const result = resolveDisagreement({
        verdict: 'disputed',
        findings: [{ code: 'DELIVERY_INTERPRETATION' }],
        request: { resolution },
      });
      expect(result.accepted).toBe(true);
      expect(result.invalidateAnalysis).toBe(true);
      expect(result.reanalyse).toBe(true);
      expect(result.proceed).toBe(false);
      expect(result.approvesPlan).toBe(false);
    }
  });

  it('rejects a disagreement when the review is already supported', () => {
    const result = resolveDisagreement({
      verdict: 'supported',
      findings: [],
      request: { resolution: 'acknowledge' },
    });
    expect(result.accepted).toBe(false);
    expect(result.code).toBe('REVIEW_ALREADY_SUPPORTED');
  });
});

describe('F28 supply review step gate', () => {
  it('skips the reviewer for a straightforward replay recommendation', async () => {
    const store = new FakeStore();
    store.seed(CALCULATION_EVIDENCE_ID, 'calculation', {
      result: calculation(),
      inputHash: 'b',
      resultHash: 'c',
    });
    store.seed(RECOMMENDATION_EVIDENCE_ID, 'ai_recommendation', {
      ...recommendation(),
    });
    const reviewer = new FakeReviewer(supported);
    const result = await reviewStep(reviewer, store).execute(
      stepContext(reviewDependencies()),
    );
    expect(result.status).toBe('succeeded');
    expect(result.output?.['status']).toBe('not_required');
    expect(reviewer.calls).toBe(0);
  });

  it('blocks a live consequential draft while the review is disputed', async () => {
    const store = new FakeStore();
    store.seed(CALCULATION_EVIDENCE_ID, 'calculation', {
      result: calculation(),
      inputHash: 'b',
      resultHash: 'c',
    });
    store.seed(RECOMMENDATION_EVIDENCE_ID, 'ai_recommendation', {
      ...recommendation({ mode: 'live' }),
    });
    const reviewer = new FakeReviewer(disputed);
    const result = await reviewStep(reviewer, store).execute(
      stepContext(reviewDependencies()),
    );
    expect(result.status).toBe('waiting');
    expect(result.output?.['status']).toBe('disputed');
    if (result.status === 'waiting' && result.wait.kind === 'human_input') {
      expect(result.wait.prompt).toContain('Independent review disputed');
    }
    expect(reviewer.calls).toBe(1);
    expect(
      store.latestByArtifact.get('verification_review')?.capturedFacts[
        'artifact'
      ],
    ).toBe('verification_review');
  });

  it('passes a supported review and blocks an unavailable reviewer', async () => {
    const store = new FakeStore();
    store.seed(CALCULATION_EVIDENCE_ID, 'calculation', {
      result: calculation(),
      inputHash: 'b',
      resultHash: 'c',
    });
    store.seed(RECOMMENDATION_EVIDENCE_ID, 'ai_recommendation', {
      ...recommendation({ mode: 'live' }),
    });
    const supportedStep = await reviewStep(
      new FakeReviewer(supported),
      store,
    ).execute(stepContext(reviewDependencies()));
    expect(supportedStep.status).toBe('succeeded');
    expect(supportedStep.output?.['status']).toBe('supported');

    const unavailableStore = new FakeStore();
    unavailableStore.seed(CALCULATION_EVIDENCE_ID, 'calculation', {
      result: calculation(),
      inputHash: 'b',
      resultHash: 'c',
    });
    unavailableStore.seed(RECOMMENDATION_EVIDENCE_ID, 'ai_recommendation', {
      ...recommendation({ mode: 'live' }),
    });
    const unavailableStep = await reviewStep(
      new FakeReviewer({
        status: 'unavailable',
        verdict: null,
        findings: [],
        evidenceIds: [],
        blockedReason: 'REVIEWER_BUDGET',
        reviewer: null,
      }),
      unavailableStore,
    ).execute(stepContext(reviewDependencies()));
    expect(unavailableStep.status).toBe('waiting');
    expect(unavailableStep.output?.['status']).toBe('unavailable');
    expect(unavailableStep.output?.['blockedReason']).toBe('REVIEWER_BUDGET');
  });

  const disputedReviewArtifact = {
    artifact: 'verification_review',
    runId: RUN_ID,
    recommendationEvidenceId: RECOMMENDATION_EVIDENCE_ID,
    calculationEvidenceId: CALCULATION_EVIDENCE_ID,
    mode: 'live',
    status: 'disputed',
    verdict: 'disputed',
    reasons: ['live_consequential'],
    findings: [
      {
        code: 'DELIVERY_INTERPRETATION',
        evidenceIds: [],
        message: 'Conflicting interpretation',
      },
    ],
    evidenceIds: [],
    blockedReason: 'REVIEW_DISPUTED',
    reviewer: null,
  };

  it('honours an interpretive acknowledgement without a new reviewer call', async () => {
    const store = new FakeStore();
    store.seed(CALCULATION_EVIDENCE_ID, 'calculation', {
      result: calculation(),
      inputHash: 'b',
      resultHash: 'c',
    });
    store.seed(RECOMMENDATION_EVIDENCE_ID, 'ai_recommendation', {
      ...recommendation({ mode: 'live' }),
    });
    store.seedLatest('verification_review', REVIEW_EVIDENCE_ID, {
      ...disputedReviewArtifact,
    });
    store.seedLatest('verification_disagreement', 'disagreement', {
      artifact: 'verification_disagreement',
      reviewEvidenceId: REVIEW_EVIDENCE_ID,
      recommendationEvidenceId: RECOMMENDATION_EVIDENCE_ID,
      resolution: 'acknowledge',
      disputeKind: 'interpretive',
      reason: 'The interpretation is acceptable',
    });
    const reviewer = new FakeReviewer(supported);
    const result = await reviewStep(reviewer, store).execute(
      stepContext(reviewDependencies(), 'human_input'),
    );
    expect(result.status).toBe('succeeded');
    expect(result.output?.['status']).toBe('acknowledged');
    expect(reviewer.calls).toBe(0);
    expect(
      store.latestByArtifact.get('verification_review')?.capturedFacts[
        'status'
      ],
    ).toBe('acknowledged');
  });

  it('rejects a safety acknowledgement and keeps the draft blocked', async () => {
    const store = new FakeStore();
    store.seed(CALCULATION_EVIDENCE_ID, 'calculation', {
      result: calculation(),
      inputHash: 'b',
      resultHash: 'c',
    });
    store.seed(RECOMMENDATION_EVIDENCE_ID, 'ai_recommendation', {
      ...recommendation({ mode: 'live' }),
    });
    store.seedLatest('verification_review', REVIEW_EVIDENCE_ID, {
      ...disputedReviewArtifact,
      findings: [
        {
          code: 'CLAIM_VALUE_MISMATCH',
          evidenceIds: [],
          message: 'Amount mismatch',
        },
      ],
    });
    store.seedLatest('verification_disagreement', 'disagreement', {
      artifact: 'verification_disagreement',
      reviewEvidenceId: REVIEW_EVIDENCE_ID,
      recommendationEvidenceId: RECOMMENDATION_EVIDENCE_ID,
      resolution: 'acknowledge',
      disputeKind: 'safety',
      reason: 'Try to override',
    });
    const reviewer = new FakeReviewer(supported);
    const result = await reviewStep(reviewer, store).execute(
      stepContext(reviewDependencies(), 'human_input'),
    );
    expect(result.status).toBe('waiting');
    expect(result.output?.['blockedReason']).toBe('OVERRIDE_FORBIDDEN');
    expect(reviewer.calls).toBe(0);
  });

  it('places the review before the proposal so no draft can skip it', () => {
    const store = new FakeStore();
    const definition = createSupplyWorkflowDefinition({
      store: store as unknown as SupplyWorkflowStore,
      enterprise: {} as never,
      retriever: {} as never,
      gateway: {} as never,
      reviewer: new FakeReviewer(supported),
      policySource: {} as never,
      proposals: {} as never,
      executor: {} as never,
      extraction: null,
    });
    const propose = definition.steps.find((step) => step.key === 'propose')!;
    expect(propose.dependsOn).toContain('independent_review');
    const verify = definition.steps.find((step) => step.key === 'verify')!;
    const review = definition.steps.find(
      (step) => step.key === 'independent_review',
    )!;
    expect(review.dependsOn).toContain('verify');
    expect(verify.dependsOn).not.toContain('independent_review');
  });
});

describe('F28 control service', () => {
  class FakeControlStore implements VerificationControlStore {
    resumed = 0;
    replays = new Map<string, { requestHash: string; response: unknown }>();
    saved: Array<Parameters<VerificationControlStore['saveArtifact']>[0]> = [];
    constructor(
      public status = 'waiting_input',
      readonly review: Record<string, unknown> | null = null,
    ) {}

    async activeSandboxId() {
      return SANDBOX_ID;
    }
    async findLatestRun() {
      return { runId: RUN_ID, status: this.status };
    }
    async loadLatestCaseArtifact(_sandbox: string, _case: string, artifact: string) {
      if (artifact === 'verification_review' && this.review) {
        return {
          id: REVIEW_EVIDENCE_ID,
          capturedFacts: this.review,
          createdAt: '2026-11-29T00:00:00.000Z',
        };
      }
      return null;
    }
    async saveArtifact(
      input: Parameters<VerificationControlStore['saveArtifact']>[0],
    ) {
      this.saved.push(input);
      return randomUUID();
    }
    async findCommandReplay(
      input: Parameters<VerificationControlStore['findCommandReplay']>[0],
    ) {
      return this.replays.get(input.idempotencyKey) ?? null;
    }
    async recordCommandReplay(
      input: Parameters<VerificationControlStore['recordCommandReplay']>[0],
    ) {
      this.replays.set(input.idempotencyKey, {
        requestHash: input.requestHash,
        response: input.response,
      });
    }
  }

  const reviewArtifact = {
    artifact: 'verification_review',
    runId: RUN_ID,
    recommendationEvidenceId: RECOMMENDATION_EVIDENCE_ID,
    calculationEvidenceId: CALCULATION_EVIDENCE_ID,
    mode: 'live',
    status: 'disputed',
    verdict: 'disputed',
    reasons: ['live_consequential'],
    findings: [
      {
        code: 'DELIVERY_INTERPRETATION',
        evidenceIds: [],
        message: 'Conflicting interpretation',
      },
    ],
    evidenceIds: [],
    blockedReason: 'REVIEW_DISPUTED',
    reviewer: null,
  };

  function control(store: FakeControlStore) {
    return new VerificationControlService(store, {
      async resume() {
        store.resumed += 1;
        store.status = 'queued';
        return {};
      },
    });
  }

  it('returns a typed view with allowed resolutions', async () => {
    const view = await control(
      new FakeControlStore('waiting_input', reviewArtifact),
    ).view(CASE_ID);
    expect(VerificationViewSchema.safeParse(view).success).toBe(true);
    expect(view.status).toBe('disputed');
    expect(view.deterministicVerification).toBe('passed');
    expect(view.disputeKind).toBe('interpretive');
    expect(view.allowedResolutions).toEqual([
      'acknowledge',
      'correct_input',
      'reanalyse',
    ]);
  });

  it('does not claim deterministic verification passed without a review artifact', async () => {
    const view = await control(new FakeControlStore('waiting_input', null)).view(
      CASE_ID,
    );
    expect(view.status).toBe('not_required');
    expect(view.deterministicVerification).toBe('not_evaluated');
  });

  it('does not claim deterministic verification passed for a failed run', async () => {
    const view = await control(
      new FakeControlStore('failed', reviewArtifact),
    ).view(CASE_ID);
    expect(view.deterministicVerification).toBe('not_evaluated');
    expect(view.allowedResolutions).toEqual([]);
  });

  it('does not claim deterministic verification passed while re-verifying', async () => {
    for (const status of ['queued', 'running'] as const) {
      const view = await control(
        new FakeControlStore(status, reviewArtifact),
      ).view(CASE_ID);
      expect(view.deterministicVerification, status).toBe('not_evaluated');
      expect(view.allowedResolutions, status).toEqual([]);
    }
  });

  it('records an acknowledgement, resumes once and replays idempotently', async () => {
    const store = new FakeControlStore('waiting_input', reviewArtifact);
    const service = control(store);
    const key = '00000000-0000-4000-8000-0000000000b1';
    const first = await service.disagree({
      caseId: CASE_ID,
      body: { reason: 'Interpretation accepted', resolution: 'acknowledge', fields: [] },
      idempotencyKey: key,
      actor,
      requestId: 'request-1',
      correlationId: 'correlation-1',
    });
    expect(first.accepted).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(store.resumed).toBe(1);
    expect(store.status).toBe('queued');
    expect(
      store.saved.some(
        (entry) =>
          (entry['capturedFacts'] as Record<string, unknown>)['artifact'] ===
          'verification_disagreement',
      ),
    ).toBe(true);

    const second = await service.disagree({
      caseId: CASE_ID,
      body: { reason: 'Interpretation accepted', resolution: 'acknowledge', fields: [] },
      idempotencyKey: key,
      actor,
      requestId: 'request-2',
      correlationId: 'correlation-2',
    });
    expect(second.deduplicated).toBe(true);
    expect(store.resumed).toBe(1);
  });

  it('rejects a safety acknowledgement', async () => {
    const safety = {
      ...reviewArtifact,
      findings: [
        {
          code: 'CLAIM_VALUE_MISMATCH',
          evidenceIds: [],
          message: 'Amount mismatch',
        },
      ],
    };
    const service = control(new FakeControlStore('waiting_input', safety));
    await expect(
      service.disagree({
        caseId: CASE_ID,
        body: { reason: 'Try to override', resolution: 'acknowledge', fields: [] },
        idempotencyKey: '00000000-0000-4000-8000-0000000000b2',
        actor,
        requestId: 'request-1',
        correlationId: 'correlation-1',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects a disagreement when the run is not waiting', async () => {
    const service = control(new FakeControlStore('running', reviewArtifact));
    await expect(
      service.disagree({
        caseId: CASE_ID,
        body: { reason: 'Reason', resolution: 'reanalyse', fields: [] },
        idempotencyKey: '00000000-0000-4000-8000-0000000000b3',
        actor,
        requestId: 'request-1',
        correlationId: 'correlation-1',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('F28 replay verification fixtures', () => {
  it('checks in valid supported, disputed and insufficient reviewer records', () => {
    const files = ['supported', 'disputed', 'insufficient'];
    const records = files.map((name) => {
      const raw = JSON.parse(
        fs.readFileSync(
          path.join(root, 'fixtures/replay/v1/verification', `${name}.json`),
          'utf8',
        ),
      );
      const parsed = ReplayRecordSchema.parse(raw);
      expect(parsed.request.role).toBe('verify');
      expect(parsed.request.outputSchemaId).toBe('verification.review.v1');
      expect(parsed.request.allowedToolNames).toEqual([]);
      expect(ReviewerOutputSchema.safeParse(parsed.outcome.kind === 'success' ? parsed.outcome.output : null).success).toBe(true);
      return parsed;
    });
    expect(records.map((record) => record.recordId)).toEqual([
      'verification-supported',
      'verification-disputed',
      'verification-insufficient',
    ]);
    const adapter = new ReplayAdapter(records);
    expect(adapter.size).toBe(3);
    const request = buildReviewRequest(reviewInput());
    expect(request.role).toBe('verify');
  });
});
