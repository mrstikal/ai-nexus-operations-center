import {
  EnterpriseInvoiceContextResponseSchema,
  GetInvoiceContextArgsSchema,
  RegisteredToolDefinitionSchema,
  type EnterpriseInvoiceContextResponse,
  type GetInvoiceContextArgs,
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
  'supplierId',
  'invoiceNumber',
  'purchaseOrderId',
  'invoiceId',
  'documentContentSha256',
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
 * Scenario B invoice context. The tool returns stored invoice, purchase-order
 * and delivery facts with prior cumulative quantities; it never reconciles,
 * approves or writes an invoice status.
 */
export function createFinanceReadToolDefinitions(
  port: EnterpriseReadPort,
): ToolDefinition[] {
  const name: ToolName = 'enterprise.get_invoice_context';
  const descriptor = RegisteredToolDefinitionSchema.parse({
    name,
    schemaVersion: 1,
    permission: ['viewer', 'operator', 'approver_ops', 'approver_finance', 'admin'],
    toolClass: 'read',
    supportedScenarios: ['B'],
    maxResults: 20,
    timeoutMs: READ_TIMEOUT_MS,
    retryable: true,
    redaction: {
      mode: 'allowlist',
      allowedFields: READ_ALLOWED_FIELDS,
    },
    budgetWeight: 1,
    argumentSchemaId: 'enterprise.get_invoice_context.arguments.v1',
    resultSchemaId: 'enterprise.get_invoice_context.result.v1',
    maxArgumentBytes: READ_ARGUMENT_BYTES,
    maxResultBytes: READ_RESULT_BYTES,
  });
  return [
    {
      descriptor,
      argumentSchema: GetInvoiceContextArgsSchema,
      resultSchema: EnterpriseInvoiceContextResponseSchema,
      countResults: (result) => {
        const context = result as EnterpriseInvoiceContextResponse;
        return (
          context.identityMatches.length +
          context.contentHashMatches.length +
          (context.purchaseOrder?.lines.length ?? 0)
        );
      },
      execute: (args, context) =>
        port.getInvoiceContext(args as GetInvoiceContextArgs, readOptions(context)),
    },
  ];
}
