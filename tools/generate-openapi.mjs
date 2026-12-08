import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from '@asteasolutions/zod-to-openapi';

extendZodWithOpenApi(z);

const {
  ActionDraftItemSchema,
  ActionDraftPlanSchema,
  ActionExecutionSchema,
  ActionKindSchema,
  ActionPayloadSchema,
  ActionPlanItemSchema,
  ActionProposalCreateInputSchema,
  ActionProposalDetailSchema,
  ActionProposalEditInputSchema,
  ActionProposalListResponseSchema,
  ActionProposalProgressSchema,
  ActionProposalSchema,
  ActionRevisionRequestInputSchema,
  ActionRevisionRequestResponseSchema,
  ActionRevisionRequestSchema,
  ActionRevisionSchema,
  AdminLimitsViewSchema,
  AdminModelsViewSchema,
  AdminModelCatalogResponseSchema,
  ModelCatalogImportRequestSchema,
  AdminUsageViewSchema,
  AdminFailuresViewSchema,
  AdminFailureRetryResultSchema,
  EvaluationBaselineComparisonSchema,
  EvaluationCaseResultSchema,
  EvaluationDatasetCardSchema,
  EvaluationDatasetsViewSchema,
  EvaluationDetailViewSchema,
  EvaluationMetricResultSchema,
  EvaluationReportSchema,
  EvaluationRunListItemSchema,
  EvaluationStartRequestSchema,
  EvaluationSummarySchema,
  ApprovalDecisionRequestSchema,
  ApprovalDecisionResultSchema,
  ApprovalPreflightSchema,
  ActorSchema,
  ApprovalDecisionSchema,
  ApprovalQueueItemSchema,
  ApprovalQueueResponseSchema,
  AuthMeResponseSchema,
  AuthUserSchema,
  CaseDetailSchema,
  CaseHistoryResponseSchema,
  CaseIntakeRequestSchema,
  CaseIntakeResponseSchema,
  CaseIntakeSourceSchema,
  CaseListResponseSchema,
  CaseStatusSchema,
  CaseSummarySchema,
  CostSchema,
  CsrfResponseSchema,
  DeferredBindingSchema,
  DemoCatalogResponseSchema,
  DemoCatalogScenarioSchema,
  DemoCostLabelSchema,
  DemoDocumentMediaTypeSchema,
  DemoLaunchResponseSchema,
  DemoLaunchStatusSchema,
  SandboxResetLatestResponseSchema,
  SandboxResetResponseSchema,
  RetentionHoldCreateSchema,
  RetentionHoldListResponseSchema,
  RetentionHoldResponseSchema,
  RetentionRunRequestSchema,
  RetentionRunResponseSchema,
  StorageStatusResponseSchema,
  DashboardBriefingRequestSchema,
  DashboardBriefingSchema,
  DashboardSnapshotSchema,
  DemoScenarioIdSchema,
  DemoScenarioSchema,
  DemoSecurityVariantSchema,
  DocumentListResponseSchema,
  DocumentStatusSchema,
  DocumentUploadResponseSchema,
  DocumentVersionSchema,
  DocumentExtractionCorrectionRequestSchema,
  DocumentExtractionRevisionSchema,
  DocumentExtractionViewSchema,
  DocumentPagesResponseSchema,
  StructuredExtractionLatestResponseSchema,
  StructuredExtractionRequestSchema,
  StructuredExtractionResponseSchema,
  EntityRefSchema,
  ErrorCodeSchema,
  EvidenceKindSchema,
  EvidenceSchema,
  ExtractedFieldSchema,
  FieldSourceSchema,
  GatewayFailureSchema,
  GatewayRequestSchema,
  GatewayResultSchema,
  GatewaySuccessSchema,
  IdempotencyKeySchema,
  KnowledgeChunkLocatorSchema,
  KnowledgeChunkSchema,
  KnowledgeDocumentDetailSchema,
  KnowledgeDocumentSchema,
  KnowledgeIndexBatchLatestResponseSchema,
  KnowledgeIndexBatchRequestSchema,
  KnowledgeIndexBatchResponseSchema,
  KnowledgeIndexStatusSchema,
  KnowledgeIngestRequestSchema,
  KnowledgeIngestResponseSchema,
  KnowledgeListResponseSchema,
  KnowledgePublicationResponseSchema,
  KnowledgeQueryJobRequestSchema,
  KnowledgeQueryJobResponseSchema,
  KnowledgeRevokeRequestSchema,
  KnowledgeSearchRequestSchema,
  KnowledgeSearchResponseSchema,
  KnowledgeVersionSchema,
  VerificationDisagreementRequestSchema,
  VerificationDisagreementResponseSchema,
  VerificationViewSchema,
  LoginRequestSchema,
  NoActionInputSchema,
  NoActionResponseSchema,
  LoginResponseSchema,
  LogoutResponseSchema,
  MessagePartSchema,
  ModelCapabilitySchema,
  ModelAttestationRequestSchema,
  ModelLifecycleRequestSchema,
  ModelLifecycleResponseSchema,
  ModelRoleSchema,
  ModelRevisionRequestSchema,
  ModelRevisionResponseSchema,
  RuntimeLimitRevisionRequestSchema,
  RuntimeLimitRevisionSchema,
  MoneySchema,
  PostalAddressSchema,
  PolicyBundleSchema,
  ProblemSchema,
  RunCancelRequestSchema,
  RunControlResponseSchema,
  RunDetailSchema,
  RunEventsPageSchema,
  RunEventSchema,
  RunEventsQuerySchema,
  RunResumeRequestSchema,
  RunStepSummarySchema,
  RequestContextSchema,
  ReviewerOutputSchema,
  RevisionPreconditionSchema,
  SandboxSummarySchema,
  SseEventSchema,
  StructuredClaimSchema,
  ToolDefinitionSchema,
  ToolNameSchema,
  UiDescriptorSchema,
  ValidationIssueSchema,
  UuidSchema,
  WaitReasonSchema,
  WorkflowRunSchema,
  WorkflowStatusSchema,
  WorkflowStepSchema,
} = await import('@nexus/contracts');
const {
  ActionRequestedPayloadSchema,
  BaseEventEnvelopeSchema,
  CaseCompletedPayloadSchema,
  CaseCreatedPayloadSchema,
  CommunicationCreatedPayloadSchema,
  DocumentReadyPayloadSchema,
  EnterpriseChangePayloadSchema,
  KnowledgeChangedPayloadSchema,
  SupplierDelayPayloadSchema,
  WorkflowResumePayloadSchema,
} = await import('@nexus/contracts/events');

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUTPUT_PATH = path.join(ROOT, 'docs/openapi.json');

