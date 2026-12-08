import { randomUUID } from 'node:crypto';
import {
  EntityIdSchema,
  GatewayRequestSchema,
  type Cost,
  type GatewayAttribution,
  type GatewayFailure,
  type GatewayInvocationOptions,
  type GatewayRequest,
  type GatewayResult,
  type GatewaySuccess,
  type GatewayToolCall,
  type GatewayToolTrace,
  type JsonValue,
  type ModelFailureCode,
  type ModelGateway,
  type ModelUsage,
  type ToolInvocationContext,
  type ToolTrace,
} from '@nexus/contracts';
import {
  AiOutputError,
  findAiOutputRegistration,
  parseAiOutput,
} from '@nexus/contracts/ai-outputs';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import {
  assertModelUsage,
  estimateReservationMicrousd,
  type GatewayLimits,
  type ModelCallLedger,
  type ReserveModelCallResult,
  type RunModelCaps,
} from './budgets.js';
import {
  BudgetAdmissionError,
  ModelCallCancelledError,
  ModelLimitError,
  isRetryableCode,
} from './errors.js';
import type { ModelConfig, ResolvedRoute } from './router.js';
import { assertRequestCapabilities, resolveRoute } from './router.js';
import type { ReplayAdapter } from './replay.js';

const REPAIR_INSTRUCTION =
  'The previous response did not validate against the requested output schema. Return only a JSON value that validates against that exact schema; do not repeat this instruction.';

export interface GatewayProviderResponse {
  readonly output: unknown;
  readonly usage: ModelUsage | null;
  /** Provider-reported actual cost, or null to settle from the token tariff. */
  readonly actualCostMicrousd: string | null;
  readonly providerRequestId?: string | null;
  /** Serving identity reported by the provider, when it supplies one. */
  readonly reportedProvider?: string | null;
  readonly reportedModel?: string | null;
  /** A bounded native tool request; the gateway dispatches it or fails closed. */
  readonly toolCalls?: readonly GatewayToolCall[];
}

export interface GatewayProvider {
  invoke(input: {
    readonly route: ResolvedRoute;
    readonly request: GatewayRequest;
    readonly signal?: AbortSignal | undefined;
    /** Trusted JSON schemas for the request's allow-listed native tools. */
    readonly toolSchemas?: Readonly<Record<string, unknown>>;
  }): Promise<GatewayProviderResponse>;
}

/**
 * The trusted native-tool boundary. Implementations must validate the tool
 * name, arguments, permissions, sandbox and result bounds through the shared
 * application registry; the model never executes anything itself.
 */
export interface NativeToolDispatcher {
  schemaFor(name: string): unknown;
  execute(input: {
    readonly name: string;
    readonly arguments: JsonValue;
    readonly context: ToolInvocationContext;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly output: JsonValue; readonly trace: ToolTrace }>;
}

export interface GatewayProviderErrorDetails {
  readonly usage?: ModelUsage | null;
  readonly actualCostMicrousd?: string | null;
  /** The provider HTTP request was sent before the error was detected. */
  readonly dispatched?: boolean;
  /** Malformed provider content may be retried once with the repair prompt. */
  readonly repairEligible?: boolean;
}

export class GatewayProviderError extends Error {
  readonly usage: ModelUsage | null;
  readonly actualCostMicrousd: string | null;
  readonly dispatched: boolean;
  readonly repairEligible: boolean;

  constructor(
    readonly code: ModelFailureCode,
    message: string,
    readonly retryable = isRetryableCode(code),
    details: GatewayProviderErrorDetails = {},
  ) {
    super(message);
    this.name = 'GatewayProviderError';
    this.usage = details.usage ?? null;
    this.actualCostMicrousd = details.actualCostMicrousd ?? null;
    this.dispatched = details.dispatched === true;
    this.repairEligible = details.repairEligible === true;
  }
}

export interface SharedModelGatewayOptions {
  readonly config: ModelConfig;
  readonly limits: GatewayLimits;
  readonly ledger: ModelCallLedger;
  readonly replay?: ReplayAdapter | null;
  readonly provider?: GatewayProvider | null;
  readonly caps?: RunModelCaps | null;
  readonly toolDispatcher?: NativeToolDispatcher | null;
  readonly now?: () => Date;
}

interface AttemptOutcome {
  readonly callId: string;
  readonly outcome: 'succeeded' | 'failed' | 'uncertain';
  readonly output?: JsonValue;
  readonly usage: ModelUsage | null;
  readonly costMicrousd: string;
  readonly costBasis: 'reported' | 'estimated' | null;
  readonly failureCode: ModelFailureCode | null;
  readonly message: string | null;
  readonly retryable: boolean;
  readonly repairEligible: boolean;
  readonly diagnostics: readonly string[];
  readonly reportedProvider?: string | null;
  readonly reportedModel?: string | null;
  readonly providerRequestId?: string | null;
  readonly toolCalls?: readonly GatewayToolCall[];
  readonly toolTraces?: readonly GatewayToolTrace[];
}

function replayCost(): Cost {
  return { amountMicrousd: '0', basis: 'replay' };
}

function attribution(
  input: Partial<GatewayAttribution> = {},
): GatewayAttribution {
  return {
    requestedTransport: input.requestedTransport ?? null,
    requestedModel: input.requestedModel ?? null,
    upstreamConstraint: input.upstreamConstraint ?? null,
    reportedProvider: input.reportedProvider ?? null,
    reportedModel: input.reportedModel ?? null,
    providerRequestId: input.providerRequestId ?? null,
    invocationId: input.invocationId ?? null,
    metadataIdentity: input.metadataIdentity ?? null,
  };
}

function failure(
  code: ModelFailureCode,
  message: string,
  options: {
    readonly attemptIds?: readonly string[];
    readonly provider?: string | null;
    readonly model?: string | null;
    readonly retryable?: boolean;
    readonly cost?: Cost | null;
    readonly promptVersion?: string | null;
    readonly configRevision?: string | null;
    readonly attribution?: Partial<GatewayAttribution>;
    readonly toolTraces?: readonly GatewayToolTrace[];
    readonly diagnostics?: readonly string[];
  } = {},
): GatewayFailure {
  return {
    ok: false,
    code,
    message: message.slice(0, 2000),
    provider: options.provider ?? null,
    model: options.model ?? null,
    attemptIds: [...(options.attemptIds ?? [])],
    retryable: options.retryable ?? isRetryableCode(code),
    cost: options.cost ?? null,
    promptVersion: options.promptVersion ?? null,
    configRevision: options.configRevision ?? null,
    attribution: attribution(options.attribution),
    toolTraces: [...(options.toolTraces ?? [])].slice(0, 20),
    diagnostics: [...(options.diagnostics ?? [])]
      .map((entry) => entry.slice(0, 1000))
      .slice(0, 20),
  };
}

function repairRequest(
  request: GatewayRequest,
  schemaId: string,
): GatewayRequest | null {
  if (request.messages.length >= 50) {
    return null;
  }
  return GatewayRequestSchema.parse({
    ...request,
    messages: [
      ...request.messages,
      {
        role: 'user',
        content: [
          {
            kind: 'text',
            text: `${REPAIR_INSTRUCTION} Schema: ${schemaId}`,
          },
        ],
      },
    ],
  });
}

function actualCostFromUsage(
  usage: ModelUsage,
  pricing: ResolvedRoute['pricing'],
): bigint {
  return (
    BigInt(usage.inputTokens) * BigInt(pricing.inputMicrousdPerToken) +
    BigInt(usage.outputTokens) * BigInt(pricing.outputMicrousdPerToken)
  );
}

function assertActualCost(value: string): bigint {
  if (!/^(?:0|[1-9]\d{0,15})$/.test(value)) {
    throw new BudgetAdmissionError(
      'INVALID_AMOUNT',
      'Provider-reported cost must be a non-negative USD micro-unit amount',
    );
  }
  return BigInt(value);
}

export class SharedModelGateway implements ModelGateway {
  readonly #config: ModelConfig;
  readonly #limits: GatewayLimits;
  readonly #ledger: ModelCallLedger;
  readonly #replay: ReplayAdapter | null;
  readonly #provider: GatewayProvider | null;
  readonly #caps: RunModelCaps | null;
  readonly #toolDispatcher: NativeToolDispatcher | null;
  readonly #now: () => Date;

