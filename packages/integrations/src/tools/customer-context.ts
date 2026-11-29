import {
  CustomerContextResponseSchema,
  GetCustomerContextArgsSchema,
  RegisteredToolDefinitionSchema,
  type CustomerContextResponse,
  type GetCustomerContextArgs,
  type ToolName,
} from '@nexus/contracts';
import type {
  EnterpriseReadOptions,
  EnterpriseReadPort,
} from '@nexus/application/ports/enterprise';
import type { ToolCallContext } from '@nexus/application/ports/tools';
import type { ToolDefinition } from './registry.js';

const READ_TIMEOUT_MS = 5_000;
const READ_ARGUMENT_BYTES = 4_096;
const READ_RESULT_BYTES = 524_288;
const READ_ALLOWED_FIELDS = [
  'sandboxId',
  'businessEffectiveAt',
  'customerId',
  'customerReference',
  'salesOrderId',
  'salesOrderReference',
  'customerVersion',
  'salesOrderVersion',
  'communicationCursor',
  'communicationLimit',
];

function readOptions(context: ToolCallContext): EnterpriseReadOptions {
  return {
    sandboxId: context.sandboxId,
    correlationId: context.correlationId,
    timeoutMs: context.timeoutMs,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  };
}

/**
 * Scenario C customer context. The tool returns authoritative customer,
 * order, delivery, terms and prior-communication facts; identity matching and
 * every resolution command are owned by later application stages.
 */
export function createCustomerContextToolDefinitions(
  port: EnterpriseReadPort,
): ToolDefinition[] {
  const name: ToolName = 'enterprise.get_customer_context';
  const descriptor = RegisteredToolDefinitionSchema.parse({
    name,
    schemaVersion: 1,
    permission: ['viewer', 'operator', 'approver_ops', 'approver_finance', 'admin'],
    toolClass: 'read',
    supportedScenarios: ['C'],
    maxResults: 20,
    timeoutMs: READ_TIMEOUT_MS,
    retryable: true,
    redaction: {
      mode: 'allowlist',
      allowedFields: READ_ALLOWED_FIELDS,
    },
    budgetWeight: 1,
    argumentSchemaId: 'enterprise.get_customer_context.arguments.v1',
    resultSchemaId: 'enterprise.get_customer_context.result.v1',
    maxArgumentBytes: READ_ARGUMENT_BYTES,
    maxResultBytes: READ_RESULT_BYTES,
  });
  return [
    {
      descriptor,
      argumentSchema: GetCustomerContextArgsSchema,
      resultSchema: CustomerContextResponseSchema,
      countResults: (result) => {
        const context = result as CustomerContextResponse;
        return (
          context.communications.length +
          context.candidateOrders.length +
          (context.salesOrder?.lines.length ?? 0)
        );
      },
      execute: (args, context) =>
        port.getCustomerContext(args as GetCustomerContextArgs, readOptions(context)),
    },
  ];
}
