import {
  ReconciliationResultSchema,
  ReconciliationSnapshotSchema,
  RegisteredToolDefinitionSchema,
  type ReconciliationResult,
  type ReconciliationSnapshot,
} from '@nexus/contracts';
import { reconcileInvoice } from '@nexus/domain/reconciliation/three-way';
import type { ToolDefinition } from './registry.js';

const RECONCILIATION_ALLOWED_FIELDS = [
  'ruleVersion',
  'inputHash',
  'reportHash',
  'report',
];

/**
 * Server-side deterministic three-way reconciliation. The caller passes the
 * extracted invoice fields plus authoritative PO/receipt/invoice facts; the
 * tool performs no AI inference and never writes an invoice or receipt.
 */
export function createReconciliationToolDefinition(): ToolDefinition {
  const descriptor = RegisteredToolDefinitionSchema.parse({
    name: 'domain.reconcile_document',
    schemaVersion: 1,
    permission: [
      'viewer',
      'operator',
      'approver_ops',
      'approver_finance',
      'admin',
    ],
    toolClass: 'compute',
    supportedScenarios: ['B'],
    maxResults: 100,
    timeoutMs: 5_000,
    retryable: false,
    redaction: {
      mode: 'allowlist',
      allowedFields: RECONCILIATION_ALLOWED_FIELDS,
    },
    budgetWeight: 0,
    argumentSchemaId: 'domain.reconcile_document.arguments.v1',
    resultSchemaId: 'domain.reconcile_document.result.v1',
    maxArgumentBytes: 65_536,
    maxResultBytes: 4_194_304,
  });
  return {
    descriptor,
    argumentSchema: ReconciliationSnapshotSchema,
    resultSchema: ReconciliationResultSchema,
    countResults: (result) =>
      (result as ReconciliationResult).report.discrepancies.length,
    execute: async (args) => reconcileInvoice(args as ReconciliationSnapshot),
  };
}
