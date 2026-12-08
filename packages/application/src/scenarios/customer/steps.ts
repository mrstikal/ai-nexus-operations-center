import type {
  ActionPlanItem,
  Actor,
  CustomerClaim,
  CustomerContextResponse,
  CustomerInvestigation,
  CustomerResolutionKind,
  GatewayRequest,
  GatewayResult,
  KnowledgeChunk,
} from '@nexus/contracts';
import { CustomerClaimSchema } from '@nexus/contracts';
import type { EnterpriseReadPort } from '../../ports/enterprise.js';
import type { KnowledgeRetriever } from '../../ports/knowledge.js';
import type { ModelGatewayPort } from '../../ports/model-gateway.js';
import type { ProposalService } from '../../actions/proposals.js';
import type { ActionExecutor } from '../../actions/executor.js';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import {
  investigateCustomerClaim,
  type CustomerBillingEvidence,
  type CustomerLinkedEvidencePort,
} from './investigation.js';
import type { CustomerLinkedCasePort } from './linked-case-coordinator.js';
import {
  linkedChildEscalationReason,
  type LinkedEntityRef,
} from '../../cases/links.js';
import type {
  StepExecution,
  WorkflowDefinition,
  WorkflowTrigger,
} from '../../workflows/definitions.js';
import {
  CUSTOMER_RESPONSE_SCHEMA_ID,
  CUSTOMER_TRIGGER_EVENT,
  CUSTOMER_WORKFLOW_NAME,
  CUSTOMER_WORKFLOW_VERSION,
  buildCustomerClaims,
  buildCustomerResponseMessages,
  composeCustomerMessageParts,
  customerEscalationPrompt,
  customerMessagePayload,
  customerResolutionPayload,
  verifyCustomerResponse,
  type CustomerInvestigationArtifact,
  type CustomerOrderLineFact,
  type CustomerResponseArtifact,
  type CustomerResponseDraftOutput,
} from './response.js';

const MAX_EXECUTION_POLLS = 120;
const CUSTOMER_READ_TIMEOUT_MS = 5_000;

export interface CustomerWorkflowStore {
  loadClaim(sandboxId: string, caseId: string): Promise<CustomerClaim | null>;
  findBillingEvidence(input: {
    readonly sandboxId: string;
    readonly customerId: string;
    readonly salesOrderId: string;
  }): Promise<CustomerBillingEvidence | null>;
  ensureBudgetAccount(sandboxId: string, runId: string): Promise<string>;
  saveArtifact(input: {
    readonly sandboxId: string;
    readonly caseId: string;
    readonly runId: string;
    readonly kind:
      | 'enterprise_snapshot'
      | 'calculation'
      | 'ai_recommendation'
      | 'human_input'
      | 'reconciliation_report';
    readonly capturedFacts: Record<string, unknown>;
    readonly sourceRef?: {
      readonly system: 'enterprise' | 'nexus';
      readonly type: string;
      readonly id: string;
      readonly version: number;
    } | null;
    readonly requestId: string;
    readonly correlationId: string;
    readonly actor: Actor;
  }): Promise<string>;
  loadArtifact(
    sandboxId: string,
    evidenceId: string,
  ): Promise<{ readonly kind: string; readonly capturedFacts: Record<string, unknown> } | null>;
  loadRunArtifact(
    sandboxId: string,
    runId: string,
    artifact: string,
  ): Promise<Record<string, unknown> | null>;
  proposalState(
    sandboxId: string,
    proposalId: string,
  ): Promise<{ readonly status: string; readonly revisionId: string | null } | null>;
  executionStates(
    sandboxId: string,
    actionRevisionId: string,
  ): Promise<readonly string[]>;
  appendSummary(input: {
    readonly sandboxId: string;
    readonly caseId: string;
    readonly runId: string;
    readonly requestId: string;
    readonly correlationId: string;
    readonly details: Record<string, string>;
  }): Promise<void>;
}