const COMPONENTS = [
  ['Money', MoneySchema],
  ['Cost', CostSchema],
  ['EntityRef', EntityRefSchema],
  ['Actor', ActorSchema],
  ['RequestContext', RequestContextSchema],
  ['Problem', ProblemSchema],
  ['ErrorCode', ErrorCodeSchema],
  ['ValidationIssue', ValidationIssueSchema],
  ['AuthUser', AuthUserSchema],
  ['AuthMeResponse', AuthMeResponseSchema],
  ['CsrfResponse', CsrfResponseSchema],
  ['LoginRequest', LoginRequestSchema],
  ['LoginResponse', LoginResponseSchema],
  ['LogoutResponse', LogoutResponseSchema],
  ['CaseStatus', CaseStatusSchema],
  ['CaseSummary', CaseSummarySchema],
  ['CaseDetail', CaseDetailSchema],
  ['CaseListResponse', CaseListResponseSchema],
  ['CaseHistoryResponse', CaseHistoryResponseSchema],
  ['CaseIntakeSource', CaseIntakeSourceSchema],
  ['CaseIntakeRequest', CaseIntakeRequestSchema],
  ['CaseIntakeResponse', CaseIntakeResponseSchema],
  ['IdempotencyKey', IdempotencyKeySchema],
  ['RunResumeRequest', RunResumeRequestSchema],
  ['RunCancelRequest', RunCancelRequestSchema],
  ['RunControlResponse', RunControlResponseSchema],
  ['RunStepSummary', RunStepSummarySchema],
  ['RunDetail', RunDetailSchema],
  ['RunEvent', RunEventSchema],
  ['RunEventsPage', RunEventsPageSchema],
  ['WorkflowStatus', WorkflowStatusSchema],
  ['WaitReason', WaitReasonSchema],
  ['WorkflowRun', WorkflowRunSchema],
  ['WorkflowStep', WorkflowStepSchema],
  ['DocumentStatus', DocumentStatusSchema],
  ['DocumentVersion', DocumentVersionSchema],
  ['DocumentUploadResponse', DocumentUploadResponseSchema],
  ['DocumentListResponse', DocumentListResponseSchema],
  ['KnowledgeChunkLocator', KnowledgeChunkLocatorSchema],
  ['KnowledgeChunk', KnowledgeChunkSchema],
  ['KnowledgeVersion', KnowledgeVersionSchema],
  ['KnowledgeDocument', KnowledgeDocumentSchema],
  ['KnowledgeDocumentDetail', KnowledgeDocumentDetailSchema],
  ['KnowledgeIndexStatus', KnowledgeIndexStatusSchema],
  ['KnowledgeIndexBatchRequest', KnowledgeIndexBatchRequestSchema],
  ['KnowledgeIndexBatchResponse', KnowledgeIndexBatchResponseSchema],
  ['KnowledgeIndexBatchLatestResponse', KnowledgeIndexBatchLatestResponseSchema],
  ['KnowledgeQueryJobRequest', KnowledgeQueryJobRequestSchema],
  ['KnowledgeQueryJobResponse', KnowledgeQueryJobResponseSchema],
  ['KnowledgeIngestRequest', KnowledgeIngestRequestSchema],
  ['KnowledgeIngestResponse', KnowledgeIngestResponseSchema],
  ['KnowledgeSearchRequest', KnowledgeSearchRequestSchema],
  ['KnowledgeSearchResponse', KnowledgeSearchResponseSchema],
  ['KnowledgePublicationResponse', KnowledgePublicationResponseSchema],
  ['KnowledgeRevokeRequest', KnowledgeRevokeRequestSchema],
  ['KnowledgeListResponse', KnowledgeListResponseSchema],
  ['DashboardSnapshot', DashboardSnapshotSchema],
  ['DashboardBriefing', DashboardBriefingSchema],
  ['DashboardBriefingRequest', DashboardBriefingRequestSchema],
  ['DemoScenarioId', DemoScenarioIdSchema],
  ['DemoDocumentMediaType', DemoDocumentMediaTypeSchema],
  ['DemoCostLabel', DemoCostLabelSchema],
  ['DemoScenario', DemoScenarioSchema],
  ['DemoCatalogScenario', DemoCatalogScenarioSchema],
  ['DemoSecurityVariant', DemoSecurityVariantSchema],
  ['DemoLaunchStatus', DemoLaunchStatusSchema],
  ['DemoCatalogResponse', DemoCatalogResponseSchema],
  ['DemoLaunchResponse', DemoLaunchResponseSchema],
  ['EvidenceKind', EvidenceKindSchema],
  ['FieldSource', FieldSourceSchema],
  ['ExtractedField', ExtractedFieldSchema],
  ['ActionKind', ActionKindSchema],
  ['PostalAddress', PostalAddressSchema],
  ['DeferredBinding', DeferredBindingSchema],
  ['MessagePart', MessagePartSchema],
  ['ActionPayload', ActionPayloadSchema],
  ['ActionDraftItem', ActionDraftItemSchema],
  ['ActionDraftPlan', ActionDraftPlanSchema],
  ['ActionPlanItem', ActionPlanItemSchema],
  ['ActionRevision', ActionRevisionSchema],
  ['ActionProposal', ActionProposalSchema],
  ['ActionProposalCreateInput', ActionProposalCreateInputSchema],
  ['ActionProposalEditInput', ActionProposalEditInputSchema],
  ['ActionProposalDetail', ActionProposalDetailSchema],
  ['ActionProposalListResponse', ActionProposalListResponseSchema],
  ['ActionProposalProgress', ActionProposalProgressSchema],
  ['PolicyBundle', PolicyBundleSchema],
  ['ApprovalDecision', ApprovalDecisionSchema],
  ['ApprovalDecisionRequest', ApprovalDecisionRequestSchema],
  ['ApprovalDecisionResult', ApprovalDecisionResultSchema],
  ['ApprovalQueueItem', ApprovalQueueItemSchema],
  ['ApprovalQueueResponse', ApprovalQueueResponseSchema],
  ['ApprovalPreflight', ApprovalPreflightSchema],
  ['ActionRevisionRequest', ActionRevisionRequestSchema],
  ['ActionRevisionRequestInput', ActionRevisionRequestInputSchema],
  ['ActionRevisionRequestResponse', ActionRevisionRequestResponseSchema],
  ['NoActionInput', NoActionInputSchema],
  ['NoActionResponse', NoActionResponseSchema],
  ['ActionExecution', ActionExecutionSchema],
  ['SandboxSummary', SandboxSummarySchema],
  ['ModelRole', ModelRoleSchema],
  ['ModelCapability', ModelCapabilitySchema],
  ['ModelRevisionRequest', ModelRevisionRequestSchema],
  ['ModelRevisionResponse', ModelRevisionResponseSchema],
  ['ModelAttestationRequest', ModelAttestationRequestSchema],
  ['ModelLifecycleRequest', ModelLifecycleRequestSchema],
  ['ModelLifecycleResponse', ModelLifecycleResponseSchema],
  ['ModelCatalogImportRequest', ModelCatalogImportRequestSchema],
  ['AdminModelCatalogResponse', AdminModelCatalogResponseSchema],
  ['AdminModelsView', AdminModelsViewSchema],
  ['AdminUsageView', AdminUsageViewSchema],
  ['AdminLimitsView', AdminLimitsViewSchema],
  ['AdminFailuresView', AdminFailuresViewSchema],
  ['AdminFailureRetryResult', AdminFailureRetryResultSchema],
  ['EvaluationSummary', EvaluationSummarySchema],
  ['EvaluationCaseResult', EvaluationCaseResultSchema],
  ['EvaluationMetricResult', EvaluationMetricResultSchema],
  ['EvaluationDatasetCard', EvaluationDatasetCardSchema],
  ['EvaluationBaselineComparison', EvaluationBaselineComparisonSchema],
  ['EvaluationReport', EvaluationReportSchema],
  ['EvaluationRunListItem', EvaluationRunListItemSchema],
  ['EvaluationDatasetsView', EvaluationDatasetsViewSchema],
  ['EvaluationDetailView', EvaluationDetailViewSchema],
  ['EvaluationStartRequest', EvaluationStartRequestSchema],
  ['RuntimeLimitRevisionRequest', RuntimeLimitRevisionRequestSchema],
  ['RuntimeLimitRevision', RuntimeLimitRevisionSchema],
  ['ToolName', ToolNameSchema],
  ['ToolDefinition', ToolDefinitionSchema],
  ['GatewayRequest', GatewayRequestSchema],
  ['GatewayFailure', GatewayFailureSchema],
  ['ReviewerOutput', ReviewerOutputSchema],
  ['UiDescriptor', UiDescriptorSchema],
  ['CaseCreatedPayload', CaseCreatedPayloadSchema],
  ['CaseCompletedPayload', CaseCompletedPayloadSchema],
  ['DocumentReadyPayload', DocumentReadyPayloadSchema],
  ['WorkflowResumePayload', WorkflowResumePayloadSchema],
  ['ActionRequestedPayload', ActionRequestedPayloadSchema],
  ['SupplierDelayPayload', SupplierDelayPayloadSchema],
  ['EnterpriseChangePayload', EnterpriseChangePayloadSchema],
  ['CommunicationCreatedPayload', CommunicationCreatedPayloadSchema],
  ['KnowledgeChangedPayload', KnowledgeChangedPayloadSchema],
];

const RECURSIVE_COMPONENTS = {
  Evidence: EvidenceSchema,
  StructuredClaim: StructuredClaimSchema,
  GatewaySuccess: GatewaySuccessSchema,
  GatewayResult: GatewayResultSchema,
  SseEvent: SseEventSchema,
  EventEnvelope: BaseEventEnvelopeSchema,
};

