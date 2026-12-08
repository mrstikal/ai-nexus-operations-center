import { z } from 'zod';
import {
  ActorSchema,
  CostSchema,
  EntityIdSchema,
  JsonValueSchema,
  RoleSchema,
  UuidSchema,
} from './common.js';

export const MODEL_ROLES = [
  'classify',
  'extract',
  'vision',
  'embed',
  'analyse',
  'verify',
  'write',
] as const;
export const ModelRoleSchema = z.enum(MODEL_ROLES);
export type ModelRole = z.infer<typeof ModelRoleSchema>;

export const MODEL_CAPABILITIES = [
  'structured_json',
  'tool',
  'vision',
  'embedding',
  'streaming',
] as const;
export const ModelCapabilitySchema = z.enum(MODEL_CAPABILITIES);
export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

export const TOOL_NAMES = [
  'enterprise.get_purchase_order',
  'enterprise.get_inventory',
  'enterprise.get_affected_orders',
  'enterprise.list_alternatives',
  'enterprise.get_customer_context',
  'enterprise.get_invoice_context',
  'domain.calculate_supply_options',
  'domain.reconcile_document',
  'knowledge.search',
  'actions.propose',
  'cases.add_internal_note',
  'cases.search',
  'evidence.get',
  'memory.get_approved',
] as const;
export const ToolNameSchema = z.enum(TOOL_NAMES);
export type ToolName = z.infer<typeof ToolNameSchema>;

export const ToolClassSchema = z.enum(['read', 'compute', 'propose', 'auto_note']);
export type ToolClass = z.infer<typeof ToolClassSchema>;

export const ToolDefinitionSchema = z
  .object({
    name: ToolNameSchema,
    schemaVersion: z.number().int().positive(),
    permission: z.array(RoleSchema).min(1).max(5),
    toolClass: ToolClassSchema,
    supportedScenarios: z.array(z.string().min(1).max(100)).max(10),
    maxResults: z.number().int().positive().max(1000),
    timeoutMs: z.number().int().positive().max(120_000),
    retryable: z.boolean(),
    redaction: z
      .object({
        mode: z.enum(['none', 'allowlist']),
        allowedFields: z.array(z.string().min(1).max(100)).max(50),
      })
      .strict(),
    budgetWeight: z.number().int().nonnegative().max(100),
  })
  .strict();
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export const MAX_VISION_CROP_BASE64_CHARS = 8 * 1024 * 1024;

export const ModelMessageContentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().min(1).max(16_000) }).strict(),
  z
    .object({
      kind: z.literal('image_ref'),
      documentVersionId: EntityIdSchema,
      page: z.number().int().positive().max(1000),
    })
    .strict(),
  z
    .object({
      kind: z.literal('image_data'),
      mediaType: z.enum(['image/png', 'image/jpeg']),
      base64: z.string().min(1).max(MAX_VISION_CROP_BASE64_CHARS),
    })
    .strict(),
]);
export type ModelMessageContent = z.infer<typeof ModelMessageContentSchema>;

export const GatewayToolCallSchema = z
  .object({
    id: z.string().min(1).max(200).nullable(),
    name: z.string().min(1).max(120),
    arguments: JsonValueSchema,
  })
  .strict();
export type GatewayToolCall = z.infer<typeof GatewayToolCallSchema>;

/**
 * Caller-supplied messages. The `system` role is deliberately absent: trusted
 * instructions live in the versioned prompt owned by the gateway, so document
 * or email text can never be submitted as a system instruction. Provider
 * adapters place the resolved prompt in their own system slot.
 */