export interface CustomerReviewPort {
  review(input: {
    readonly sandboxId: string;
    readonly caseId: string;
    readonly runId: string;
    readonly budgetAccountId: string;
    readonly artifact: CustomerInvestigationArtifact;
    readonly draft: CustomerResponseDraftOutput;
    readonly claimIds: readonly string[];
    readonly allowedEvidenceIds: readonly string[];
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly status: 'supported' | 'disputed' | 'insufficient' | 'unavailable';
    readonly findings: readonly {
      readonly code: string;
      readonly evidenceIds: readonly string[];
    }[];
    readonly evidenceIds: readonly string[];
    readonly blockedReason: string | null;
  }>;
}

export interface CustomerWorkflowDependencies {
  readonly store: CustomerWorkflowStore;
  readonly enterprise: Pick<EnterpriseReadPort, 'getCustomerContext' | 'getInventory'>;
  readonly gateway: ModelGatewayPort;
  readonly policySource: {
    load(): Promise<{
      readonly bundle: { readonly revision: string; readonly policyId: string };
      readonly contentHash: string;
    }>;
  };
  readonly proposals: Pick<ProposalService, 'createWorkflow'>;
  readonly retriever?: KnowledgeRetriever;
  readonly reviewer?: CustomerReviewPort;
  readonly executor?: Pick<ActionExecutor, 'processOnce' | 'preflight'>;
  readonly linkedCases?: CustomerLinkedCasePort;
}

export {
  CUSTOMER_RESPONSE_SCHEMA_ID,
  CUSTOMER_TRIGGER_EVENT,
  CUSTOMER_WORKFLOW_NAME,
  CUSTOMER_WORKFLOW_VERSION,
} from './response.js';

function output(
  value: Record<string, string | number | boolean | null>,
  evidenceRefs: readonly string[] = [],
): StepExecution {
  return { status: 'succeeded', output: value, evidenceRefs: [...evidenceRefs] };
}

function wait(
  prompt: string,
  value: Record<string, string | number | boolean | null> = {},
): StepExecution {
  return {
    status: 'waiting',
    wait: { kind: 'human_input', prompt: prompt.slice(0, 2000) },
    output: value,
    evidenceRefs: [],
  };
}

function failure(errorClass: string): StepExecution {
  return { status: 'permanent_failure', errorClass, evidenceRefs: [] };
}

function retry(errorClass: string): StepExecution {
  return { status: 'retryable_failure', errorClass, evidenceRefs: [] };
}

function deterministicUuid(value: string): string {
  const hex = canonicalJsonSha256(value);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function enterpriseOptions(context: { readonly sandboxId: string; readonly runId: string }) {
  return {
    sandboxId: context.sandboxId,
    correlationId: context.runId,
    timeoutMs: CUSTOMER_READ_TIMEOUT_MS,
  };
}

function lineFacts(context: CustomerContextResponse): CustomerOrderLineFact[] {
  const returned = new Map<string, number>();
  const damaged = new Map<string, number>();
  for (const authorization of context.returnAuthorizations) {
    for (const line of authorization.lines) {
      returned.set(
        line.salesOrderLineId,
        (returned.get(line.salesOrderLineId) ?? 0) + line.quantity,
      );
      if (line.reason === 'damaged') {
        damaged.set(
          line.salesOrderLineId,
          (damaged.get(line.salesOrderLineId) ?? 0) + line.quantity,
        );
      }
    }
  }
  const replaced = new Map<string, number>();
  for (const shipment of context.replacementShipments) {
    for (const line of shipment.lines) {
      replaced.set(
        line.salesOrderLineId,
        (replaced.get(line.salesOrderLineId) ?? 0) + line.quantity,
      );
    }
  }
  const order = context.salesOrder;
  if (order === null) {
    return [];
  }
  return order.lines.map((line) => ({
    lineId: line.lineId,
    lineNumber: line.lineNumber,
    productId: line.product.id,
    productSku: line.product.sku,
    quantity: line.quantity,
    returnedQuantity: returned.get(line.lineId) ?? 0,
    damagedQuantity: damaged.get(line.lineId) ?? 0,
    replacedQuantity: replaced.get(line.lineId) ?? 0,
  }));
}

function investigationArtifact(input: {
  readonly claim: CustomerClaim;
  readonly investigation: CustomerInvestigation;
  readonly context: CustomerContextResponse;
  readonly billing: CustomerBillingEvidence | null;
}): CustomerInvestigationArtifact {
  const order = input.context.salesOrder;
  if (order === null) {
    throw new Error('Exact customer identity without a sales order');
  }
  return {
    artifact: 'customer_investigation',
    claim: input.claim,
    investigation: input.investigation,
    customer: {
      id: input.context.customer.id,
      reference: input.context.customer.reference,
      name: input.context.customer.name,
      status: input.context.customer.status,
      version: input.context.customer.version,
    },
    order: {
      id: order.id,
      reference: order.reference,
      status: order.status,
      version: order.version,
      promisedDeliveryAt: order.promisedDeliveryAt,
      shippedAt: order.shippedAt,
      deliveredAt: order.deliveredAt,
      contractualPenaltyDailyMinor: order.contractualPenaltyDailyMinor,
      contractualPenaltyCapMinor: order.contractualPenaltyCapMinor,
      lines: lineFacts(input.context),
    },
    deliveryAddress:
      input.context.deliveryAddress === null
        ? null
        : {
            id: input.context.deliveryAddress.id,
            version: input.context.deliveryAddress.version,
          },
    billing:
      input.billing === null
        ? null
        : {
            reportId: input.billing.reportId,
            reportHash: input.billing.reportHash,
            invoiceId: input.billing.invoiceId,
            invoiceVersion: input.billing.invoiceVersion,
            amountMinor: input.billing.amountMinor,
          },
    linkedEvidenceIds: [...input.investigation.linkedEvidenceIds],
  };
}

function resolutionKind(
  investigation: CustomerInvestigation,
): CustomerResolutionKind {
  return (
    investigation.resolutions.find((option) => option.eligible)?.kind ??
    'escalation'
  );
}

function actionKind(investigation: CustomerInvestigation): string | null {
  return (
    investigation.resolutions.find((option) => option.eligible)
      ?.allowedActionKind ?? null
  );
}

export function createCustomerWorkflowDefinition(
  dependencies: CustomerWorkflowDependencies,
): WorkflowDefinition {
  const { store, enterprise, gateway, proposals } = dependencies;

  const classifyStep: WorkflowDefinition['steps'][number] = {
    key: 'classify_request',
    kind: 'pure',
    dependsOn: [],
    maxAttempts: 2,
    execute: async (context) => {
      const loaded = await store.loadClaim(context.sandboxId, context.caseId);
      if (loaded === null) {
        return wait(
          'Provide the customer request intake fields: intent, message, customer_reference, optional order_reference, requested_quantity and address fields.',
          { missingFields: 'customer_claim' },
        );
      }
      const parsed = CustomerClaimSchema.safeParse(loaded);
      if (!parsed.success) {
        return failure('INVALID_CUSTOMER_CLAIM');
      }
      const claim = parsed.data;
      const evidenceId = await store.saveArtifact({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        kind: 'human_input',
        capturedFacts: {
          // A workflow snapshot, deliberately distinct from the operator's
          // persisted `customer_claim` intake so it can never shadow a later
          // clarification in the shared human-input fields.
          artifact: 'customer_claim_snapshot',
          claim,
          requestId: context.runId,
        },
        sourceRef: null,
        requestId: context.runId,
        correlationId: context.runId,
        actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
      });
      return output(
        {
          claimEvidenceId: evidenceId,
          intent: claim.intent,
          customerReference: claim.customerReference ?? '',
          orderReference: claim.orderReference ?? '',
          requestedQuantity: claim.requestedQuantity ?? null,
          hasAddress: claim.address === undefined ? false : true,
          requestReference: claim.requestId,
        },
        [evidenceId],
      );
    },
  };

  const investigateStep: WorkflowDefinition['steps'][number] = {
    key: 'investigate',
    kind: 'read',
    dependsOn: ['classify_request'],
    maxAttempts: 3,
    timeoutMs: 20_000,
    execute: async (context) => {
      const claimEvidenceId = String(
        context.dependencies['classify_request']?.['claimEvidenceId'] ?? '',
      );
      const claimRecord = await store.loadArtifact(
        context.sandboxId,
        claimEvidenceId,
      );
      // Re-read live operator intake on every execution, exactly like the
      // supply workflow re-reads its human input. `classify_request` is skipped
      // when it already succeeded, so the saved artifact may be stale after a
      // clarification wait.
      const liveClaim = await store.loadClaim(context.sandboxId, context.caseId);
      const claim =
        liveClaim ?? (claimRecord?.capturedFacts['claim'] as unknown);
      const parsed = CustomerClaimSchema.safeParse(claim);
      if (!parsed.success) {
        return failure('CUSTOMER_CLAIM_MISSING');
      }
      if (parsed.data.customerReference === undefined) {
        return wait(
          'Provide the exact customer reference; name similarity is never accepted and no action or message can be proposed without an exact identity.',
          { status: 'needs_input', reason: 'customer_reference_required' },
        );
      }
      let customerContext: CustomerContextResponse;
      try {
        customerContext = await enterprise.getCustomerContext(
          {
            customerReference: parsed.data.customerReference as string,
            ...(parsed.data.orderReference === undefined
              ? {}
              : { salesOrderReference: parsed.data.orderReference }),
          },
          enterpriseOptions(context),
        );
      } catch (error) {
        const code =
          error !== null && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code ?? '')
            : '';
        if (code === 'NOT_FOUND' || code === 'CONFLICT') {
          const reason = code === 'CONFLICT' ? 'identity_conflict' : 'customer_not_found';
          await store.saveArtifact({
            sandboxId: context.sandboxId,
            caseId: context.caseId,
            runId: context.runId,
            kind: 'calculation',
            capturedFacts: {
              artifact: 'customer_investigation',
              claim: parsed.data,
              investigation: {
                requestId: parsed.data.requestId,
                intent: parsed.data.intent,
                status: 'needs_input',
                identityMatch: 'unknown',
                customerId: null,
                salesOrderId: null,
                candidateCustomerIds: [],
                candidateOrderIds: [],
                resolutions: [],
                impacts: {
                  lateCalendarDays: 0,
                  delayPenaltyMinor: null,
                  returnQuantity: null,
                  replacementQuantity: null,
                  availableStock: null,
                  billingDiscrepancyMinor: null,
                  deliveryAddressConfirmed: false,
                },
                missingFields: ['customerReference'],
                dependency: null,
                linkedEvidenceIds: [],
                contextCapturedAt: null,
                reason,
              },
              customer: null,
              order: null,
              deliveryAddress: null,
              billing: null,
              linkedEvidenceIds: [],
              requestId: context.runId,
            },
            sourceRef: null,
            requestId: context.runId,
            correlationId: context.runId,
            actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
          });
          return wait(
            claimIntentPrompt(parsed.data.intent, reason),
            { status: 'needs_input', reason: code },
          );
        }
        return retry('CUSTOMER_CONTEXT_UNAVAILABLE');
      }
      const linked: CustomerLinkedEvidencePort = {
        findBillingEvidence: (input) => store.findBillingEvidence(input),
      };
      const investigation = await investigateCustomerClaim(
        parsed.data,
        {
          sandboxId: context.sandboxId,
          correlationId: context.runId,
          timeoutMs: CUSTOMER_READ_TIMEOUT_MS,
        },
        { enterprise: enterprise as Pick<EnterpriseReadPort, 'getCustomerContext' | 'getInventory'>, linkedEvidence: linked },
      );
      if (
        investigation.status !== 'ready' ||
        investigation.customerId === null ||
        investigation.salesOrderId === null
      ) {
        const dependency = investigation.dependency;
        const linkedCases = dependencies.linkedCases;
        const entityRef: LinkedEntityRef | null =
          investigation.salesOrderId === null
            ? null
            : {
                system: 'enterprise',
                type: 'sales_order',
                id: investigation.salesOrderId,
              };
        const saveDisplayArtifact = async (): Promise<void> => {
          const orderView =
            investigation.salesOrderId === null || customerContext.salesOrder === null
              ? null
              : {
                  id: customerContext.salesOrder.id,
                  reference: customerContext.salesOrder.reference,
                  status: customerContext.salesOrder.status,
                  version: customerContext.salesOrder.version,
                  promisedDeliveryAt: customerContext.salesOrder.promisedDeliveryAt,
                  shippedAt: customerContext.salesOrder.shippedAt,
                  deliveredAt: customerContext.salesOrder.deliveredAt,
                  contractualPenaltyDailyMinor:
                    customerContext.salesOrder.contractualPenaltyDailyMinor,
                  contractualPenaltyCapMinor:
                    customerContext.salesOrder.contractualPenaltyCapMinor,
                  lines: lineFacts(customerContext),
                };
          await store.saveArtifact({
            sandboxId: context.sandboxId,
            caseId: context.caseId,
            runId: context.runId,
            kind: 'calculation',
            capturedFacts: {
              artifact: 'customer_investigation',
              claim: parsed.data,
              investigation,
              customer: {
                id: customerContext.customer.id,
                reference: customerContext.customer.reference,
                name: customerContext.customer.name,
                status: customerContext.customer.status,
                version: customerContext.customer.version,
              },
              order: orderView,
              deliveryAddress:
                customerContext.deliveryAddress === null
                  ? null
                  : {
                      id: customerContext.deliveryAddress.id,
                      version: customerContext.deliveryAddress.version,
                    },
              billing: null,
              linkedEvidenceIds: [...investigation.linkedEvidenceIds],
              requestId: context.runId,
            },
            sourceRef: null,
            requestId: context.runId,
            correlationId: context.runId,
            actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
          });
        };
        if (
          investigation.status === 'dependency_required' &&
          dependency !== null &&
          linkedCases !== undefined &&
          entityRef !== null
        ) {
          const ensured = await linkedCases.ensureChild({
            sandboxId: context.sandboxId,
            rootCaseId: context.caseId,
            parentRunId: context.runId,
            childType: dependency.caseType,
            entityRef,
            dependency,
            correlationId: context.runId,
            requestId: context.runId,
          });
          if (ensured.kind === 'pending') {
            return retry('LINKED_CASE_RUN_PENDING');
          }
          await saveDisplayArtifact();
          if (ensured.kind === 'depth_exceeded') {
            return wait(
              `Linked-case depth limit reached; a further child case would exceed depth one. No child was created. Resolve the request explicitly.`.slice(
                0,
                2000,
              ),
              { status: 'escalate', reason: 'dependency_depth_exceeded' },
            );
          }
          if (ensured.kind === 'closed') {
            return wait(
              linkedChildEscalationReason(ensured.status, ensured.childCaseId),
              {
                status: 'escalate',
                reason: 'linked_case_closed_without_support',
                childCaseId: ensured.childCaseId,
              },
            );
          }
          await store.saveArtifact({
            sandboxId: context.sandboxId,
            caseId: context.caseId,
            runId: context.runId,
            kind: 'calculation',
            capturedFacts: {
              artifact: 'customer_linked_dependency',
              requestId: context.runId,
              childType: dependency.caseType,
              childCaseId: ensured.childCaseId,
              childTriggerEventId: ensured.childTriggerEventId,
              reused: ensured.reused,
              entityRef,
              reason: dependency.reason,
            },
            sourceRef: null,
            requestId: context.runId,
            correlationId: context.runId,
            actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
          });
          return {
            status: 'waiting',
            wait: {
              kind: 'dependency',
              childCaseId: ensured.childCaseId,
              childTriggerEventId: ensured.childTriggerEventId,
            },
            output: {
              status: 'waiting_dependency',
              reason: dependency.reason,
              childType: dependency.caseType,
              childCaseId: ensured.childCaseId,
            },
            evidenceRefs: [],
          };
        }
        await saveDisplayArtifact();
        return wait(
          customerEscalationPrompt({
            status: investigation.status,
            reason: investigation.reason,
            missingFields: investigation.missingFields,
          }),
          {
            status: investigation.status,
            reason: investigation.reason ?? '',
            resolutionKind: 'escalation',
          },
        );
      }
      const billing =
        parsed.data.intent === 'billing_discrepancy'
          ? await store.findBillingEvidence({
              sandboxId: context.sandboxId,
              customerId: investigation.customerId,
              salesOrderId: investigation.salesOrderId,
            })
          : null;
      const artifact = investigationArtifact({
        claim: parsed.data,
        investigation,
        context: customerContext,
        billing,
      });
      const evidenceId = await store.saveArtifact({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        kind: 'calculation',
        capturedFacts: { ...artifact, requestId: context.runId },
        sourceRef: {
          system: 'enterprise',
          type: 'sales_order',
          id: artifact.order.id,
          version: artifact.order.version,
        },
        requestId: context.runId,
        correlationId: context.runId,
        actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
      });
      // A customer message targets the customer entity. The proposal service
      // requires an evidence row that binds that exact enterprise entity
      // version; the sales-order investigation evidence does not cover it.
      const customerEvidenceId = await store.saveArtifact({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        kind: 'enterprise_snapshot',
        capturedFacts: {
          artifact: 'customer_identity_snapshot',
          customer: artifact.customer,
          requestId: context.runId,
        },
        sourceRef: {
          system: 'enterprise',
          type: 'customer',
          id: artifact.customer.id,
          version: artifact.customer.version,
        },
        requestId: context.runId,
        correlationId: context.runId,
        actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
      });
      // The shared simulator models a customer delivery as the delivered sales
      // order, but the return/replacement payload names it explicitly. Bind
      // that exact entity/version so plan validation and dispatch agree.
      const deliveryEvidenceId =
        artifact.order.deliveredAt === null
          ? null
          : await store.saveArtifact({
              sandboxId: context.sandboxId,
              caseId: context.caseId,
              runId: context.runId,
              kind: 'enterprise_snapshot',
              capturedFacts: {
                artifact: 'customer_delivery_snapshot',
                delivery: {
                  orderId: artifact.order.id,
                  status: artifact.order.status,
                  deliveredAt: artifact.order.deliveredAt,
                  version: artifact.order.version,
                },
                requestId: context.runId,
              },
              sourceRef: {
                system: 'enterprise',
                type: 'delivery',
                id: artifact.order.id,
                version: artifact.order.version,
              },
              requestId: context.runId,
              correlationId: context.runId,
              actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
            });
      return output(
        {
          investigationEvidenceId: evidenceId,
          customerEvidenceId,
          deliveryEvidenceId,
          resolutionKind: resolutionKind(investigation),
          actionKind: actionKind(investigation) ?? '',
          quantity: investigation.resolutions.find((option) => option.eligible)?.quantity ?? null,
          amountMinor:
            investigation.resolutions.find((option) => option.eligible)?.amountMinor ?? null,
          customerId: investigation.customerId,
          salesOrderId: investigation.salesOrderId,
          status: investigation.status,
        },
        [evidenceId, customerEvidenceId, ...(deliveryEvidenceId === null ? [] : [deliveryEvidenceId])],
      );
    },
  };

  const policyStep: WorkflowDefinition['steps'][number] = {
    key: 'retrieve_policy',
    kind: 'read',
    dependsOn: ['investigate'],
    maxAttempts: 1,
    timeoutMs: 10_000,
    execute: async (context) => {
      const policy = await dependencies.policySource.load();
      let chunks: readonly KnowledgeChunk[] = [];
      if (dependencies.retriever) {
        try {
          const budgetAccountId = await store.ensureBudgetAccount(
            context.sandboxId,
            context.runId,
          );
          const search = await dependencies.retriever.search({
            sandboxId: context.sandboxId,
            // The lexical port requires every term in one chunk. Two terms that
            // occur together in the communications/approval policy section keep
            // the retrieval high-signal without depending on intent-specific
            // wording that the canonical policy does not contain.
            query: 'customer approval',
            limit: 6,
            policyId: policy.bundle.policyId,
            budgetAccountId,
            workflowRunId: context.runId,
          });
          chunks = search.chunks;
        } catch {
          chunks = [];
        }
      }
      const ids = [...new Set(chunks.map((chunk) => chunk.evidenceId))];
      return output({
        policyRevision: policy.bundle.revision,
        policyContentHash: policy.contentHash,
        policyEvidenceIds: ids.join(','),
      });
    },
  };

  const composeStep: WorkflowDefinition['steps'][number] = {
    key: 'compose_response',
    kind: 'read',
    dependsOn: ['investigate', 'retrieve_policy'],
    maxAttempts: 1,
    timeoutMs: 30_000,
    execute: async (context) => {
      const investigationEvidenceId = String(
        context.dependencies['investigate']?.['investigationEvidenceId'] ?? '',
      );
      const record = await store.loadArtifact(
        context.sandboxId,
        investigationEvidenceId,
      );
      if (!record) {
        return failure('CUSTOMER_INVESTIGATION_MISSING');
      }
      const artifact = record.capturedFacts as unknown as CustomerInvestigationArtifact;
      const policyIds = String(
        context.dependencies['retrieve_policy']?.['policyEvidenceIds'] ?? '',
      )
        .split(',')
        .filter((value) => value !== '');
      const policyTexts: string[] = [];
      for (const evidenceId of policyIds) {
        const evidence = await store.loadArtifact(context.sandboxId, evidenceId);
        const facts = evidence?.capturedFacts as { text?: unknown } | undefined;
        if (typeof facts?.text === 'string') {
          policyTexts.push(facts.text);
        }
      }
      policyTexts.sort((left, right) => left.localeCompare(right));
      const claimEvidenceIds = [...new Set([
        String(context.dependencies['classify_request']?.['claimEvidenceId'] ?? ''),
        investigationEvidenceId,
        ...policyIds,
        ...artifact.linkedEvidenceIds,
      ].filter((value) => value !== ''))];
      const claims = buildCustomerClaims(artifact, claimEvidenceIds);
      const budgetAccountId = await store.ensureBudgetAccount(
        context.sandboxId,
        context.runId,
      );
      const request: GatewayRequest = {
        role: 'write',
        capabilities: ['structured_json'],
        messages: buildCustomerResponseMessages({ artifact, claims, policyTexts }),
        outputSchemaId: CUSTOMER_RESPONSE_SCHEMA_ID,
        allowedToolNames: [],
        workflowRunId: context.runId,
        budgetAccountId,
        maxOutputTokens: 800,
        stream: false,
      };
      let result: GatewayResult;
      try {
        result = await gateway.invoke(request);
      } catch {
        return retry('MODEL_UNAVAILABLE');
      }
      if (!result.ok) {
        return failure(`MODEL_${result.code}`);
      }
      const draft = result.output as unknown as CustomerResponseDraftOutput;
      const artifactOut: CustomerResponseArtifact = {
        artifact: 'customer_response',
        subject: draft.subject.slice(0, 200),
        intro: draft.intro.slice(0, 1000),
        closing: draft.closing.slice(0, 1000),
        claimIds: claims.map((claim) => claim.claimId),
        claims: claims.map((claim) => ({
          claimId: claim.claimId,
          kind: claim.kind,
          value: claim.value,
          text: claim.text,
        })),
        parts: composeCustomerMessageParts({ draft, claims }),
        policyEvidenceIds: policyIds,
        mode: result.provider === 'replay' ? 'replay' : 'live',
        model: {
          provider: result.provider,
          model: result.model,
          cost: result.cost,
        },
      };
      const evidenceId = await store.saveArtifact({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        kind: 'ai_recommendation',
        capturedFacts: { ...artifactOut, requestId: context.runId },
        sourceRef: null,
        requestId: context.runId,
        correlationId: context.runId,
        actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
      });
      return output(
        {
          draftEvidenceId: evidenceId,
          subject: artifactOut.subject,
          claimCount: claims.length,
          mode: artifactOut.mode,
        },
        [evidenceId],
      );
    },
  };

  const verifyStep: WorkflowDefinition['steps'][number] = {
    key: 'verify_response',
    kind: 'pure',
    dependsOn: ['investigate', 'compose_response'],
    maxAttempts: 1,
    execute: async (context) => {
      const draftEvidenceId = String(
        context.dependencies['compose_response']?.['draftEvidenceId'] ?? '',
      );
      const investigationEvidenceId = String(
        context.dependencies['investigate']?.['investigationEvidenceId'] ?? '',
      );
      const draftRecord = await store.loadArtifact(
        context.sandboxId,
        draftEvidenceId,
      );
      const investigationRecord = await store.loadArtifact(
        context.sandboxId,
        investigationEvidenceId,
      );
      if (!draftRecord || !investigationRecord) {
        return failure('CUSTOMER_DRAFT_MISSING');
      }
      const draft = draftRecord.capturedFacts as unknown as CustomerResponseArtifact;
      const artifact =
        investigationRecord.capturedFacts as unknown as CustomerInvestigationArtifact;
      const deterministic = verifyCustomerResponse({
        subject: draft.subject,
        intro: draft.intro,
        closing: draft.closing,
      });
      if (!deterministic.ok) {
        return failure(
          `RESPONSE_UNSUPPORTED:${deterministic.findings
            .map((finding) => finding.code)
            .slice(0, 3)
            .join('+')}`,
        );
      }
      let reviewStatus: string = 'not_required';
      if (dependencies.reviewer) {
        const budgetAccountId = await store.ensureBudgetAccount(
          context.sandboxId,
          context.runId,
        );
        const review = await dependencies.reviewer.review({
          sandboxId: context.sandboxId,
          caseId: context.caseId,
          runId: context.runId,
          budgetAccountId,
          artifact,
          draft: {
            subject: draft.subject,
            intro: draft.intro,
            closing: draft.closing,
          },
          claimIds: draft.claimIds,
          allowedEvidenceIds: [
            ...new Set([
              ...artifact.linkedEvidenceIds,
              ...draft.policyEvidenceIds,
              investigationEvidenceId,
              draftEvidenceId,
            ]),
          ],
          signal: context.signal,
        });
        reviewStatus = review.status;
        if (review.status !== 'supported') {
          const codes = review.findings
            .slice(0, 3)
            .map((finding) => finding.code)
            .join(', ');
          return wait(
            `Independent review ${review.status}${review.blockedReason === null ? '' : `: ${review.blockedReason}`}. Findings: ${
              codes === '' ? 'none' : codes
            }. The customer message and action were not proposed.`.slice(0, 2000),
            { status: 'review_blocked', reviewStatus },
          );
        }
        return output({
          verified: true,
          reviewStatus,
          reviewEvidenceIds: review.evidenceIds.join(','),
        });
      }
      return output({ verified: true, reviewStatus });
    },
  };

  const proposeStep: WorkflowDefinition['steps'][number] = {
    key: 'propose',
    kind: 'external',
    dependsOn: ['classify_request', 'investigate', 'compose_response', 'verify_response', 'retrieve_policy'],
    maxAttempts: 1,
    execute: async (context) => {
      const existing = await store.loadRunArtifact(
        context.sandboxId,
        context.runId,
        'customer_proposal',
      );
      if (existing && (context.resumeCause === 'approval_completed' || context.resumeCause === 'human_input')) {
        const proposalId = String(existing['proposalId'] ?? '');
        const state = await store.proposalState(context.sandboxId, proposalId);
        const revisionId =
          state?.revisionId ?? String(existing['actionRevisionId'] ?? '');
        if (state?.status === 'approved') {
          return output({
            proposalId,
            actionRevisionId: revisionId,
            action: 'approved',
            itemCount: Number(existing['itemCount'] ?? 0),
            resolutionSucceeded: false,
          });
        }
        if (
          state?.status === 'rejected' ||
          state?.status === 'expired' ||
          state?.status === 'superseded'
        ) {
          return failure('PROPOSAL_NOT_APPROVED');
        }
        return {
          status: 'waiting',
          wait: {
            kind: 'approval',
            proposalId,
            actionRevisionId: revisionId,
          },
          output: {
            proposalId,
            actionRevisionId: revisionId,
            action: 'waiting',
            itemCount: Number(existing['itemCount'] ?? 0),
            resolutionSucceeded: false,
          },
          evidenceRefs: [],
        };
      }
      const investigationEvidenceId = String(
        context.dependencies['investigate']?.['investigationEvidenceId'] ?? '',
      );
      const claimEvidenceId = String(
        context.dependencies['classify_request']?.['claimEvidenceId'] ?? '',
      );
      const draftEvidenceId = String(
        context.dependencies['compose_response']?.['draftEvidenceId'] ?? '',
      );
      const customerEvidenceId = String(
        context.dependencies['investigate']?.['customerEvidenceId'] ?? '',
      );
      const deliveryEvidenceId = String(
        context.dependencies['investigate']?.['deliveryEvidenceId'] ?? '',
      );
      const investigationRecord = await store.loadArtifact(
        context.sandboxId,
        investigationEvidenceId,
      );
      const draftRecord = await store.loadArtifact(
        context.sandboxId,
        draftEvidenceId,
      );
      if (!investigationRecord || !draftRecord) {
        return failure('CUSTOMER_DRAFT_MISSING');
      }
      const artifact =
        investigationRecord.capturedFacts as unknown as CustomerInvestigationArtifact;
      const draft = draftRecord.capturedFacts as unknown as CustomerResponseArtifact;
      const resolution = customerResolutionPayload(artifact);
      if (resolution.kind === 'escalation') {
        return wait(
          customerEscalationPrompt({
            status: 'escalate',
            reason: resolution.reason,
            missingFields: [],
          }),
          { status: 'escalate', reason: resolution.reason },
        );
      }
      const policyIds = String(
        context.dependencies['retrieve_policy']?.['policyEvidenceIds'] ?? '',
      )
        .split(',')
        .filter((value) => value !== '');
      const evidenceIds = [
        ...new Set([
          claimEvidenceId,
          investigationEvidenceId,
          draftEvidenceId,
          customerEvidenceId,
          deliveryEvidenceId,
          ...policyIds,
          ...artifact.linkedEvidenceIds,
        ]),
      ].filter((value) => value !== '');
      const claims = draft.claims.map((claim, index) => ({
        claimId: claim.claimId,
        alias: `claim-${index + 1}`,
        kind: claim.kind,
        value: claim.value,
        text: claim.text,
        evidenceIds: artifact.linkedEvidenceIds,
      }));
      const message = customerMessagePayload({
        artifact,
        draft,
        claims,
      });
      const items: Array<{
        target: ActionPlanItem['target'];
        evidenceIds: string[];
        payload: ActionPlanItem['payload'];
        dependsOn: number[];
      }> = [];
      let resolutionIndex: number | null = null;
      if (resolution.kind === 'action') {
        items.push({
          target: resolution.target,
          evidenceIds,
          payload: resolution.payload,
          dependsOn: [],
        });
        resolutionIndex = items.length - 1;
      }
      items.push({
        target: message.recipient,
        evidenceIds,
        payload: message,
        dependsOn: resolutionIndex === null ? [] : [resolutionIndex],
      });
      let detail;
      try {
        detail = await proposals.createWorkflow({
          caseId: context.caseId,
          items,
          rationale: `Customer ${artifact.investigation.intent} response for order ${artifact.order.reference}`,
          idempotencyKey: deterministicUuid(
            `${context.runId}:${context.stepKey}:${investigationEvidenceId}`,
          ),
          actor: {
            kind: 'workflow',
            id: CUSTOMER_WORKFLOW_NAME,
            roles: ['operator'],
          },
          requestId: context.runId,
          correlationId: context.runId,
        });
      } catch {
        return failure('PROPOSE_FAILED');
      }
      const proposalEvidenceId = await store.saveArtifact({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        kind: 'ai_recommendation',
        capturedFacts: {
          artifact: 'customer_proposal',
          proposalId: detail.proposal.id,
          actionRevisionId: detail.revision.id,
          planHash: detail.revision.planHash,
          itemCount: items.length,
          resolutionKind: resolutionKind(artifact.investigation),
          actionKind: actionKind(artifact.investigation) ?? '',
          hasMessage: true,
          requestId: context.runId,
        },
        sourceRef: null,
        requestId: context.runId,
        correlationId: context.runId,
        actor: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
      });
      return {
        status: 'waiting',
        wait: {
          kind: 'approval',
          proposalId: detail.proposal.id,
          actionRevisionId: detail.revision.id,
        },
        output: {
          proposalId: detail.proposal.id,
          actionRevisionId: detail.revision.id,
          action: 'waiting',
          itemCount: items.length,
          proposalEvidenceId,
          resolutionSucceeded: false,
        },
        evidenceRefs: [proposalEvidenceId],
      };
    },
  };

  const executeStep: WorkflowDefinition['steps'][number] = {
    key: 'execute',
    kind: 'read',
    dependsOn: ['propose'],
    maxAttempts: 2,
    timeoutMs: 120_000,
    execute: async (context) => {
      const proposalId = String(
        context.dependencies['propose']?.['proposalId'] ?? '',
      );
      const actionRevisionId = String(
        context.dependencies['propose']?.['actionRevisionId'] ?? '',
      );
      const plannedItems = Number(
        context.dependencies['propose']?.['itemCount'] ?? 0,
      );
      if (
        proposalId === '' ||
        actionRevisionId === '' ||
        dependencies.executor === undefined
      ) {
        return output({ execution: 'not_required', succeededItems: 0, plannedItems });
      }
      let stalled = 0;
      for (let poll = 0; poll < MAX_EXECUTION_POLLS; poll += 1) {
        const progressed = await dependencies.executor.processOnce();
        const states = await store.executionStates(
          context.sandboxId,
          actionRevisionId,
        );
        const succeededItems = states.filter((state) => state === 'succeeded').length;
        if (
          states.length >= Math.max(1, plannedItems) &&
          states.every((state) => state === 'succeeded')
        ) {
          return output({
            execution: 'succeeded',
            succeededItems,
            plannedItems,
            resolutionSucceeded: succeededItems > 0,
          });
        }
        if (
          states.some(
            (state) =>
              state === 'unknown' ||
              state === 'permanent_failure' ||
              state === 'cancelled' ||
              state === 'retryable_failure',
          )
        ) {
          // A partially succeeded plan keeps its committed effects. The
          // dependent message must not be reported as sent.
          if (succeededItems > 0) {
            return {
              status: 'permanent_failure',
              errorClass: 'EXECUTION_PARTIAL_EFFECTS',
              output: {
                execution: 'partial',
                succeededItems,
                plannedItems,
                resolutionSucceeded: true,
              },
              evidenceRefs: [],
            };
          }
          return failure('EXECUTION_UNRESOLVED');
        }
        if (!progressed) {
          stalled += 1;
          const preflight = await dependencies.executor.preflight();
          if (preflight && !preflight.preflight.allowed) {
            return failure(`EXECUTION_BLOCKED_${preflight.preflight.reason}`);
          }
          if (stalled >= 10) {
            return retry('EXECUTION_STALLED');
          }
        } else {
          stalled = 0;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return retry('EXECUTION_PENDING');
    },
  };

  const summarizeStep: WorkflowDefinition['steps'][number] = {
    key: 'summarize',
    kind: 'pure',
    dependsOn: ['execute', 'investigate'],
    maxAttempts: 1,
    execute: async (context) => {
      const execution = String(
        context.dependencies['execute']?.['execution'] ?? 'unknown',
      );
      const resolution = String(
        context.dependencies['investigate']?.['resolutionKind'] ?? 'escalation',
      );
      await store.appendSummary({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        requestId: context.runId,
        correlationId: context.runId,
        details: {
          action: 'customer.workflow_summarized',
          outcome: execution,
          status: 'completed',
          reasonCode: resolution,
          evidenceId: String(
            context.dependencies['investigate']?.['investigationEvidenceId'] ?? '',
          ),
        },
      });
      return output({ outcome: execution, status: 'completed', resolutionKind: resolution });
    },
  };

  return {
    name: CUSTOMER_WORKFLOW_NAME,
    version: CUSTOMER_WORKFLOW_VERSION,
    activeMsLimit: 5 * 60 * 1000,
    deadlineMs: 48 * 60 * 60 * 1000,
    steps: [
      classifyStep,
      investigateStep,
      policyStep,
      composeStep,
      verifyStep,
      proposeStep,
      executeStep,
      summarizeStep,
    ],
  };
}

function claimIntentPrompt(intent: string, reason: string): string {
  return `Customer identity could not be resolved exactly (${reason}) for intent ${intent}. Provide the exact customer and order references; name similarity is never accepted. No action or message was proposed.`.slice(
    0,
    2000,
  );
}

export function createCustomerTriggerMap(): Record<
  string,
  readonly WorkflowTrigger[]
> {
  return {
    [CUSTOMER_TRIGGER_EVENT]: [
      {
        name: CUSTOMER_WORKFLOW_NAME,
        version: CUSTOMER_WORKFLOW_VERSION,
        match: (payload) => payload['scenario'] === 'customer',
      },
    ],
  };
}