  constructor(options: SharedModelGatewayOptions) {
    this.#config = options.config;
    this.#limits = options.limits;
    this.#ledger = options.ledger;
    this.#replay = options.replay ?? null;
    this.#provider = options.provider ?? null;
    this.#caps = options.caps ?? null;
    this.#toolDispatcher = options.toolDispatcher ?? null;
    this.#now = options.now ?? (() => new Date());
  }

  async invoke(
    rawRequest: GatewayRequest,
    options: GatewayInvocationOptions = {},
  ): Promise<GatewayResult> {
    if (options.signal?.aborted) {
      return failure('CANCELLED', 'Model invocation was cancelled before admission', {
        retryable: false,
      });
    }
    if (
      options.invocationId !== undefined &&
      options.invocationId !== null &&
      !EntityIdSchema.safeParse(options.invocationId).success
    ) {
      return failure('SCHEMA_INVALID', 'invocationId must be a UUID', {
        retryable: false,
      });
    }
    const parsed = GatewayRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      return failure('SCHEMA_INVALID', 'Gateway request does not match its contract');
    }
    const request = parsed.data;
    if (!request.budgetAccountId) {
      return failure('BUDGET', 'A budget account is required before a model call');
    }
    if (request.workflowRunId !== null && !this.#caps) {
      return failure(
        'TOOL_LIMIT',
        'A shared run attempt counter is required for a workflow-bound model call',
        { retryable: false, diagnostics: ['run_counter_required'] },
      );
    }

    const registration = findAiOutputRegistration(request.outputSchemaId);
    if (!registration) {
      return failure(
        'SCHEMA_INVALID',
        `No validated output schema is registered for ${request.outputSchemaId}`,
      );
    }
    if (registration.role !== request.role) {
      return failure(
        'SCHEMA_INVALID',
        `Output schema ${request.outputSchemaId} is not available to role ${request.role}`,
      );
    }
    try {
      assertRequestCapabilities(request);
    } catch (error) {
      return failure(
        'SCHEMA_INVALID',
        error instanceof Error ? error.message : String(error),
      );
    }

