import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  ActionExecutionStatusSchema,
  RoleSchema,
  type ActionProgressItem,
  type Role,
} from '@nexus/contracts';
import type {
  ActionProgressReadResult,
  ActionProgressStore,
} from '@nexus/application/actions/progress';
import type { NexusDb } from '../connection.js';
import { approvalDecisions } from '../schema/approvals.js';
import {
  actionExecutionReceipts,
  actionExecutions,
} from '../schema/executions.js';
import { loadProposalDetail, resolveActiveSandbox } from './actions.js';

function iso(value: Date): string {
  return value.toISOString();
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

/**
 * Read-only, revision-scoped projection adapter. One repeatable-read
 * transaction resolves the active sandbox and reads the proposal detail,
 * decisions, executions and receipts consistently, without locking or
 * invoking any expiry/audit helper.
 */
export function createActionProgressStore(db: NexusDb): ActionProgressStore {
  return {
    async readProgress(proposalId: string): Promise<ActionProgressReadResult> {
      return db.transaction(
        async (tx): Promise<ActionProgressReadResult> => {
        await tx.execute(
          sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`,
        );
        const sandbox = await resolveActiveSandbox(tx);
        if (!('id' in sandbox)) {
          return {
            status:
              sandbox.status === 'sandbox_unavailable'
                ? 'sandbox_unavailable'
                : 'sandbox_inactive',
          };
        }
        const asOfRows = asRows<{ as_of: string }>(
          await tx.execute(sql`
            SELECT to_char(
              clock_timestamp() AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
            ) AS as_of
          `),
        );
        const asOf = asOfRows[0]?.as_of ?? new Date().toISOString();
        const detail = await loadProposalDetail(tx, sandbox.id, proposalId);
        if (!detail) {
          return { status: 'not_found' };
        }
        const revision = detail.revision;

        const decisionRows = await tx
          .select({ role: approvalDecisions.role })
          .from(approvalDecisions)
          .where(
            and(
              eq(approvalDecisions.sandboxId, sandbox.id),
              eq(approvalDecisions.proposalId, detail.proposal.id),
              eq(approvalDecisions.actionRevisionId, revision.id),
              eq(approvalDecisions.planHash, revision.planHash),
              eq(approvalDecisions.decision, 'approve'),
              eq(approvalDecisions.state, 'active'),
            ),
          );
        const filledRoles: Role[] = [];
        for (const row of decisionRows) {
          const parsed = RoleSchema.safeParse(row.role);
          if (parsed.success && !filledRoles.includes(parsed.data)) {
            filledRoles.push(parsed.data);
          }
        }

        const executionRows = await tx
          .select()
          .from(actionExecutions)
          .where(
            and(
              eq(actionExecutions.sandboxId, sandbox.id),
              eq(actionExecutions.proposalId, detail.proposal.id),
              eq(actionExecutions.actionRevisionId, revision.id),
              eq(actionExecutions.planHash, revision.planHash),
            ),
          );
        const executionByItem = new Map(
          executionRows.map((row) => [row.itemId, row]),
        );
        const receiptIds = executionRows.flatMap((row) =>
          row.receiptId === null ? [] : [row.receiptId],
        );
        const receipts =
          receiptIds.length === 0
            ? []
            : await tx
                .select()
                .from(actionExecutionReceipts)
                .where(
                  and(
                    eq(actionExecutionReceipts.sandboxId, sandbox.id),
                    eq(
                      actionExecutionReceipts.actionRevisionId,
                      revision.id,
                    ),
                    eq(actionExecutionReceipts.planHash, revision.planHash),
                    inArray(actionExecutionReceipts.id, receiptIds),
                  ),
                );
        const receiptById = new Map(receipts.map((row) => [row.id, row]));

        const items: ActionProgressItem[] = revision.items.map((item) => {
          const execution = executionByItem.get(item.itemId);
          const receipt =
            execution?.receiptId === null || execution?.receiptId === undefined
              ? undefined
              : receiptById.get(execution.receiptId);
          const matchedReceipt =
            execution !== undefined &&
            receipt !== undefined &&
            receipt.executionId === execution.id &&
            receipt.itemId === item.itemId &&
            receipt.commandKind === item.payload.kind &&
            receipt.actionRevisionId === revision.id &&
            receipt.planHash === revision.planHash
              ? receipt
              : null;
          return {
            itemId: item.itemId,
            kind: item.payload.kind,
            status:
              execution === undefined
                ? null
                : ActionExecutionStatusSchema.parse(execution.state),
            receipt:
              matchedReceipt === null
                ? null
                : {
                    id: matchedReceipt.id,
                    recordedAt: iso(matchedReceipt.createdAt),
                    result: {
                      system: 'enterprise',
                      type: matchedReceipt.resultEntityType,
                      id: matchedReceipt.resultEntityId,
                      version: matchedReceipt.resultEntityVersion,
                    },
                  },
          };
        });

        return {
          status: 'ok',
          snapshot: {
            sandboxId: sandbox.id,
            asOf,
            detail,
            filledRoles,
            approvalExpired:
              Date.parse(asOf) >= Date.parse(revision.expiresAt),
            items,
          },
        };
      });
    },
  };
}