export const ModelMessageSchema = z
  .object({
    role: z.enum(['user', 'assistant', 'tool']),
    content: z.array(ModelMessageContentSchema).min(1).max(50),
    /** Correlates a tool-role result with the assistant tool call. */
    toolCallId: z.string().min(1).max(200).optional(),
    /** Native tool calls carried by an assistant continuation message. */
    toolCalls: z
      .array(
        z
          .object({
            id: z.string().min(1).max(200).nullable(),
            name: z.string().min(1).max(120),
            arguments: z.unknown(),
          })
          .strict(),
      )
      .max(8)
      .optional(),
  })
  .strict()
  .superRefine((message, context) => {
    if (message.toolCallId !== undefined && message.role !== 'tool') {
      context.addIssue({
        code: 'custom',
        path: ['toolCallId'],
        message: 'Only a tool message may carry toolCallId',
      });
    }
    if (message.role === 'tool' && message.toolCallId === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['toolCallId'],
        message: 'A tool message requires toolCallId',
      });
    }
    if (message.toolCalls !== undefined && message.role !== 'assistant') {
      context.addIssue({
        code: 'custom',
        path: ['toolCalls'],
        message: 'Only an assistant message may carry toolCalls',
      });
    }
  });
export type ModelMessage = z.infer<typeof ModelMessageSchema>;

/**
 * Trusted native-tool context supplied by the worker for a gateway invocation.
 * The gateway overwrites/validates `sandboxId` against the budget-owner sandbox;
 * the model itself never supplies this object.
 */
export const GatewayToolContextSchema = z
  .object({
    sandboxId: UuidSchema,
    requestId: z.string().min(1).max(128),
    correlationId: z.string().min(1).max(128),
    actor: ActorSchema,
    scenario: z.enum(['A', 'B', 'C']),
    workflowStep: z
      .string()
      .regex(/^[a-z][a-z0-9_.-]{0,127}$/, 'Expected a registered workflow step'),
    timeoutMsCap: z.number().int().min(1).max(120_000).optional(),
  })
  .strict();
export type GatewayToolContext = z.infer<typeof GatewayToolContextSchema>;

export const GatewayRequestSchema = z
  .object({
    role: ModelRoleSchema,
    capabilities: z.array(ModelCapabilitySchema).max(5),
    messages: z.array(ModelMessageSchema).min(1).max(50),
    outputSchemaId: z.string().min(1).max(100),
    allowedToolNames: z.array(ToolNameSchema).max(20),
    /**
     * Evidence ids that a reviewer may cite. It is sent to a live provider as
     * an additional system constraint but is deliberately excluded from the
     * replay key so replay records stay independent of runtime UUIDs.
     */
    evidenceScope: z.array(EntityIdSchema).max(100).optional(),
    /** Trusted dispatcher context for native read/compute tools. */
    toolContext: GatewayToolContextSchema.optional(),
    workflowRunId: EntityIdSchema.nullable(),
    budgetAccountId: EntityIdSchema.nullable(),
    maxOutputTokens: z.number().int().positive().max(4000),
    stream: z.boolean(),
  })
  .strict();
export type GatewayRequest = z.infer<typeof GatewayRequestSchema>;

export type ModelUsage = z.infer<typeof ModelUsageSchema>;

export const MODEL_FAILURE_CODES = [
  'UNAUTHORIZED',
  'MODERATION',
  'CONTEXT_LENGTH',
  'PRIVACY_POLICY',
  'RATE_LIMIT',
  'TIMEOUT',
  'UNAVAILABLE',
  'SCHEMA_INVALID',
  'TOOL_LIMIT',
  'BUDGET',
  'CANCELLED',
  'UNKNOWN',
] as const;
export const ModelFailureCodeSchema = z.enum(MODEL_FAILURE_CODES);
export type ModelFailureCode = z.infer<typeof ModelFailureCodeSchema>;

export const ModelUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  })
  .strict();

export const GatewayAttributionSchema = z
  .object({
    /** Transport selected by the trusted configuration (for example openrouter/replay). */
    requestedTransport: z.string().min(1).max(100).nullable(),
    requestedModel: z.string().min(1).max(200).nullable(),
    /** Reviewed upstream provider constraint, not a model-claimed identity. */
    upstreamConstraint: z.string().min(1).max(100).nullable(),
    /** Serving identity reported by the provider, when it supplies one. */
    reportedProvider: z.string().min(1).max(200).nullable(),
    reportedModel: z.string().min(1).max(200).nullable(),
    providerRequestId: z.string().min(1).max(200).nullable(),
    invocationId: EntityIdSchema.nullable(),
    /** Immutable configuration/validation identity used for the call. */
    metadataIdentity: z.string().min(1).max(200).nullable(),
  })
  .strict();