    let primaryRoute: ResolvedRoute;
    try {
      primaryRoute = resolveRoute(this.#config, request.role, request.capabilities, false);
    } catch (error) {
      return failure('UNAVAILABLE', error instanceof Error ? error.message : String(error), {
        retryable: false,
      });
    }

    const roleOutputBound = request.role === 'analyse' ? 4000 : 2000;
    const requestOutputBound = Math.min(
      roleOutputBound,
      primaryRoute.maxOutputTokens,
      this.#limits.maxOutputTokens,
    );
    if (request.maxOutputTokens > requestOutputBound) {
      return failure(
        'SCHEMA_INVALID',
        `Requested output of ${request.maxOutputTokens} tokens exceeds the ${requestOutputBound} token bound for ${request.role}`,
        { retryable: false },
      );
    }

    const mode = this.#config.mode;
    if (mode === 'replay' && !this.#replay) {
      return failure('UNAVAILABLE', 'Replay adapter is not configured', { retryable: false });
    }
    if (mode === 'live' && !this.#provider) {
      return failure('UNAVAILABLE', 'Live provider adapter is not configured', {
        retryable: false,
      });
    }

    let sandboxId: string;
    try {
      sandboxId = await this.#resolveSandbox(request);
    } catch (error) {
      return failure(
        'BUDGET',
        error instanceof Error ? error.message : String(error),
        { diagnostics: ['budget:ACCOUNT_NOT_FOUND'] },
      );
    }

    const gatewayInvocationId = options.invocationId ?? randomUUID();
    // F83: attempt counters are scoped by durable operation owner. A workflow
    // run is the owner for consequential work; standalone assistant/briefing
    // requests use their own budget account instead of sharing one null bucket.
    const capsOwnerKey =
      request.workflowRunId ?? request.budgetAccountId ?? 'unscoped';
    const attemptIds: string[] = [];
    const toolTraces: GatewayToolTrace[] = [];
    let cumulativeCostMicrousd = 0n;
    let cumulativeUsage: ModelUsage | null = null;
    const addUsage = (usage: ModelUsage | null): void => {
      if (usage === null) {
        return;
      }
      cumulativeUsage = {
        inputTokens:
          (cumulativeUsage?.inputTokens ?? 0) + usage.inputTokens,
        outputTokens:
          (cumulativeUsage?.outputTokens ?? 0) + usage.outputTokens,
      };
    };
    const startedAt = this.#now();
    let attemptRequest = request;
    let attemptRoute = primaryRoute;
    let repaired = false;
    let usedFallback = false;
    let lastFailure: GatewayFailure | null = null;
    const attributionFor = (
      reported: Partial<GatewayAttribution> = {},
    ): GatewayAttribution =>
      attribution({
        requestedTransport: attemptRoute.provider,
        requestedModel: attemptRoute.model,
        upstreamConstraint: primaryRoute.upstreamProvider ?? null,
        invocationId: gatewayInvocationId,
        metadataIdentity: this.#config.revision,
        ...reported,
      });
    const maxAttempts = Math.min(
      this.#limits.maxPhysicalAttempts,
      this.#caps ? this.#caps.limits.maxPhysicalAttempts : this.#limits.maxPhysicalAttempts,
    );

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (options.signal?.aborted) {
        return failure('CANCELLED', 'Model invocation was cancelled before provider I/O', {
          attemptIds,
          provider: attemptRoute.provider,
          model: attemptRoute.model,
          retryable: false,
          promptVersion: attemptRoute.prompt.contentHash,
          configRevision: this.#config.revision,
        });
      }
      if (
        this.#caps &&
        this.#caps.snapshotFor(capsOwnerKey).physicalAttemptsUsed >=
          this.#caps.limits.maxPhysicalAttempts
      ) {
        return failure(
          'TOOL_LIMIT',
          `Physical model attempt limit ${this.#caps.limits.maxPhysicalAttempts} reached`,
          {
            attemptIds,
            provider: attemptRoute.provider,
            model: attemptRoute.model,
            promptVersion: attemptRoute.prompt.contentHash,
            configRevision: this.#config.revision,
            diagnostics: ['physical_attempt_limit'],
          },
        );
      }

      let reservation: ReserveModelCallResult;
      try {
        const estimate = estimateReservationMicrousd(
          attemptRequest,
          attemptRoute.pricing,
          this.#limits,
          {
            promptInstructions: attemptRoute.prompt.instructions,
            maxRouteOutputTokens: attemptRoute.maxOutputTokens,
            toolNames: attemptRequest.allowedToolNames,
          },
        );
        reservation = await this.#ledger.reserveCall({
          sandboxId,
          accountId: request.budgetAccountId,
          gatewayInvocationId,
          physicalAttempt: attempt,
          workflowRunId: request.workflowRunId,
          admissionId: options.admissionId ?? null,
          maxPhysicalAttempts: this.#caps?.limits.maxPhysicalAttempts ?? null,
          role: request.role,
          outputSchemaId: request.outputSchemaId,
          schemaVersion: registration.version,
          promptVersion: attemptRoute.prompt.contentHash,
          configRevision: this.#config.revision,
          provider: attemptRoute.provider,
          model: attemptRoute.model,
          requestedModel: attemptRoute.model,
          requestedTransport: attemptRoute.provider,
          upstreamConstraint: attemptRoute.upstreamProvider ?? null,
          modelMetadataIdentity: this.#config.revision,
          mode,
          replayKey: this.#replay
            ? this.#replay.keyFor(attemptRequest, {
                promptVersion: attemptRoute.prompt.contentHash,
                configRevision: this.#config.revision,
                schemaVersion: registration.version,
                route: {
                  provider: attemptRoute.provider,
                  model: attemptRoute.model,
                },
              })
            : canonicalJsonSha256(attemptRequest),
          requestHash: canonicalJsonSha256(attemptRequest),
          reservedMicrousd: estimate.toString(),
          maxDepth: this.#limits.maxAccountDepth,
        });
      } catch (error) {
        if (error instanceof ModelCallCancelledError) {
          return failure('CANCELLED', error.message, {
            attemptIds,
            provider: attemptRoute.provider,
            model: attemptRoute.model,
            retryable: false,
            promptVersion: attemptRoute.prompt.contentHash,
            configRevision: this.#config.revision,
            diagnostics: ['workflow_cancelled'],
          });
        }
        if (error instanceof ModelLimitError) {
          return failure('TOOL_LIMIT', error.message, {
            attemptIds,
            provider: attemptRoute.provider,
            model: attemptRoute.model,
            promptVersion: attemptRoute.prompt.contentHash,
            configRevision: this.#config.revision,
            diagnostics: ['physical_attempt_limit'],
          });
        }
        if (error instanceof BudgetAdmissionError) {
          return failure('BUDGET', error.message, {
            attemptIds,
            provider: attemptRoute.provider,
            model: attemptRoute.model,
            promptVersion: attemptRoute.prompt.contentHash,
            configRevision: this.#config.revision,
            diagnostics: [`budget:${error.reason}`],
          });
        }
        return failure('UNKNOWN', error instanceof Error ? error.message : String(error), {
          attemptIds,
          promptVersion: attemptRoute.prompt.contentHash,
          configRevision: this.#config.revision,
        });
      }
      attemptIds.push(reservation.callId);

      if (reservation.reused) {
        return failure(
          'UNKNOWN',
          'Model attempt identity was already recorded; provider I/O was not repeated',
          {
            attemptIds,
            provider: attemptRoute.provider,
            model: attemptRoute.model,
            retryable: false,
            promptVersion: attemptRoute.prompt.contentHash,
            configRevision: this.#config.revision,
            diagnostics: ['attempt_reused', `attempt_state:${reservation.state}`],
          },
        );
      }

      if (options.signal?.aborted) {
        await this.#ledger.settleCall({
          sandboxId,
          callId: reservation.callId,
          outcome: 'failed',
          actualMicrousd: '0',
          usage: null,
          failureCode: 'CANCELLED',
          diagnostics: ['cancelled_before_provider_io'],
          latencyMs: this.#now().getTime() - startedAt.getTime(),
          traceEvent: 'model.call.failed',
          traceLevel: 'warn',
          traceData: {
            mode,
            provider: attemptRoute.provider,
            model: attemptRoute.model,
            failureCode: 'CANCELLED',
          },
        });
        return failure('CANCELLED', 'Model invocation was cancelled before provider I/O', {
          attemptIds,
          provider: attemptRoute.provider,
          model: attemptRoute.model,
          retryable: false,
          promptVersion: attemptRoute.prompt.contentHash,
          configRevision: this.#config.revision,
          diagnostics: ['cancelled_before_provider_io'],
        });
      }

      if (this.#caps) {
        try {
          this.#caps.consumePhysicalAttempt(capsOwnerKey);
        } catch (error) {
          await this.#ledger.settleCall({
            sandboxId,
            callId: reservation.callId,
            outcome: 'failed',
            actualMicrousd: '0',
            usage: null,
            failureCode: 'TOOL_LIMIT',
            diagnostics: ['physical_attempt_limit'],
            latencyMs: this.#now().getTime() - startedAt.getTime(),
            traceEvent: 'model.call.failed',
            traceLevel: 'warn',
            traceData: {
              mode,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              failureCode: 'TOOL_LIMIT',
            },
          });
          return failure(
            'TOOL_LIMIT',
            error instanceof Error ? error.message : String(error),
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              promptVersion: attemptRoute.prompt.contentHash,
              configRevision: this.#config.revision,
              diagnostics: ['physical_attempt_limit'],
            },
          );
        }
      }

      let outcome: AttemptOutcome;
      try {
        outcome = await this.#executeAttempt({
          sandboxId,
          attemptRequest,
          attemptRoute,
          mode,
          schemaVersion: registration.version,
          reservation,
          startedAt,
          signal: options.signal,
        });
      } catch (error) {
        if (error instanceof GatewayProviderError) {
          const aborted = options.signal?.aborted === true;
          const failureCode: ModelFailureCode = aborted ? 'CANCELLED' : error.code;
          const hadReportedAccounting =
            error.usage !== null || error.actualCostMicrousd !== null;
          let reportedUsage: ModelUsage | null = null;
          let chargedMicrousd = 0n;
          let chargeBasis: 'reported' | 'estimated' | null = null;
          let accountingValid = true;
          try {
            if (error.usage !== null) {
              reportedUsage = assertModelUsage(error.usage);
            }
            if (error.actualCostMicrousd !== null) {
              chargedMicrousd = assertActualCost(error.actualCostMicrousd);
              chargeBasis = 'reported';
            } else if (reportedUsage !== null) {
              chargedMicrousd = actualCostFromUsage(
                reportedUsage,
                attemptRoute.pricing,
              );
              chargeBasis = 'estimated';
            }
          } catch {
            accountingValid = false;
          }
          const uncertain =
            !accountingValid ||
            (!hadReportedAccounting &&
              (failureCode === 'TIMEOUT' ||
                failureCode === 'UNAVAILABLE' ||
                failureCode === 'UNKNOWN' ||
                failureCode === 'CANCELLED' ||
                (failureCode === 'SCHEMA_INVALID' && error.dispatched)));
          if (uncertain) {
            await this.#ledger.markUncertain({
              sandboxId,
              callId: reservation.callId,
              failureCode,
              diagnostics: ['uncertain_reservation_retained'],
              traceEvent: 'model.call.failed',
              traceLevel: 'warn',
              traceData: {
                mode,
                provider: attemptRoute.provider,
                model: attemptRoute.model,
                failureCode,
                uncertain: true,
              },
            });
          } else {
            await this.#ledger.settleCall({
              sandboxId,
              callId: reservation.callId,
              outcome: 'failed',
              actualMicrousd: chargedMicrousd.toString(),
              usage: reportedUsage,
              failureCode,
              costBasis: chargeBasis,
              diagnostics: hadReportedAccounting
                ? ['reported_failure_charge']
                : ['release_unspent_reservation'],
              latencyMs: this.#now().getTime() - startedAt.getTime(),
              traceEvent: 'model.call.failed',
              traceLevel: 'warn',
              traceData: {
                mode,
                provider: attemptRoute.provider,
                model: attemptRoute.model,
                failureCode,
                costMicrousd: chargedMicrousd.toString(),
                costBasis: chargeBasis,
                uncertain: false,
              },
            });
          }
          outcome = {
            callId: reservation.callId,
            outcome: uncertain ? 'uncertain' : 'failed',
            usage: reportedUsage,
            costMicrousd: chargedMicrousd.toString(),
            costBasis: chargeBasis,
            failureCode,
            message: error.message,
            retryable: aborted ? false : error.retryable,
            repairEligible: error.repairEligible,
            diagnostics: uncertain
              ? ['uncertain_reservation_retained']
              : hadReportedAccounting
                ? ['reported_failure_charge']
                : ['release_unspent_reservation'],
          };
        } else {
          // The request may already have reached the provider. Keep the full
          // reservation as an operator-visible uncertain charge and trace it.
          const aborted =
            options.signal?.aborted === true ||
            (error instanceof Error && error.name === 'AbortError');
          const failureCode: ModelFailureCode = aborted ? 'CANCELLED' : 'UNKNOWN';
          await this.#ledger.markUncertain({
            sandboxId,
            callId: reservation.callId,
            failureCode,
            diagnostics: ['uncertain_reservation_retained'],
            traceEvent: 'model.call.failed',
            traceLevel: 'warn',
            traceData: {
              mode,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              failureCode,
              uncertain: true,
            },
          });
          return failure(
            failureCode,
            error instanceof Error ? error.message : String(error),
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              retryable: false,
              promptVersion: attemptRoute.prompt.contentHash,
              configRevision: this.#config.revision,
              diagnostics: ['uncertain_reservation_retained'],
            },
          );
        }
      }

      cumulativeCostMicrousd += BigInt(outcome.costMicrousd);
      addUsage(outcome.usage);

      if (outcome.outcome === 'succeeded' && (outcome.toolCalls?.length ?? 0) > 0) {
        const calls = outcome.toolCalls ?? [];
        const attributionNow = attributionFor({
          reportedProvider: outcome.reportedProvider ?? null,
          reportedModel: outcome.reportedModel ?? null,
          providerRequestId: outcome.providerRequestId ?? null,
        });
        if (this.#toolDispatcher === null || request.toolContext === undefined) {
          return failure(
            'TOOL_LIMIT',
            'The provider requested a native tool but no bounded dispatcher is installed',
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              retryable: false,
              promptVersion: attemptRoute.prompt.contentHash,
              configRevision: this.#config.revision,
              attribution: attributionNow,
              toolTraces,
              diagnostics: ['tool_dispatcher_missing'],
            },
          );
        }
        if (attempt >= maxAttempts) {
          return failure(
            'TOOL_LIMIT',
            'Native tool round reached the physical model attempt limit',
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              retryable: false,
              promptVersion: attemptRoute.prompt.contentHash,
              configRevision: this.#config.revision,
              attribution: attributionNow,
              toolTraces,
              diagnostics: ['tool_round_attempt_limit'],
            },
          );
        }
        try {
          this.#caps?.consumeToolRound(capsOwnerKey);
          for (let index = 0; index < calls.length; index += 1) {
            this.#caps?.consumeToolCall(capsOwnerKey);
          }
        } catch (error) {
          return failure(
            'TOOL_LIMIT',
            error instanceof Error ? error.message : String(error),
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              retryable: false,
              promptVersion: attemptRoute.prompt.contentHash,
              configRevision: this.#config.revision,
              attribution: attributionNow,
              toolTraces,
              diagnostics: ['tool_round_limit'],
            },
          );
        }
        const context: ToolInvocationContext = {
          requestId: request.toolContext.requestId,
          correlationId: request.toolContext.correlationId,
          sandboxId,
          actor: request.toolContext.actor,
          scenario: request.toolContext.scenario,
          workflowStep: request.toolContext.workflowStep,
          allowedToolNames: [...request.allowedToolNames],
          ...(request.toolContext.timeoutMsCap === undefined
            ? {}
            : { timeoutMsCap: request.toolContext.timeoutMsCap }),
        };
        if (request.toolContext.sandboxId !== sandboxId) {
          return failure(
            'TOOL_LIMIT',
            'The native tool context does not match the budget-owner sandbox',
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              retryable: false,
              promptVersion: attemptRoute.prompt.contentHash,
              configRevision: this.#config.revision,
              attribution: attributionNow,
              toolTraces,
              diagnostics: ['tool_sandbox_mismatch'],
            },
          );
        }
        const results: Array<Record<string, unknown>> = [];
        for (const call of calls) {
          if (
            !(request.allowedToolNames as readonly string[]).includes(call.name)
          ) {
            return failure(
              'TOOL_LIMIT',
              `Provider requested an unregistered native tool: ${call.name.slice(0, 120)}`,
              {
                attemptIds,
                provider: attemptRoute.provider,
                model: attemptRoute.model,
                retryable: false,
                promptVersion: attemptRoute.prompt.contentHash,
                configRevision: this.#config.revision,
                attribution: attributionNow,
                toolTraces,
                diagnostics: ['tool_not_allowed'],
              },
            );
          }
          try {
            const executed = await this.#toolDispatcher.execute({
              name: call.name,
              arguments: call.arguments,
              context,
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            });
            toolTraces.push({
              toolName: call.name.slice(0, 120),
              outcome: 'succeeded',
              errorCode: null,
              durationMs: Math.min(executed.trace.durationMs, 600_000),
            });
            results.push({
              toolName: call.name,
              ok: true,
              output: executed.output,
            });
          } catch (error) {
            const code =
              typeof error === 'object' &&
              error !== null &&
              typeof (error as { code?: unknown }).code === 'string'
                ? ((error as { code: string }).code)
                : 'TOOL_PERMANENT_FAILURE';
            toolTraces.push({
              toolName: call.name.slice(0, 120),
              outcome: 'failed',
              errorCode: code.slice(0, 100),
              durationMs: 0,
            });
            return failure(
              'TOOL_LIMIT',
              `Native tool ${call.name.slice(0, 120)} was rejected: ${code}`,
              {
                attemptIds,
                provider: attemptRoute.provider,
                model: attemptRoute.model,
                retryable: false,
                promptVersion: attemptRoute.prompt.contentHash,
                configRevision: this.#config.revision,
                attribution: attributionNow,
                toolTraces,
                diagnostics: [`tool:${code}`],
              },
            );
          }
        }
        const callIds = calls.map(
          (call, index) => call.id ?? `call_${attempt}_${index}`,
        );
        const resultMessages = results.map((result, index) => ({
          role: 'tool' as const,
          content: [
            {
              kind: 'text' as const,
              text: `NATIVE_TOOL_RESULTS_JSON\n${JSON.stringify(result)}`,
            },
          ],
          toolCallId: callIds[index]!,
        }));
        const serializedResults = JSON.stringify(results);
        if (serializedResults.length > 12_000) {
          return failure(
            'TOOL_LIMIT',
            'Native tool results exceed the bounded continuation size',
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              retryable: false,
              promptVersion: attemptRoute.prompt.contentHash,
              configRevision: this.#config.revision,
              attribution: attributionNow,
              toolTraces,
              diagnostics: ['tool_result_too_large'],
            },
          );
        }
        if (attemptRequest.messages.length + 1 + resultMessages.length > 50) {
          return failure(
            'TOOL_LIMIT',
            'Native tool results cannot fit the bounded message list',
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
              retryable: false,
              promptVersion: attemptRoute.prompt.contentHash,
              configRevision: this.#config.revision,
              attribution: attributionNow,
              toolTraces,
              diagnostics: ['tool_message_limit'],
            },
          );
        }
        attemptRequest = GatewayRequestSchema.parse({
          ...attemptRequest,
          messages: [
            ...attemptRequest.messages,
            {
              role: 'assistant',
              content: [{ kind: 'text', text: 'NATIVE_TOOL_CALLS' }],
              toolCalls: calls.map((call, index) => ({
                ...call,
                id: callIds[index]!,
              })),
            },
            ...resultMessages,
          ],
        });
        continue;
      }

      if (outcome.outcome === 'succeeded') {
        const cost: Cost = mode === 'replay'
          ? replayCost()
          : {
              amountMicrousd: cumulativeCostMicrousd.toString(),
              basis: outcome.costBasis ?? 'estimated',
            };
        return {
          ok: true,
          output: outcome.output as JsonValue,
          provider: attemptRoute.provider,
          model: attemptRoute.model,
          attemptIds: [...attemptIds],
          usage: cumulativeUsage,
          cost,
          promptVersion: attemptRoute.prompt.contentHash,
          configRevision: this.#config.revision,
          attribution: attributionFor({
            reportedProvider: outcome.reportedProvider ?? null,
            reportedModel: outcome.reportedModel ?? null,
            providerRequestId: outcome.providerRequestId ?? null,
          }),
          toolTraces: [...toolTraces],
          diagnostics: attempt > 1
            ? [repaired ? 'schema_repair_attempt' : 'fallback_attempt']
            : [],
        } satisfies GatewaySuccess;
      }

      const cost: Cost | null = mode === 'replay'
        ? replayCost()
        : cumulativeCostMicrousd === 0n
          ? null
          : {
              amountMicrousd: cumulativeCostMicrousd.toString(),
              basis: outcome.costBasis ?? 'estimated',
            };
      lastFailure = failure(
        outcome.failureCode ?? 'UNKNOWN',
        outcome.message ?? 'Model call failed',
        {
          attemptIds,
          provider: attemptRoute.provider,
          model: attemptRoute.model,
          retryable: outcome.retryable,
          cost,
          promptVersion: attemptRoute.prompt.contentHash,
          configRevision: this.#config.revision,
          attribution: attributionFor({
            reportedProvider: outcome.reportedProvider ?? null,
            reportedModel: outcome.reportedModel ?? null,
            providerRequestId: outcome.providerRequestId ?? null,
          }),
          toolTraces: [...toolTraces],
          diagnostics: [
            ...outcome.diagnostics,
            attempt === 1 ? 'primary_attempt' : 'second_attempt',
          ],
        },
      );

      if (attempt >= maxAttempts) {
        break;
      }
      if (
        outcome.repairEligible &&
        !repaired &&
        !usedFallback
      ) {
        const repairedRequest = repairRequest(request, request.outputSchemaId);
        if (!repairedRequest) {
          break;
        }
        repaired = true;
        attemptRequest = repairedRequest;
        attemptRoute = primaryRoute;
        continue;
      }
      if (
        outcome.retryable &&
        this.#config.fallback &&
        !repaired &&
        !usedFallback &&
        isRetryableCode(outcome.failureCode ?? 'UNKNOWN')
      ) {
        usedFallback = true;
        try {
          attemptRoute = resolveRoute(
            this.#config,
            request.role,
            request.capabilities,
            true,
          );
        } catch (error) {
          return failure(
            'UNAVAILABLE',
            error instanceof Error ? error.message : String(error),
            {
              attemptIds,
              provider: attemptRoute.provider,
              model: attemptRoute.model,
            },
          );
        }
        attemptRequest = request;
        continue;
      }
      break;
    }

    return lastFailure ?? failure('UNKNOWN', 'Model call failed without a typed outcome', {
      attemptIds,
    });
  }

  async *stream(
    request: GatewayRequest,
    options: GatewayInvocationOptions = {},
  ): AsyncIterable<
    | { kind: 'text_delta'; text: string }
    | { kind: 'status'; status: string }
    | { kind: 'final'; result: GatewayResult }
  > {
    yield { kind: 'status', status: 'invoking' };
    yield { kind: 'final', result: await this.invoke(request, options) };
  }

  async #executeAttempt(input: {
    readonly sandboxId: string;
    readonly attemptRequest: GatewayRequest;
    readonly attemptRoute: ResolvedRoute;
    readonly mode: 'replay' | 'live';
    readonly schemaVersion: number;
    readonly reservation: ReserveModelCallResult;
    readonly startedAt: Date;
    readonly signal?: AbortSignal | undefined;
  }): Promise<AttemptOutcome> {
    const startedAt = this.#now();
    const latencyMs = (): number => Math.max(0, this.#now().getTime() - startedAt.getTime());
    const baseTrace = {
      modelRole: input.attemptRequest.role,
      outputSchemaId: input.attemptRequest.outputSchemaId,
      provider: input.attemptRoute.provider,
      model: input.attemptRoute.model,
      mode: input.mode,
    };

    if (input.mode === 'replay') {
      if (!this.#replay) {
        throw new GatewayProviderError('UNAVAILABLE', 'Replay adapter is not configured', false);
      }
      const context = {
        promptVersion: input.attemptRoute.prompt.contentHash,
        configRevision: this.#config.revision,
        schemaVersion: input.schemaVersion,
        route: {
          provider: input.attemptRoute.provider,
          model: input.attemptRoute.model,
        },
      };
      const lookup = this.#replay.lookup(input.attemptRequest, context);
      if (!lookup) {
        const replayKey = this.#replay.keyFor(input.attemptRequest, context);
        await this.#ledger.settleCall({
          sandboxId: input.sandboxId,
          callId: input.reservation.callId,
          outcome: 'failed',
          actualMicrousd: '0',
          usage: null,
          failureCode: 'UNAVAILABLE',
          diagnostics: ['replay_miss'],
          latencyMs: latencyMs(),
          traceEvent: 'model.call.failed',
          traceLevel: 'warn',
          traceData: {
            ...baseTrace,
            replayKey,
            failureCode: 'UNAVAILABLE',
          },
        });
        return {
          callId: input.reservation.callId,
          outcome: 'failed',
          usage: null,
          costMicrousd: '0',
          costBasis: null,
          failureCode: 'UNAVAILABLE',
          message: 'No replay record matches the normalized semantic request',
          retryable: false,
          repairEligible: false,
          diagnostics: ['replay_miss'],
        };
      }
      const record = lookup.record;
      if (record.outcome.kind === 'failure') {
        await this.#ledger.settleCall({
          sandboxId: input.sandboxId,
          callId: input.reservation.callId,
          outcome: 'failed',
          actualMicrousd: '0',
          usage: null,
          failureCode: record.outcome.code,
          diagnostics: ['replay_fixture', record.recordId],
          latencyMs: latencyMs(),
          traceEvent: 'model.call.failed',
          traceLevel: 'warn',
          traceData: {
            ...baseTrace,
            replayKey: lookup.replayKey,
            failureCode: record.outcome.code,
            fixture: record.recordId,
          },
        });
        return {
          callId: input.reservation.callId,
          outcome: 'failed',
          usage: null,
          costMicrousd: '0',
          costBasis: null,
          failureCode: record.outcome.code,
          message: record.outcome.message,
          retryable: record.outcome.retryable,
          repairEligible: false,
          diagnostics: ['replay_fixture', record.recordId],
        };
      }
      let output: JsonValue;
      try {
        output = parseAiOutput(
          input.attemptRequest.outputSchemaId,
          input.attemptRequest.role,
          record.outcome.output,
        );
      } catch (error) {
        const message = error instanceof AiOutputError
          ? error.message
          : 'AI output failed schema validation';
        await this.#ledger.settleCall({
          sandboxId: input.sandboxId,
          callId: input.reservation.callId,
          outcome: 'failed',
          actualMicrousd: '0',
          usage: record.outcome.recordedUsage,
          failureCode: 'SCHEMA_INVALID',
          diagnostics: ['replay_fixture', record.recordId],
          latencyMs: latencyMs(),
          traceEvent: 'model.call.failed',
          traceLevel: 'warn',
          traceData: {
            ...baseTrace,
            replayKey: lookup.replayKey,
            failureCode: 'SCHEMA_INVALID',
            fixture: record.recordId,
            usageBasis: 'demo_recorded',
          },
        });
        return {
          callId: input.reservation.callId,
          outcome: 'failed',
          usage: record.outcome.recordedUsage,
          costMicrousd: '0',
          costBasis: null,
          failureCode: 'SCHEMA_INVALID',
          message,
          retryable: false,
          repairEligible: true,
          diagnostics: ['replay_fixture', record.recordId],
        };
      }
      await this.#ledger.settleCall({
        sandboxId: input.sandboxId,
        callId: input.reservation.callId,
        outcome: 'succeeded',
        actualMicrousd: '0',
        usage: record.outcome.recordedUsage,
        failureCode: null,
        diagnostics: ['replay_fixture', record.recordId],
        latencyMs: latencyMs(),
        traceEvent: 'model.call.succeeded',
        traceLevel: 'info',
        traceData: {
          ...baseTrace,
          replayKey: lookup.replayKey,
          costMicrousd: '0',
          costBasis: 'replay',
          usageBasis: 'demo_recorded',
          fixture: record.recordId,
          inputTokens: record.outcome.recordedUsage?.inputTokens ?? null,
          outputTokens: record.outcome.recordedUsage?.outputTokens ?? null,
        },
      });
      return {
        callId: input.reservation.callId,
        outcome: 'succeeded',
        output,
        usage: record.outcome.recordedUsage,
        costMicrousd: '0',
        costBasis: 'reported',
        failureCode: null,
        message: null,
        retryable: false,
        repairEligible: false,
        diagnostics: ['replay_fixture', record.recordId],
      };
    }

    if (!this.#provider) {
      throw new GatewayProviderError('UNAVAILABLE', 'Live provider adapter is not configured', false);
    }
    const toolSchemas =
      this.#toolDispatcher !== null && input.attemptRequest.allowedToolNames.length > 0
        ? Object.fromEntries(
            input.attemptRequest.allowedToolNames.map((name) => [
              name,
              this.#toolDispatcher?.schemaFor(name) ?? null,
            ]),
          )
        : undefined;
    const response = await this.#provider.invoke({
      route: input.attemptRoute,
      request: input.attemptRequest,
      signal: input.signal,
      ...(toolSchemas === undefined ? {} : { toolSchemas }),
    });
    const reportedProvider =
      typeof response.reportedProvider === 'string' && response.reportedProvider.trim() !== ''
        ? response.reportedProvider.slice(0, 200)
        : null;
    const reportedModel =
      typeof response.reportedModel === 'string' && response.reportedModel.trim() !== ''
        ? response.reportedModel.slice(0, 200)
        : null;
    if (response.usage) {
      assertModelUsage(response.usage);
    }
    if (!response.usage && response.actualCostMicrousd === null) {
      throw new GatewayProviderError(
        'UNAVAILABLE',
        'Provider returned neither usage nor a reported cost; the reservation remains uncertain',
        false,
      );
    }
    const cost = response.actualCostMicrousd !== null
      ? assertActualCost(response.actualCostMicrousd)
      : actualCostFromUsage(
          assertModelUsage(response.usage),
          input.attemptRoute.pricing,
        );
    const costBasis = response.actualCostMicrousd !== null ? 'reported' : 'estimated';
    const upstreamConstraint = input.attemptRoute.upstreamProvider ?? null;
    const identityMismatch =
      (upstreamConstraint !== null &&
        reportedProvider !== null &&
        reportedProvider.toLowerCase() !== upstreamConstraint.toLowerCase()) ||
      (reportedModel !== null && reportedModel !== input.attemptRoute.model);
    const toolCalls = (response.toolCalls ?? []).slice(0, 8);
    if (identityMismatch) {
      const message =
        reportedModel !== null && reportedModel !== input.attemptRoute.model
          ? `Provider reported model ${reportedModel} instead of ${input.attemptRoute.model}`
          : `Provider reported upstream ${reportedProvider ?? 'unknown'} outside the selected constraint ${upstreamConstraint ?? 'none'}`;
      await this.#ledger.settleCall({
        sandboxId: input.sandboxId,
        callId: input.reservation.callId,
        outcome: 'failed',
        actualMicrousd: cost.toString(),
        usage: response.usage,
        failureCode: 'UNAVAILABLE',
        costBasis,
        diagnostics: ['provider_identity_mismatch'],
        reportedProvider,
        reportedModel,
        providerRequestId: response.providerRequestId ?? null,
        latencyMs: latencyMs(),
        traceEvent: 'model.call.failed',
        traceLevel: 'warn',
        traceData: {
          ...baseTrace,
          reportedProvider,
          reportedModel,
          failureCode: 'UNAVAILABLE',
        },
      });
      return {
        callId: input.reservation.callId,
        outcome: 'failed',
        usage: response.usage,
        costMicrousd: cost.toString(),
        costBasis,
        failureCode: 'UNAVAILABLE',
        message,
        retryable: false,
        repairEligible: false,
        diagnostics: ['provider_identity_mismatch'],
        reportedProvider,
        reportedModel,
        providerRequestId: response.providerRequestId ?? null,
      };
    }
    if (toolCalls.length > 0) {
      await this.#ledger.settleCall({
        sandboxId: input.sandboxId,
        callId: input.reservation.callId,
        outcome: 'succeeded',
        actualMicrousd: cost.toString(),
        usage: response.usage,
        failureCode: null,
        costBasis,
        diagnostics: ['native_tool_round'],
        reportedProvider,
        reportedModel,
        providerRequestId: response.providerRequestId ?? null,
        latencyMs: latencyMs(),
        traceEvent: 'model.call.succeeded',
        traceLevel: 'info',
        traceData: {
          ...baseTrace,
          costMicrousd: cost.toString(),
          costBasis,
          reportedProvider,
          reportedModel,
          toolCalls: toolCalls.length,
          inputTokens: response.usage?.inputTokens ?? null,
          outputTokens: response.usage?.outputTokens ?? null,
        },
      });
      return {
        callId: input.reservation.callId,
        outcome: 'succeeded',
        output: null as unknown as JsonValue,
        usage: response.usage,
        costMicrousd: cost.toString(),
        costBasis,
        failureCode: null,
        message: null,
        retryable: false,
        repairEligible: false,
        diagnostics: ['native_tool_round'],
        reportedProvider,
        reportedModel,
        providerRequestId: response.providerRequestId ?? null,
        toolCalls,
      };
    }
    let output: JsonValue;
    try {
      output = parseAiOutput(
        input.attemptRequest.outputSchemaId,
        input.attemptRequest.role,
        response.output,
      );
    } catch (error) {
      await this.#ledger.settleCall({
        sandboxId: input.sandboxId,
        callId: input.reservation.callId,
        outcome: 'failed',
        actualMicrousd: cost.toString(),
        usage: response.usage,
        failureCode: 'SCHEMA_INVALID',
        costBasis,
        diagnostics: ['provider_output_schema_invalid'],
        reportedProvider,
        reportedModel,
        providerRequestId: response.providerRequestId ?? null,
        latencyMs: latencyMs(),
        traceEvent: 'model.call.failed',
        traceLevel: 'warn',
        traceData: {
          ...baseTrace,
          costMicrousd: cost.toString(),
          costBasis,
          failureCode: 'SCHEMA_INVALID',
        },
      });
      return {
        callId: input.reservation.callId,
        outcome: 'failed',
        usage: response.usage,
        costMicrousd: cost.toString(),
        costBasis,
        failureCode: 'SCHEMA_INVALID',
        message: error instanceof Error ? error.message : 'AI output failed schema validation',
        retryable: false,
        repairEligible: true,
        diagnostics: ['provider_output_schema_invalid'],
        reportedProvider,
        reportedModel,
        providerRequestId: response.providerRequestId ?? null,
      };
    }
    await this.#ledger.settleCall({
      sandboxId: input.sandboxId,
      callId: input.reservation.callId,
      outcome: 'succeeded',
      actualMicrousd: cost.toString(),
      usage: response.usage,
      failureCode: null,
      costBasis,
      diagnostics: response.providerRequestId
        ? [`provider_request:${response.providerRequestId}`.slice(0, 1000)]
        : [],
      reportedProvider,
      reportedModel,
      providerRequestId: response.providerRequestId ?? null,
      latencyMs: latencyMs(),
      traceEvent: 'model.call.succeeded',
      traceLevel: 'info',
      traceData: {
        ...baseTrace,
        costMicrousd: cost.toString(),
        costBasis,
        reportedProvider,
        reportedModel,
        inputTokens: response.usage?.inputTokens ?? null,
        outputTokens: response.usage?.outputTokens ?? null,
      },
    });
    return {
      callId: input.reservation.callId,
      outcome: 'succeeded',
      output,
      usage: response.usage,
      costMicrousd: cost.toString(),
      costBasis,
      failureCode: null,
      message: null,
      retryable: false,
      repairEligible: false,
      diagnostics: [],
      reportedProvider,
      reportedModel,
      providerRequestId: response.providerRequestId ?? null,
    };
  }

  async #resolveSandbox(request: GatewayRequest): Promise<string> {
    if (!request.budgetAccountId) {
      throw new BudgetAdmissionError('ACCOUNT_NOT_FOUND', 'Budget account is required');
    }
    const account = await this.#ledger.getAccount(request.budgetAccountId);
    if (!account) {
      throw new BudgetAdmissionError('ACCOUNT_NOT_FOUND', 'Budget account does not exist');
    }
    return account.sandboxId;
  }
}
