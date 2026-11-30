import { z } from 'zod';

/**
 * F51 administrative failure inspection. Dead letters are transport/consumer
 * failures with a recorded event identity; unknown executions are commands
 * whose final simulator state is unknown and may only be reconciled with a
 * receipt. No schema can force an unknown command to succeeded.
 */
export const AdminFailureActionSchema = z.enum([
  'retry_event',
  'inspect_source',
  'receipt_reconciliation',
]);
export type AdminFailureAction = z.infer<typeof AdminFailureActionSchema>;

export const AdminDeadLetterFailureSchema = z
  .object({
    kind: z.literal('dead_letter'),
    id: z.uuid(),
    consumerName: z.string().min(1).max(100),
    eventId: z.uuid().nullable(),
    eventType: z.string().min(1).max(100).nullable(),
    reasonCode: z.string().min(1).max(100),
    reasonDetail: z.string().max(500),
    createdAt: z.string(),
    retryable: z.boolean(),
    nextAction: AdminFailureActionSchema,
  })
  .strict();
export type AdminDeadLetterFailure = z.infer<typeof AdminDeadLetterFailureSchema>;

export const AdminUnknownExecutionFailureSchema = z
  .object({
    kind: z.literal('unknown_execution'),
    id: z.uuid(),
    caseId: z.uuid(),
    commandKind: z.string().min(1).max(100),
    attemptCount: z.number().int().nonnegative(),
    lastError: z.string().max(200).nullable(),
    updatedAt: z.string(),
    nextAction: z.literal('receipt_reconciliation'),
  })
  .strict();
export type AdminUnknownExecutionFailure = z.infer<typeof AdminUnknownExecutionFailureSchema>;

export const AdminFailureSchema = z.discriminatedUnion('kind', [
  AdminDeadLetterFailureSchema,
  AdminUnknownExecutionFailureSchema,
]);
export type AdminFailure = z.infer<typeof AdminFailureSchema>;

export const AdminFailuresViewSchema = z
  .object({
    sandboxId: z.uuid(),
    asOf: z.string(),
    failures: z.array(AdminFailureSchema).max(100),
  })
  .strict();
export type AdminFailuresView = z.infer<typeof AdminFailuresViewSchema>;

export const AdminFailureRetryResultSchema = z
  .object({
    failureId: z.uuid(),
    action: z.enum(['retried', 'already_retried', 'not_retryable']),
    eventId: z.uuid().nullable(),
    message: z.string().min(1).max(300),
  })
  .strict();
export type AdminFailureRetryResult = z.infer<typeof AdminFailureRetryResultSchema>;