export type GatewayAttribution = z.infer<typeof GatewayAttributionSchema>;

export const GatewayToolTraceSchema = z
  .object({
    toolName: z.string().min(1).max(120),
    outcome: z.enum(['succeeded', 'failed']),
    errorCode: z.string().min(1).max(100).nullable(),
    durationMs: z.number().int().nonnegative().max(600_000),
  })
  .strict();
export type GatewayToolTrace = z.infer<typeof GatewayToolTraceSchema>;

export const GatewaySuccessSchema = z
  .object({
    ok: z.literal(true),
    output: JsonValueSchema,
    provider: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    attemptIds: z.array(EntityIdSchema).min(1).max(2),
    usage: ModelUsageSchema.nullable(),
    cost: CostSchema,
    promptVersion: z.string().min(1).max(100),
    configRevision: z.string().min(1).max(100),
    attribution: GatewayAttributionSchema.optional(),
    toolTraces: z.array(GatewayToolTraceSchema).max(20).optional(),
    diagnostics: z.array(z.string().max(1000)).max(20),
  })
  .strict();
export type GatewaySuccess = z.infer<typeof GatewaySuccessSchema>;

export const GatewayFailureSchema = z
  .object({
    ok: z.literal(false),
    code: ModelFailureCodeSchema,
    message: z.string().min(1).max(2000),
    provider: z.string().min(1).max(100).nullable(),
    model: z.string().min(1).max(200).nullable(),
    attemptIds: z.array(EntityIdSchema).max(2),
    retryable: z.boolean(),
    cost: CostSchema.nullable(),
    promptVersion: z.string().min(1).max(100).nullable(),
    configRevision: z.string().min(1).max(100).nullable(),
    attribution: GatewayAttributionSchema.optional(),
    toolTraces: z.array(GatewayToolTraceSchema).max(20).optional(),
    diagnostics: z.array(z.string().max(1000)).max(20),
  })
  .strict();
export type GatewayFailure = z.infer<typeof GatewayFailureSchema>;

export const GatewayResultSchema = z.discriminatedUnion('ok', [
  GatewaySuccessSchema,
  GatewayFailureSchema,
]);
export type GatewayResult = z.infer<typeof GatewayResultSchema>;

export const ReviewerFindingSchema = z
  .object({
    code: z.string().min(1).max(100),
    evidenceIds: z.array(EntityIdSchema).max(20),
    message: z.string().min(1).max(2000),
  })
  .strict();
export type ReviewerFinding = z.infer<typeof ReviewerFindingSchema>;

export const ReviewerOutputSchema = z
  .object({
    verdict: z.enum(['supported', 'disputed', 'insufficient']),
    findings: z.array(ReviewerFindingSchema).max(50),
    missingFields: z.array(z.string().min(1).max(100)).max(50),
  })
  .strict();
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;

export const ToolCallSchema = z
  .object({
    name: ToolNameSchema,
    arguments: JsonValueSchema,
  })
  .strict();
export type ToolCall = z.infer<typeof ToolCallSchema>;

export interface GatewayInvocationOptions {
  /**
   * Stable logical attempt identity supplied by a workflow or retry loop.
   * Reusing it returns the recorded attempt instead of issuing provider I/O
   * again. When absent, the gateway generates one for a single invocation.
   */
  readonly invocationId?: string | null;
  /** F83 admitted execution identity recorded on every physical attempt. */
  readonly admissionId?: string | null;
  /** Aborts admission before a reservation and is forwarded to provider I/O. */
  readonly signal?: AbortSignal | undefined;
}

export interface ModelGateway {
  invoke(
    request: GatewayRequest,
    options?: GatewayInvocationOptions,
  ): Promise<GatewayResult>;
  stream(
    request: GatewayRequest,
    options?: GatewayInvocationOptions,
  ): AsyncIterable<
    | { kind: 'text_delta'; text: string }
    | { kind: 'status'; status: string }
    | { kind: 'final'; result: GatewayResult }
  >;
}
