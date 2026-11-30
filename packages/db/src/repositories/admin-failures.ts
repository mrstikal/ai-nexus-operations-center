import { sql } from 'drizzle-orm';
import type {
  AdminDeadLetterFailure,
  AdminFailure,
  AdminUnknownExecutionFailure,
} from '@nexus/contracts';
import type { NexusDb } from '../connection.js';
import { appendAuditInTransaction } from './audit.js';

interface Row {
  [key: string]: unknown;
}

export type AdminFailureRetryOutcome =
  | { readonly kind: 'retried'; readonly eventId: string }
  | { readonly kind: 'already_retried'; readonly eventId: string }
  | { readonly kind: 'not_retryable'; readonly eventId: string | null; readonly reason: string }
  | { readonly kind: 'unknown_execution'; readonly message: string }
  | { readonly kind: 'not_found' };

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function deadLetterFailure(
  row: Row,
  hasDeadInbox: boolean,
): AdminDeadLetterFailure {
  const eventId = nullableString(row['event_id']);
  const retryable = eventId !== null && hasDeadInbox;
  return {
    kind: 'dead_letter',
    id: String(row['id']),
    consumerName: String(row['consumer_name']),
    eventId,
    eventType: nullableString(row['event_type']),
    reasonCode: String(row['reason_code']).slice(0, 100),
    reasonDetail: String(row['reason_detail']).slice(0, 500),
    createdAt: iso(row['created_at']),
    retryable,
    nextAction: retryable ? 'retry_event' : 'inspect_source',
  };
}

/**
 * Read-only failure inspection plus the bounded dead-letter retry. Unknown
 * executions never expose a force-success path; they require receipt
 * reconciliation outside this repository.
 */
export function createAdminFailureStore(db: NexusDb): {
  list(sandboxId: string): Promise<readonly AdminFailure[]>;
  retryDeadLetter(input: {
    readonly sandboxId: string;
    readonly failureId: string;
    readonly actor: { readonly kind: 'human'; readonly id: string; readonly roles: string[] };
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<AdminFailureRetryOutcome>;
} {
  return {
    async list(sandboxId) {
      const deadResult = await db.execute(sql`
        SELECT d.id, d.consumer_name, d.event_id, d.event_type, d.reason_code,
               d.reason_detail, d.created_at,
               (i.dispatch_state = 'dead') AS has_dead_inbox
        FROM nexus.dead_letters d
        LEFT JOIN nexus.event_inbox i
          ON i.sandbox_id = d.sandbox_id
         AND i.consumer_name = d.consumer_name
         AND i.event_id = d.event_id
        WHERE d.sandbox_id = ${sandboxId}
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT 100
      `);
      const dead = (deadResult.rows as Row[]).map((row) =>
        deadLetterFailure(row, row['has_dead_inbox'] === true),
      );

      const unknownResult = await db.execute(sql`
        SELECT e.id, e.case_id, e.command_kind, e.attempt_count, e.updated_at,
               (
                 SELECT a.error_code
                 FROM nexus.action_execution_attempts a
                 WHERE a.sandbox_id = e.sandbox_id AND a.execution_id = e.id
                 ORDER BY a.attempt_number DESC
                 LIMIT 1
               ) AS last_error
        FROM nexus.action_executions e
        WHERE e.sandbox_id = ${sandboxId} AND e.state = 'unknown'
        ORDER BY e.updated_at DESC, e.id DESC
        LIMIT 100
      `);
      const unknown: AdminUnknownExecutionFailure[] = (unknownResult.rows as Row[]).map(
        (row) => ({
          kind: 'unknown_execution',
          id: String(row['id']),
          caseId: String(row['case_id']),
          commandKind: String(row['command_kind']),
          attemptCount: Number(row['attempt_count'] ?? 0),
          lastError: nullableString(row['last_error']),
          updatedAt: iso(row['updated_at']),
          nextAction: 'receipt_reconciliation',
        }),
      );

      return [...dead, ...unknown].slice(0, 100);
    },

    async retryDeadLetter(input) {
      return db.transaction(async (tx) => {
        const deadRows = await tx.execute(sql`
          SELECT id, consumer_name, event_id
          FROM nexus.dead_letters
          WHERE id = ${input.failureId} AND sandbox_id = ${input.sandboxId}
        `);
        const dead = (deadRows.rows as Row[])[0];
        if (!dead) {
          const executionRows = await tx.execute(sql`
            SELECT id FROM nexus.action_executions
            WHERE id = ${input.failureId}
              AND sandbox_id = ${input.sandboxId}
              AND state = 'unknown'
            LIMIT 1
          `);
          if ((executionRows.rows as Row[])[0]) {
            return {
              kind: 'unknown_execution',
              message:
                'An unknown execution can only be reconciled from its command receipt; it can never be forced to succeeded',
            } satisfies AdminFailureRetryOutcome;
          }
          return { kind: 'not_found' } satisfies AdminFailureRetryOutcome;
        }

        const eventId = nullableString(dead['event_id']);
        if (eventId === null) {
          return {
            kind: 'not_retryable',
            eventId: null,
            reason: 'This dead letter has no event identity; inspect the source instead',
          } satisfies AdminFailureRetryOutcome;
        }

        const inboxRows = await tx.execute(sql`
          SELECT id, dispatch_state
          FROM nexus.event_inbox
          WHERE consumer_name = ${String(dead['consumer_name'])}
            AND event_id = ${eventId}
            AND sandbox_id = ${input.sandboxId}
          LIMIT 1
        `);
        const inbox = (inboxRows.rows as Row[])[0];
        if (!inbox) {
          return {
            kind: 'not_retryable',
            eventId,
            reason:
              'No durable inbox row exists for this consumer/event; retry requires the original message source',
          } satisfies AdminFailureRetryOutcome;
        }
        const dispatchState = String(inbox['dispatch_state']);
        if (dispatchState !== 'dead') {
          return {
            kind: 'already_retried',
            eventId,
          } satisfies AdminFailureRetryOutcome;
        }

        // The API role cannot update nexus.event_inbox directly. This narrow
        // function conditionally resets exactly one dead delivery and reports
        // whether it won the race against a concurrent retry.
        const retriedRows = await tx.execute(sql`
          SELECT nexus.f51_retry_dead_inbox(
            ${String(inbox['id'])},
            ${String(dead['consumer_name'])},
            ${eventId}
          ) AS retried
        `);
        if ((retriedRows.rows as Row[])[0]?.['retried'] !== true) {
          return { kind: 'already_retried', eventId } satisfies AdminFailureRetryOutcome;
        }
        await appendAuditInTransaction(tx, {
          sandboxId: input.sandboxId,
          actor: input.actor,
          requestId: input.requestId,
          correlationId: input.correlationId,
          runId: null,
          action: 'admin.failure.retry',
          targetType: 'dead_letter',
          targetId: input.failureId,
          targetVersion: null,
          beforeHash: null,
          afterHash: null,
          outcome: 'succeeded',
          details: {
            entityType: 'event',
            entityId: eventId,
            reasonCode: 'ADMIN_RETRY',
          },
        });
        return { kind: 'retried', eventId } satisfies AdminFailureRetryOutcome;
      });
    },
  };
}