function rewriteDefs(value, componentName, defNames, prefix) {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteDefs(item, componentName, defNames, prefix));
  }
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === '$ref' && typeof entry === 'string' && entry.startsWith('#/$defs/')) {
        const original = entry.slice('#/$defs/'.length);
        const normalized = `${componentName}__${original}`;
        if (!defNames.has(normalized)) {
          defNames.add(normalized);
        }
        result[key] = `${prefix}${normalized}`;
        continue;
      }
      result[key] = rewriteDefs(entry, componentName, defNames, prefix);
    }
    return result;
  }
  return value;
}

function addRecursiveComponent(schemas, name, schema) {
  const jsonSchema = z.toJSONSchema(schema, { target: 'draft-2020-12' });
  const defs = jsonSchema.$defs ?? {};
  const defNames = new Set(Object.keys(defs).map((defName) => `${name}__${defName}`));
  const main = { ...jsonSchema };
  delete main.$schema;
  delete main.$defs;
  schemas[name] = rewriteDefs(main, name, defNames, '#/components/schemas/');
  for (const [defName, defSchema] of Object.entries(defs)) {
    const componentName = `${name}__${defName}`;
    schemas[componentName] = rewriteDefs(
      defSchema,
      name,
      defNames,
      '#/components/schemas/',
    );
  }
}

function authProblemResponses() {
  return {
    400: { description: 'Invalid request', content: { 'application/problem+json': { schema: ProblemSchema } } },
    401: { description: 'Authentication required', content: { 'application/problem+json': { schema: ProblemSchema } } },
    403: { description: 'Origin, CSRF or role check failed', content: { 'application/problem+json': { schema: ProblemSchema } } },
    429: { description: 'Login rate limit exceeded', content: { 'application/problem+json': { schema: ProblemSchema } } },
    503: { description: 'Identity or admission dependency unavailable', content: { 'application/problem+json': { schema: ProblemSchema } } },
  };
}

function registerCasePaths(registry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/sandbox',
    tags: ['cases'],
    summary: 'Read the server-resolved active sandbox',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Active sandbox context',
        content: { 'application/json': { schema: SandboxSummarySchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role or scope denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Case storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/cases',
    tags: ['cases'],
    summary: 'List persisted cases in the active sandbox',
    security: [{ sessionCookie: [] }],
    request: {
      query: z.object({
        status: CaseStatusSchema.optional(),
        cursor: z.string().optional(),
        limit: z.string().optional(),
      }),
    },
    responses: {
      200: {
        description: 'Stable paginated case list',
        content: { 'application/json': { schema: CaseListResponseSchema } },
      },
      400: {
        description: 'Invalid filter or cursor',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Case storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/cases',
    tags: ['cases'],
    summary: 'Accept a case intake event into the durable queue',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'Idempotency-Key': IdempotencyKeySchema }),
      body: {
        required: true,
        content: { 'application/json': { schema: CaseIntakeRequestSchema } },
      },
    },
    responses: {
      202: {
        description: 'Case and case-created event persisted for queued delivery',
        content: { 'application/json': { schema: CaseIntakeResponseSchema } },
      },
      400: {
        description: 'Invalid body, header or actor role',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Referenced document does not exist',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Idempotency key or source identity was reused with a different body',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      413: {
        description: 'Intake body exceeds its bound',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      415: {
        description: 'JSON content type is required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Case intake storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/cases/{caseId}/run',
    tags: ['runs'],
    summary: 'Read the latest workflow run for a case',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ caseId: z.string().uuid() }) },
    responses: {
      200: {
        description: 'Latest persisted run detail for the case',
        content: { 'application/json': { schema: RunDetailSchema } },
      },
      400: {
        description: 'Invalid case ID',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Case has no run in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'No active sandbox or stale resource scope',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Run read storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/runs/{runId}',
    tags: ['runs'],
    summary: 'Read a workflow run and its step summary',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ runId: z.string().uuid() }) },
    responses: {
      200: {
        description: 'Persisted run detail',
        content: { 'application/json': { schema: RunDetailSchema } },
      },
      400: {
        description: 'Invalid run ID',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Run not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'No active sandbox or stale resource scope',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Run read storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/runs/{runId}/events/page',
    tags: ['runs'],
    summary: 'Read a bounded page of persisted run events',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ runId: z.string().uuid() }),
      query: RunEventsQuerySchema,
    },
    responses: {
      200: {
        description: 'Ordered persisted event page',
        content: { 'application/json': { schema: RunEventsPageSchema } },
      },
      400: {
        description: 'Invalid run ID, cursor or limit',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Run not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'No active sandbox or stale resource scope',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Run read storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/runs/{runId}/events',
    tags: ['runs'],
    summary: 'Stream persisted run events with Last-Event-ID replay',
    description:
      'SSE frames use id/event/data with event=step|status|text_delta|final|error. The 15-second heartbeat is a comment and is not stored. Disconnect does not cancel the run.',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ runId: z.string().uuid() }),
      headers: z.object({ 'Last-Event-ID': z.string().optional() }),
      query: RunEventsQuerySchema,
    },
    responses: {
      200: {
        description: 'Server-sent event stream',
        content: { 'text/event-stream': { schema: z.string() } },
      },
      400: {
        description: 'Invalid run ID, cursor or Last-Event-ID',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Run not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'No active sandbox or stale resource scope',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Run read storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/runs/{runId}/resume',
    tags: ['runs'],
    summary: 'Resume a persisted workflow wait with an explicit cause',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ runId: z.string().uuid() }),
      body: {
        required: true,
        content: { 'application/json': { schema: RunResumeRequestSchema } },
      },
    },
    responses: {
      200: {
        description: 'Run queued from the matching wait',
        content: { 'application/json': { schema: RunControlResponseSchema } },
      },
      400: {
        description: 'Invalid run ID or resume request',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Run not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Terminal, illegal, duplicate or unsupported wake',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Run control storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/runs/{runId}/cancel',
    tags: ['runs'],
    summary: 'Cancel a non-terminal workflow run',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ runId: z.string().uuid() }),
      body: {
        required: true,
        content: { 'application/json': { schema: RunCancelRequestSchema } },
      },
    },
    responses: {
      200: {
        description: 'Run and case cancelled',
        content: { 'application/json': { schema: RunControlResponseSchema } },
      },
      400: {
        description: 'Invalid run ID or cancel cause',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Run not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Terminal or duplicate cancellation',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Run control storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/cases/{caseId}',
    tags: ['cases'],
    summary: 'Read a case in the active sandbox',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ caseId: z.string() }) },
    responses: {
      200: {
        description: 'Case detail',
        content: { 'application/json': { schema: CaseDetailSchema } },
      },
      400: {
        description: 'Malformed identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Case not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/cases/{caseId}/history',
    tags: ['cases'],
    summary: 'Read redacted append-only history for a case',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ caseId: z.string() }),
      query: z.object({
        cursor: z.string().optional(),
        limit: z.string().optional(),
      }),
    },
    responses: {
      200: {
        description: 'Paginated redacted history',
        content: { 'application/json': { schema: CaseHistoryResponseSchema } },
      },
      400: {
        description: 'Malformed identifier or cursor',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Case not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/cases/{caseId}/evidence',
    tags: ['cases'],
    summary: 'Read bounded case-scoped evidence in the active sandbox',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ caseId: z.string() }),
      query: z.object({ limit: z.string().optional() }),
    },
    responses: {
      200: {
        description: 'Newest-first bounded evidence for the case (items: Evidence[])',
        content: { 'application/json': { schema: z.unknown() } },
      },
      400: {
        description: 'Malformed identifier or limit',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Case not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/evidence/{evidenceId}',
    tags: ['cases'],
    summary: 'Read immutable evidence in the active sandbox',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ evidenceId: z.string() }) },
    responses: {
      200: {
        description: 'Evidence snapshot or explicitly missing source',
        content: {
          'application/json': { schema: { $ref: '#/components/schemas/Evidence' } },
        },
      },
      400: {
        description: 'Malformed identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Evidence not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}


function registerDecisionPaths(registry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/approvals',
    tags: ['approvals'],
    summary: 'List pending revisions the current approver can still decide',
    security: [{ sessionCookie: [] }],
    request: {
      query: z.object({ limit: z.string().optional(), cursor: z.string().optional() }),
    },
    responses: {
      200: {
        description: 'Bounded approval queue with role slot state',
        content: { 'application/json': { schema: ApprovalQueueResponseSchema } },
      },
      400: { description: 'Malformed cursor or limit', content: { 'application/problem+json': { schema: ProblemSchema } } },
      401: { description: 'Session missing or expired', content: { 'application/problem+json': { schema: ProblemSchema } } },
      403: { description: 'No approver role', content: { 'application/problem+json': { schema: ProblemSchema } } },
      503: { description: 'Approval storage unavailable', content: { 'application/problem+json': { schema: ProblemSchema } } },
    },
  });
  for (const decision of ['approve', 'reject']) {
    registry.registerPath({
      method: 'post',
      path: `/api/v1/proposals/{proposalId}/${decision}`,
      tags: ['approvals'],
      summary: decision === 'approve' ? 'Approve the exact whole-plan revision slot' : 'Reject the exact whole-plan revision',
      security: [{ sessionCookie: [] }],
      request: {
        params: z.object({ proposalId: z.string() }),
        headers: z.object({ 'idempotency-key': UuidSchema }),
        body: { content: { 'application/json': { schema: ApprovalDecisionRequestSchema } } },
      },
      responses: {
        200: {
          description: 'Recorded immutable human decision and current slot state',
          content: { 'application/json': { schema: ApprovalDecisionResultSchema } },
        },
        400: { description: 'Invalid decision request or header', content: { 'application/problem+json': { schema: ProblemSchema } } },
        401: { description: 'Session missing or expired', content: { 'application/problem+json': { schema: ProblemSchema } } },
        403: { description: 'Self-approval or missing eligible role', content: { 'application/problem+json': { schema: ProblemSchema } } },
        404: { description: 'Proposal not found', content: { 'application/problem+json': { schema: ProblemSchema } } },
        409: { description: 'Stale revision, wrong hash, expiry or conflicting decision', content: { 'application/problem+json': { schema: ProblemSchema } } },
        503: { description: 'Approval storage unavailable', content: { 'application/problem+json': { schema: ProblemSchema } } },
      },
    });
  }
  registry.registerPath({
    method: 'post',
    path: '/api/v1/proposals/{proposalId}/clarification',
    tags: ['approvals'],
    summary: 'Record a clarification request and the exact human-input wait',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ proposalId: z.string() }),
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: { content: { 'application/json': { schema: ActionRevisionRequestInputSchema } } },
    },
    responses: {
      200: { description: 'Clarification request recorded; revision is unchanged', content: { 'application/json': { schema: ActionRevisionRequestResponseSchema } } },
      400: { description: 'Invalid request or header', content: { 'application/problem+json': { schema: ProblemSchema } } },
      401: { description: 'Session missing or expired', content: { 'application/problem+json': { schema: ProblemSchema } } },
      403: { description: 'Operator role, origin or CSRF check failed', content: { 'application/problem+json': { schema: ProblemSchema } } },
      404: { description: 'Proposal not found', content: { 'application/problem+json': { schema: ProblemSchema } } },
      409: { description: 'Stale revision, wrong hash, expiry or request conflict', content: { 'application/problem+json': { schema: ProblemSchema } } },
      503: { description: 'Proposal control unavailable', content: { 'application/problem+json': { schema: ProblemSchema } } },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/proposals/{proposalId}/reanalyse',
    tags: ['approvals'],
    summary: 'Supersede the unexecuted revision and record a reanalysis wait',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ proposalId: z.string() }),
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: { content: { 'application/json': { schema: ActionRevisionRequestInputSchema } } },
    },
    responses: {
      200: { description: 'Reanalysis recorded; old revision remains immutable', content: { 'application/json': { schema: ActionRevisionRequestResponseSchema } } },
      400: { description: 'Invalid request or header', content: { 'application/problem+json': { schema: ProblemSchema } } },
      401: { description: 'Session missing or expired', content: { 'application/problem+json': { schema: ProblemSchema } } },
      403: { description: 'Operator role, origin or CSRF check failed', content: { 'application/problem+json': { schema: ProblemSchema } } },
      404: { description: 'Proposal not found', content: { 'application/problem+json': { schema: ProblemSchema } } },
      409: { description: 'Stale revision, wrong hash, expiry or request conflict', content: { 'application/problem+json': { schema: ProblemSchema } } },
      503: { description: 'Proposal control unavailable', content: { 'application/problem+json': { schema: ProblemSchema } } },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/cases/{caseId}/resolve-no-action',
    tags: ['approvals'],
    summary: 'Human-only justified no-action case resolution',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ caseId: z.string() }),
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: { content: { 'application/json': { schema: NoActionInputSchema } } },
    },
    responses: {
      200: { description: 'Case resolved with recorded human reason', content: { 'application/json': { schema: NoActionResponseSchema } } },
      400: { description: 'Invalid reason or header', content: { 'application/problem+json': { schema: ProblemSchema } } },
      401: { description: 'Session missing or expired', content: { 'application/problem+json': { schema: ProblemSchema } } },
      403: { description: 'Operator role, origin or CSRF check failed', content: { 'application/problem+json': { schema: ProblemSchema } } },
      404: { description: 'Case not found', content: { 'application/problem+json': { schema: ProblemSchema } } },
      409: { description: 'Terminal case or started/unknown/succeeded effect', content: { 'application/problem+json': { schema: ProblemSchema } } },
      503: { description: 'No-action storage unavailable', content: { 'application/problem+json': { schema: ProblemSchema } } },
    },
  });
}

function registerProposalPaths(registry) {
  registry.registerPath({
    method: 'post',
    path: '/api/v1/cases/{caseId}/proposals',
    tags: ['proposals'],
    summary: 'Create a manually submitted action proposal revision for a case',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ caseId: z.string() }),
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: {
        content: { 'application/json': { schema: ActionProposalCreateInputSchema } },
      },
    },
    responses: {
      201: {
        description: 'Persisted immutable pending revision or idempotent replay',
        content: { 'application/json': { schema: ActionProposalDetailSchema } },
      },
      400: {
        description: 'Invalid proposal draft, header or unsupported action kind',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Case not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Idempotency mismatch or an open procurement plan already exists',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Proposal storage or policy bundle unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/cases/{caseId}/proposals',
    tags: ['proposals'],
    summary: 'List current proposal revisions for a case',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ caseId: z.string() }),
      query: z.object({ limit: z.string().optional(), cursor: z.string().optional() }),
    },
    responses: {
      200: {
        description: 'Bounded newest-first proposal details',
        content: { 'application/json': { schema: ActionProposalListResponseSchema } },
      },
      400: {
        description: 'Malformed identifier or limit',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Case not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Proposal storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/proposals/{proposalId}',
    tags: ['proposals'],
    summary: 'Read the current immutable proposal revision',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ proposalId: z.string() }) },
    responses: {
      200: {
        description: 'Current proposal and revision',
        content: { 'application/json': { schema: ActionProposalDetailSchema } },
      },
      400: {
        description: 'Malformed identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Proposal not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Proposal storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/proposals/{proposalId}/progress',
    tags: ['proposals'],
    summary: 'Read revision-scoped approval roles and persisted receipt summaries',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ proposalId: z.string() }) },
    responses: {
      200: {
        description: 'Current revision detail, filled/missing roles, expiry and planned item receipts',
        content: { 'application/json': { schema: ActionProposalProgressSchema } },
      },
      400: {
        description: 'Malformed identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Proposal or active sandbox not found',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Proposal progress storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'patch',
    path: '/api/v1/proposals/{proposalId}',
    tags: ['proposals'],
    summary: 'Supersede the whole pending or approved unexecuted revision',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ proposalId: z.string() }),
      headers: z.object({ 'if-match': RevisionPreconditionSchema }),
      body: {
        content: { 'application/json': { schema: ActionProposalEditInputSchema } },
      },
    },
    responses: {
      200: {
        description: 'New revision with a fully recomputed hash and roles',
        content: { 'application/json': { schema: ActionProposalDetailSchema } },
      },
      400: {
        description: 'Invalid edit or missing If-Match precondition',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Proposal not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Stale revision or open procurement conflict',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Proposal storage or policy bundle unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerDocumentPaths(registry) {
  const binarySchema = z.string().openapi({ format: 'binary' });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/documents',
    tags: ['documents'],
    summary: 'Upload a document into private quarantine storage',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'idempotency-key': UuidSchema }),
      query: z.object({ caseId: UuidSchema.optional() }),
      body: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: z.object({
              file: binarySchema,
              caseId: UuidSchema.optional(),
            }),
          },
        },
      },
    },
    responses: {
      201: {
        description: 'Durably stored inert document version with a pending extraction job',
        content: { 'application/json': { schema: DocumentUploadResponseSchema } },
      },
      400: {
        description: 'Invalid file, signature, filename, cursor, case ID or idempotency key',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Referenced case does not exist in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Idempotency key was reused with a different document',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      413: {
        description: 'File exceeds 15 MiB or the blob admission cap',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      415: {
        description: 'Declared media type is not accepted',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Blob or document storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/documents',
    tags: ['documents'],
    summary: 'List current document versions in the active sandbox',
    security: [{ sessionCookie: [] }],
    request: {
      query: z.object({
        cursor: z.string().optional(),
        limit: z.string().optional(),
      }),
    },
    responses: {
      200: {
        description: 'Stable newest-first document list',
        content: { 'application/json': { schema: DocumentListResponseSchema } },
      },
      400: {
        description: 'Invalid cursor or limit',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Document storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/documents/{documentId}',
    tags: ['documents'],
    summary: 'Read current document version metadata',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ documentId: UuidSchema }) },
    responses: {
      200: {
        description: 'Current document version metadata',
        content: { 'application/json': { schema: DocumentVersionSchema } },
      },
      400: {
        description: 'Malformed document identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Document not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Document storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/documents/{documentId}/content',
    tags: ['documents'],
    summary: 'Download stored document bytes as an authenticated attachment',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ documentId: UuidSchema }) },
    responses: {
      200: {
        description:
          'Stored bytes served as an attachment with the validated media type, nosniff and a restrictive CSP',
        content: {
          'application/pdf': { schema: binarySchema },
          'message/rfc822': { schema: binarySchema },
          'text/plain': { schema: binarySchema },
          'image/png': { schema: binarySchema },
          'image/jpeg': { schema: binarySchema },
        },
      },
      400: {
        description: 'Malformed document identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Document not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Blob storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/documents/{documentId}/extraction',
    tags: ['documents'],
    summary: 'Read the latest and previous structured extraction revisions',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ documentId: UuidSchema }) },
    responses: {
      200: {
        description:
          'Latest and previous extraction revisions with their immutable page text',
        content: {
          'application/json': { schema: DocumentExtractionViewSchema },
        },
      },
      400: {
        description: 'Malformed document identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Document has no structured extraction in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Extraction repository unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/documents/{documentId}/pages',
    tags: ['documents'],
    summary: 'Read the current document version page text as inert text',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ documentId: UuidSchema }) },
    responses: {
      200: {
        description: 'Current version page text, including documents without extraction',
        content: {
          'application/json': { schema: DocumentPagesResponseSchema },
        },
      },
      400: {
        description: 'Malformed document identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Document has no page text in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Extraction repository unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'patch',
    path: '/api/v1/documents/{documentId}/extraction',
    tags: ['documents'],
    summary: 'Correct a structured extraction as an immutable human revision',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ documentId: UuidSchema }),
      headers: z.object({ 'if-match': z.string().regex(/^[1-9]\d{0,6}$/) }),
      body: {
        content: {
          'application/json': { schema: DocumentExtractionCorrectionRequestSchema },
        },
      },
    },
    responses: {
      200: {
        description:
          'The new immutable correction revision with validated fields and review state',
        content: {
          'application/json': { schema: DocumentExtractionRevisionSchema },
        },
      },
      400: {
        description: 'Invalid correction body or missing If-Match revision',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Document has no structured extraction in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description:
          'Stale extraction revision or an unresolved execution derived from the extraction',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Extraction repository unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/documents/{documentId}/structured-extractions',
    tags: ['documents'],
    summary: 'Queue durable standalone structured extraction under an admitted document operation',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ documentId: UuidSchema }),
      headers: z.object({ 'idempotency-key': z.string().min(1).max(200) }),
      body: {
        content: {
          'application/json': { schema: StructuredExtractionRequestSchema },
        },
      },
    },
    responses: {
      202: {
        description: 'The durable queued extraction job with parser/model/review identity',
        content: {
          'application/json': { schema: StructuredExtractionResponseSchema },
        },
      },
      400: {
        description: 'Invalid request, document id or idempotency key',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role or CSRF token denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Document or admitted execution not found',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Attached document, duplicate job or idempotency mismatch',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Structured extraction storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/documents/{documentId}/structured-extractions/latest',
    tags: ['documents'],
    summary: 'Read the latest standalone structured extraction job for a document',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ documentId: UuidSchema }) },
    responses: {
      200: {
        description: 'Latest job or null when no standalone extraction was requested',
        content: {
          'application/json': { schema: StructuredExtractionLatestResponseSchema },
        },
      },
      400: {
        description: 'Invalid document id',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Structured extraction storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerKnowledgePaths(registry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/knowledge',
    tags: ['knowledge'],
    summary: 'List knowledge documents and their latest version in the active sandbox',
    security: [{ sessionCookie: [] }],
    request: {
      query: z.object({
        cursor: z.string().optional(),
        limit: z.string().optional(),
      }),
    },
    responses: {
      200: {
        description: 'Knowledge catalog page',
        content: { 'application/json': { schema: KnowledgeListResponseSchema } },
      },
      400: {
        description: 'Invalid cursor or limit',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/knowledge/index-status',
    tags: ['knowledge'],
    summary: 'Read active/building embedding generations and the composed search mode',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description:
          'Retrieval generation, active/building embedding generations, embedded counts and search mode',
        content: { 'application/json': { schema: KnowledgeIndexStatusSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/knowledge/index-batches/latest',
    tags: ['knowledge'],
    summary: 'Read the latest admitted indexing/rebuild batch status',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description:
          'Latest indexing batch with pinned identity, admitted maximum, progress and state',
        content: {
          'application/json': { schema: KnowledgeIndexBatchLatestResponseSchema },
        },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/knowledge/index-batches',
    tags: ['knowledge'],
    summary: 'Queue an explicit admitted indexing or rebuild batch',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
        'Idempotency-Key': IdempotencyKeySchema,
      }),
      body: {
        content: { 'application/json': { schema: KnowledgeIndexBatchRequestSchema } },
      },
    },
    responses: {
      202: {
        description:
          'Queued durable indexing batch with the pinned embedding identity and budget',
        content: { 'application/json': { schema: KnowledgeIndexBatchResponseSchema } },
      },
      400: {
        description: 'Invalid batch request, source selection or admission',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Duplicate active batch or idempotency mismatch',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/knowledge/query-jobs',
    tags: ['knowledge'],
    summary: 'Queue an admitted worker-backed hybrid query embedding',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
        'Idempotency-Key': IdempotencyKeySchema,
      }),
      body: {
        content: { 'application/json': { schema: KnowledgeQueryJobRequestSchema } },
      },
    },
    responses: {
      202: {
        description: 'Queued durable hybrid query job under the admitted pin',
        content: { 'application/json': { schema: KnowledgeQueryJobResponseSchema } },
      },
      400: {
        description: 'Invalid query, bounds or admission',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Idempotency mismatch',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/knowledge/query-jobs/{jobId}',
    tags: ['knowledge'],
    summary: 'Read an admitted hybrid query job with its honest retrieval result',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ jobId: UuidSchema }),
    },
    responses: {
      200: {
        description:
          'Query job state and, when succeeded, the actual retrieval mode, citations and fallback reason',
        content: { 'application/json': { schema: KnowledgeQueryJobResponseSchema } },
      },
      400: {
        description: 'Invalid job identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Query job not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/knowledge/{documentId}',
    tags: ['knowledge'],
    summary: 'Read one knowledge document with its immutable version history',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ documentId: UuidSchema }),
    },
    responses: {
      200: {
        description: 'Document and its latest 200 immutable versions',
        content: { 'application/json': { schema: KnowledgeDocumentDetailSchema } },
      },
      400: {
        description: 'Invalid document identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Document not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/knowledge',
    tags: ['knowledge'],
    summary: 'Ingest a registered knowledge fixture as an immutable draft version',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
      }),
      body: {
        content: { 'application/json': { schema: KnowledgeIngestRequestSchema } },
      },
    },
    responses: {
      201: {
        description: 'Draft knowledge version with deterministic chunks',
        content: { 'application/json': { schema: KnowledgeIngestResponseSchema } },
      },
      400: {
        description: 'Invalid ingest body, path or bounds',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage or policy bundle unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/knowledge/search',
    tags: ['knowledge'],
    summary: 'Search published knowledge chunks with lexical full-text ranking',
    security: [{ sessionCookie: [] }],
    request: {
      body: {
        content: { 'application/json': { schema: KnowledgeSearchRequestSchema } },
      },
    },
    responses: {
      200: {
        description: 'Ranked published chunks or an explicit no-evidence outcome',
        content: { 'application/json': { schema: KnowledgeSearchResponseSchema } },
      },
      400: {
        description: 'Invalid query, limit or filter',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge search unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/knowledge/{documentId}/publish',
    tags: ['knowledge'],
    summary: 'Publish the latest draft version after policy hash validation',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
      }),
      params: z.object({ documentId: UuidSchema }),
    },
    responses: {
      200: {
        description:
          'Published version, committed retrieval generation and expired proposal IDs',
        content: {
          'application/json': { schema: KnowledgePublicationResponseSchema },
        },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Knowledge document not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'No draft version or policy text does not match the canonical bundle',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage or policy bundle unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/knowledge/{documentId}/revoke',
    tags: ['knowledge'],
    summary: 'Withdraw a published knowledge version and invalidate policy dependents',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
      }),
      params: z.object({ documentId: UuidSchema }),
      body: {
        content: { 'application/json': { schema: KnowledgeRevokeRequestSchema } },
      },
    },
    responses: {
      200: {
        description: 'Withdrawn version, committed retrieval generation and expired proposals',
        content: {
          'application/json': { schema: KnowledgePublicationResponseSchema },
        },
      },
      400: {
        description: 'Invalid revocation body',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Knowledge document not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'No published version matches the revocation',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Knowledge storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerAuthPaths(registry) {
  registry.registerComponent('securitySchemes', 'sessionCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'nexus_session',
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/auth/csrf',
    tags: ['auth'],
    summary: 'Obtain a preauth challenge or rotate a session CSRF token',
    request: {
      headers: z.object({
        Origin: z.string().optional(),
        'Sec-Fetch-Site': z.string().optional(),
      }),
    },
    responses: {
      200: {
        description: 'CSRF token and expiry',
        content: { 'application/json': { schema: CsrfResponseSchema } },
      },
      403: {
        description: 'Session CSRF refresh origin is not allowed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Identity storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/login',
    tags: ['auth'],
    summary: 'Consume a single-use preauth challenge and create an eight-hour session',
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
      }),
      body: {
        content: { 'application/json': { schema: LoginRequestSchema } },
      },
    },
    responses: {
      200: {
        description: 'Authenticated session',
        headers: { 'Set-Cookie': { schema: { type: 'string' } } },
        content: { 'application/json': { schema: LoginResponseSchema } },
      },
      ...authProblemResponses(),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/auth/me',
    tags: ['auth'],
    summary: 'Read the authenticated identity and roles',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Identity and roles only (no sandbox context)',
        content: { 'application/json': { schema: AuthMeResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Identity storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/logout',
    tags: ['auth'],
    summary: 'Revoke the current session',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
      }),
    },
    responses: {
      200: {
        description: 'Session revoked',
        headers: { 'Set-Cookie': { schema: { type: 'string' } } },
        content: { 'application/json': { schema: LogoutResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Identity storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerDashboardPaths(registry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/dashboard',
    tags: ['dashboard'],
    summary: 'Deterministic operations snapshot with attention items and metric sources',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Dashboard snapshot with as-of timestamp and bounded metrics',
        content: { 'application/json': { schema: DashboardSnapshotSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Dashboard storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/briefings',
    tags: ['dashboard'],
    summary: 'Queue an explicit worker briefing over the current immutable snapshot',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
        'Idempotency-Key': z.string().uuid(),
      }),
      body: {
        content: { 'application/json': { schema: DashboardBriefingRequestSchema } },
      },
    },
    responses: {
      202: {
        description: 'Queued briefing for the background worker',
        content: { 'application/json': { schema: DashboardBriefingSchema } },
      },
      400: {
        description: 'Invalid briefing request or missing idempotency key',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Idempotency key reused with a different request',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Dashboard or briefing storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/briefings/{briefingId}',
    tags: ['dashboard'],
    summary: 'Read the persisted briefing status and source-backed sections',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ briefingId: UuidSchema }),
    },
    responses: {
      200: {
        description: 'Persisted briefing',
        content: { 'application/json': { schema: DashboardBriefingSchema } },
      },
      400: {
        description: 'Invalid briefing identifier',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role is required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Briefing not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Briefing storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerDemoPaths(registry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/demo/scenarios',
    tags: ['demo'],
    summary: 'Read the demo catalog and its latest replay/live launch state',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Zero-cost replay scenarios, capabilities and safety variants',
        content: { 'application/json': { schema: DemoCatalogResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Demo catalog or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/demo/scenarios/{scenarioId}/launch',
    tags: ['demo'],
    summary: 'Launch a replay scenario through the ordinary document and case intake services',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ scenarioId: DemoScenarioIdSchema }),
      headers: z.object({ 'idempotency-key': UuidSchema }),
    },
    responses: {
      201: {
        description: 'A new case, attached fixture document and queued case-created event',
        content: { 'application/json': { schema: DemoLaunchResponseSchema } },
      },
      200: {
        description: 'The same launch key returned the original result',
        content: { 'application/json': { schema: DemoLaunchResponseSchema } },
      },
      400: {
        description: 'Invalid scenario, fixture or idempotency key',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Unknown scenario',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Mutable fixture conflict, idempotency mismatch or retired sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Document intake, case intake or demo catalog unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/demo/reset',
    tags: ['demo'],
    summary: 'Read the latest persisted sandbox reset (admin)',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'The latest reset or null',
        content: { 'application/json': { schema: SandboxResetLatestResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Reset storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/demo/reset',
    tags: ['demo'],
    summary: 'Request a non-destructive local sandbox reset (admin)',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({ reason: z.string().min(1).max(500) }).strict(),
          },
        },
      },
    },
    responses: {
      202: {
        description: 'The persisted reset request; the worker runs the saga',
        content: { 'application/json': { schema: SandboxResetResponseSchema } },
      },
      400: {
        description: 'Invalid reason, key or request',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Another reset is active or the key is bound to another request',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Reset storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/demo/reset/{resetId}',
    tags: ['demo'],
    summary: 'Read one persisted sandbox reset (admin)',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ resetId: UuidSchema }) },
    responses: {
      200: {
        description: 'The reset with persisted step receipts',
        content: { 'application/json': { schema: SandboxResetResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Reset not found',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Reset storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/demo/reset/{resetId}/resume',
    tags: ['demo'],
    summary: 'Requeue a blocked sandbox reset from its blocked step (admin)',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ resetId: UuidSchema }) },
    responses: {
      200: {
        description: 'The pending reset',
        content: { 'application/json': { schema: SandboxResetResponseSchema } },
      },
      400: {
        description: 'The reset is not blocked',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Reset not found',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Another reset already holds the active slot',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Reset storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerVerificationPaths(registry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/cases/{caseId}/verification',
    tags: ['verification'],
    summary: 'Read the latest independent-review outcome for a case',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ caseId: UuidSchema }),
    },
    responses: {
      200: {
        description: 'Typed verification outcome and allowed resolutions',
        content: {
          'application/json': { schema: VerificationViewSchema },
        },
      },
      400: {
        description: 'Invalid case id',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Case or run not found',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Verification storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/cases/{caseId}/verification/disagreement',
    tags: ['verification'],
    summary:
      'Record a human disagreement and resume the blocked verification wait',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({
        Origin: z.string(),
        'X-CSRF-Token': z.string(),
        'Idempotency-Key': z.string(),
      }),
      params: z.object({ caseId: UuidSchema }),
      body: {
        content: {
          'application/json': { schema: VerificationDisagreementRequestSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'Recorded disagreement and resume status',
        content: {
          'application/json': { schema: VerificationDisagreementResponseSchema },
        },
      },
      400: {
        description: 'Invalid body, case id or idempotency key',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Operator role, origin, CSRF or safety override check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Case or run not found',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Run not waiting, no blocking review or idempotency mismatch',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Verification storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerAdminPaths(registry) {
  const RuntimeCapabilitiesSchema = z
    .object({
      mode: z.enum(['replay', 'live']),
      liveReady: z.boolean(),
      consequentialLive: z.boolean(),
      disabledReason: z.string().nullable(),
      blockers: z.array(
        z.object({ code: z.string(), message: z.string() }).strict(),
      ),
      operations: z.array(
        z
          .object({
            operation: z.enum([
              'consequential_workflow',
              'assistant',
              'briefing',
              'vision',
              'indexing',
              'hybrid_query',
            ]),
            ready: z.boolean(),
            blockers: z.array(
              z.object({ code: z.string(), message: z.string() }).strict(),
            ),
          })
          .strict(),
      ),
      sandboxId: z.string(),
      businessDate: z.string(),
      features: z
        .object({
          revision: z.string(),
          consequentialLive: z.boolean(),
          liveChat: z.boolean(),
          liveVision: z.boolean(),
          liveEmbeddings: z.boolean(),
          liveReviewer: z.boolean(),
        })
        .strict(),
      validation: z
        .object({
          id: z.string(),
          configRevision: z.string(),
          configHash: z.string(),
          mode: z.enum(['replay', 'live']),
          status: z.string(),
          keyConfigured: z.boolean(),
          checkedAt: z.string().nullable(),
          expiresAt: z.string().nullable(),
          privacyZdrOnly: z.boolean(),
          privacyAttestedAt: z.string().nullable(),
          privacyAttestedConfigHash: z.string().nullable(),
          catalogRevision: z.string().nullable(),
          catalogHash: z.string().nullable(),
          catalogCheckedAt: z.string().nullable(),
        })
        .strict()
        .nullable(),
      workerSignal: z
        .object({
          observedAt: z.string(),
          workerAvailable: z.boolean(),
          keyConfigured: z.boolean(),
          liveReady: z.boolean(),
          configRevision: z.string().nullable(),
          configHash: z.string().nullable(),
        })
        .strict()
        .nullable(),
    })
    .strict();
  registry.registerPath({
    method: 'get',
    path: '/api/v1/admin/runtime-capabilities',
    tags: ['admin'],
    summary: 'Read the runtime mode, live prerequisites and business date',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Runtime mode and the exact disabled reason when live is not ready',
        content: { 'application/json': { schema: RuntimeCapabilitiesSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Viewer role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Runtime configuration or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/admin/models',
    tags: ['admin'],
    summary: 'Read the latest model configuration validation for the active sandbox',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Latest validation, revision history, attempts, worker signal and null',
        content: {
          'application/json': {
            schema: AdminModelsViewSchema,
          },
        },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Model configuration admin unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/models/attest',
    tags: ['admin'],
    summary: 'Record an explicit ZDR-only privacy attestation for a model configuration',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: ModelAttestationRequestSchema,
          },
        },
      },
    },
    responses: {
      201: {
        description: 'Attestation stored with a stable operation result',
        content: { 'application/json': { schema: ModelLifecycleResponseSchema } },
      },
      400: {
        description: 'Invalid attestation',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Stale validation version, changed configuration or idempotency conflict',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Model configuration admin unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/models/{validationId}/lifecycle',
    tags: ['admin'],
    summary: 'Retry, activate or retire a model revision with optimistic concurrency',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ validationId: UuidSchema }),
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: {
        content: { 'application/json': { schema: ModelLifecycleRequestSchema } },
      },
    },
    responses: {
      201: {
        description: 'Lifecycle command applied; an identical idempotent replay returns the same result',
        content: { 'application/json': { schema: ModelLifecycleResponseSchema } },
      },
      400: {
        description: 'Invalid command, action or expected identity',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Validation not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Stale version, mismatched configuration, rejected/expired/unattested row or idempotency conflict',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Model configuration admin or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/models/revisions',
    tags: ['admin'],
    summary: 'Store an immutable model revision from the preflighted allowlist',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: {
        content: { 'application/json': { schema: ModelRevisionRequestSchema } },
      },
    },
    responses: {
      201: {
        description: 'Candidate revision stored',
        content: { 'application/json': { schema: ModelRevisionResponseSchema } },
      },
      400: {
        description: 'Unknown or incompatible model selection, or invalid request',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Model configuration admin or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/models/catalog',
    tags: ['admin'],
    summary: 'Import a reviewed metadata/pricing catalog snapshot without inference',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: {
        content: { 'application/json': { schema: ModelCatalogImportRequestSchema } },
      },
    },
    responses: {
      201: {
        description: 'Reviewed catalog snapshot stored with provenance and content hash',
        content: { 'application/json': { schema: AdminModelCatalogResponseSchema } },
      },
      400: {
        description: 'Invalid, stale or unbounded catalog snapshot',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Revision reuse with different content or a failed idempotency check',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Model configuration admin or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/admin/usage',
    tags: ['admin'],
    summary: 'Read ledger usage totals split by replay, reported, estimated and reserved cost',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Sandbox-scoped usage report',
        content: { 'application/json': { schema: AdminUsageViewSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Usage storage or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/admin/limits',
    tags: ['admin'],
    summary: 'Read hard bounds, the active runtime limit revision and recent revisions',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Runtime limit administration view',
        content: { 'application/json': { schema: AdminLimitsViewSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Limits storage or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/limits/revisions',
    tags: ['admin'],
    summary: 'Store a candidate runtime limit revision within the hard schema bounds',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: {
        content: { 'application/json': { schema: RuntimeLimitRevisionRequestSchema } },
      },
    },
    responses: {
      201: {
        description: 'Candidate runtime limit revision stored',
        content: { 'application/json': { schema: RuntimeLimitRevisionSchema } },
      },
      400: {
        description: 'Limit above a hard ceiling, below a floor or unknown field',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Different content already exists under the same revision name',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Limits storage or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/limits/revisions/{revisionId}/activate',
    tags: ['admin'],
    summary: 'Activate a candidate runtime limit revision for newly scheduled runs',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ revisionId: z.uuid() }),
      headers: z.object({ 'If-Match': z.string().regex(/^(?:0|[1-9]\d{0,8})$/) }),
    },
    responses: {
      200: {
        description: 'Revision activated; the previous active revision is retired',
        content: { 'application/json': { schema: RuntimeLimitRevisionSchema } },
      },
      400: {
        description: 'Missing or invalid If-Match revision version',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Stale revision version or invalid transition',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Limits storage or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/admin/failures',
    tags: ['admin'],
    summary: 'Read dead letters and unknown executions with their safe next action',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Sandbox-scoped failure view',
        content: { 'application/json': { schema: AdminFailuresViewSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Failure storage or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/failures/{failureId}/retry',
    tags: ['admin'],
    summary: 'Retry the original durable inbox event of a dead letter',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ failureId: z.uuid() }),
      headers: z.object({ 'idempotency-key': UuidSchema }),
    },
    responses: {
      200: {
        description: 'Retry outcome for a durable dead letter',
        content: { 'application/json': { schema: AdminFailureRetryResultSchema } },
      },
      400: {
        description: 'Invalid failure id or missing idempotency key',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Failure not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description:
          'Not retryable, already retried, or an unknown execution requiring receipt reconciliation',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Failure storage or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerStoragePaths(registry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/admin/storage',
    tags: ['admin'],
    summary: 'Read reference-safe retention and disk status (admin)',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Admission cap, used bytes, tombstones, holds and latest runs',
        content: { 'application/json': { schema: StorageStatusResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Storage status unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/admin/storage/holds',
    tags: ['admin'],
    summary: 'List active retention holds (admin)',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Active holds',
        content: { 'application/json': { schema: RetentionHoldListResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Storage status unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/storage/holds',
    tags: ['admin'],
    summary: 'Place a retention hold on a blob, document, sandbox or case (admin)',
    security: [{ sessionCookie: [] }],
    request: {
      body: { content: { 'application/json': { schema: RetentionHoldCreateSchema } } },
    },
    responses: {
      201: {
        description: 'The active hold',
        content: { 'application/json': { schema: RetentionHoldResponseSchema } },
      },
      400: {
        description: 'Invalid hold',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Storage administration unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/storage/holds/{holdId}/release',
    tags: ['admin'],
    summary: 'Release a retention hold (admin)',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ holdId: UuidSchema }) },
    responses: {
      200: {
        description: 'The released hold',
        content: { 'application/json': { schema: RetentionHoldResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Hold not found',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Storage administration unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/admin/storage/retention-runs',
    tags: ['admin'],
    summary: 'Request a reference-safe retention run (admin)',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: { content: { 'application/json': { schema: RetentionRunRequestSchema } } },
    },
    responses: {
      202: {
        description: 'The persisted pending run; the worker executes it with a lease',
        content: { 'application/json': { schema: RetentionRunResponseSchema } },
      },
      400: {
        description: 'Invalid key, mode or batch size',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Storage administration unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/admin/storage/retention-runs/{runId}',
    tags: ['admin'],
    summary: 'Read a retention run and its counts (admin)',
    security: [{ sessionCookie: [] }],
    request: { params: z.object({ runId: UuidSchema }) },
    responses: {
      200: {
        description: 'The run state and receipt',
        content: { 'application/json': { schema: RetentionRunResponseSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role required',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Run not found',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Storage administration unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

function registerEvaluationPaths(registry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/evaluations',
    tags: ['evaluations'],
    summary: 'List versioned offline evaluation datasets and persisted runs',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'Sandbox-scoped evaluation catalog',
        content: { 'application/json': { schema: EvaluationDatasetsViewSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Evaluation storage or active sandbox unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/evaluations/{runId}',
    tags: ['evaluations'],
    summary: 'Read a persisted evaluation run with machine and human-readable report',
    security: [{ sessionCookie: [] }],
    request: {
      params: z.object({ runId: z.uuid() }),
      query: z.object({ baseline: z.uuid().optional() }),
    },
    responses: {
      200: {
        description: 'Evaluation run detail and optional compatible baseline comparison',
        content: { 'application/json': { schema: EvaluationDetailViewSchema } },
      },
      400: {
        description: 'Invalid run or baseline id',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role denied',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      404: {
        description: 'Run or baseline not found in the active sandbox',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      409: {
        description: 'Baseline dataset/hash/metrics are not compatible',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Evaluation dataset or storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/evaluations',
    tags: ['evaluations'],
    summary: 'Start an offline-only evaluation run and persist its results',
    security: [{ sessionCookie: [] }],
    request: {
      headers: z.object({ 'idempotency-key': UuidSchema }),
      body: { content: { 'application/json': { schema: EvaluationStartRequestSchema } } },
    },
    responses: {
      200: {
        description: 'Completed offline run with result report',
        content: { 'application/json': { schema: EvaluationDetailViewSchema } },
      },
      400: {
        description: 'Missing idempotency key, unknown dataset or invalid request',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      401: {
        description: 'Session missing or expired',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      403: {
        description: 'Admin role, origin or CSRF check failed',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
      503: {
        description: 'Evaluation engine or storage unavailable',
        content: { 'application/problem+json': { schema: ProblemSchema } },
      },
    },
  });
}

export function generateOpenApiDocument() {
  const registry = new OpenAPIRegistry();
  const registered = new Set();
  for (const [name, schema] of COMPONENTS) {
    if (registered.has(name)) {
      throw new Error(`Duplicate OpenAPI component ${name}`);
    }
    registered.add(name);
    if (typeof schema.openapi !== 'function') {
      throw new Error(`Component ${name} is not extended with OpenAPI metadata`);
    }
    registry.register(name, schema);
  }

  registerAuthPaths(registry);
  registerCasePaths(registry);
  registerProposalPaths(registry);
  registerDecisionPaths(registry);
  registerDocumentPaths(registry);
  registerKnowledgePaths(registry);
  registerDashboardPaths(registry);
  registerDemoPaths(registry);
  registerVerificationPaths(registry);
  registerAdminPaths(registry);
  registerStoragePaths(registry);
  registerEvaluationPaths(registry);
  const generator = new OpenApiGeneratorV31(registry.definitions);
  const document = generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'NEXUS API Contracts',
      version: '0.1.0',
      description:
        'NEXUS API contracts generated from the shared Zod schemas. Paths are declared by the ' +
        'stage that owns the controller; later controllers remain pending.',
    },
    servers: [
      {
        url: '/api/v1',
        description: 'Declared browser API base path',
      },
    ],
  });

  document.components = document.components ?? {};
  document.components.schemas = document.components.schemas ?? {};
  for (const [name, schema] of Object.entries(RECURSIVE_COMPONENTS)) {
    addRecursiveComponent(document.components.schemas, name, schema);
  }

  document['x-nexus-implementation-status'] = {
    stage: 'F73',
    contracts: 'declared-and-frozen',
    httpControllers: 'auth, case reads, durable case intake, proposal create/edit/read and progress read, human decisions/clarification/reanalysis, no-action control, run control and run read/SSE, document upload/list/detail/content, extraction read/pages and extraction corrections, standalone structured-extraction commands and job reads, knowledge catalog/ingest/publication/revocation, document detail and index status, and lexical search, dashboard snapshot and worker briefing, replay demo catalog and launch, admin sandbox reset request/status/resume, verification review read and disagreement, runtime capabilities and model configuration admin, bounded model-revision, usage and runtime-limit administration, admin failure inspection with safe dead-letter retry, admin storage retention/holds status and run request, and versioned offline evaluation catalog/run/report reads and offline-run start',
    openapiPaths: 'auth, sandbox, case/evidence reads, case intake, proposal create/edit/read and progress read, human decision/clarification/reanalysis/no-action control, run control, run detail/event pages and persisted SSE, document upload/list/detail/content, extraction read/pages and extraction correction, standalone structured-extraction commands and job reads, knowledge catalog/ingest/publication/revocation, document detail and index status, and lexical search, dashboard snapshot and worker briefing, replay demo catalog and launch, admin sandbox reset request/status/resume, verification review read and disagreement, runtime capabilities and model configuration admin, bounded model-revision, usage and runtime-limit administration, admin failure inspection/retry, admin storage retention/holds status and run request, and evaluation catalog/detail/offline start; later controllers are declared in their owner stages',
  };

  return document;
}

function serialize(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

function main() {
  const check = process.argv.includes('--check');
  const document = generateOpenApiDocument();
  const text = serialize(document);

  if (check) {
    if (!fs.existsSync(OUTPUT_PATH)) {
      console.error('docs/openapi.json is missing; run pnpm openapi:generate');
      process.exitCode = 1;
      return;
    }
    const current = fs.readFileSync(OUTPUT_PATH, 'utf8');
    if (current !== text) {
      console.error('docs/openapi.json is out of date; run pnpm openapi:generate');
      process.exitCode = 1;
      return;
    }
    console.log('OpenAPI drift check passed.');
    return;
  }

  fs.writeFileSync(OUTPUT_PATH, text);
  console.log(`Wrote ${path.relative(ROOT, OUTPUT_PATH)} with ${Object.keys(document.components.schemas).length} components.`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);

if (invokedPath === modulePath) {
  main();
}
