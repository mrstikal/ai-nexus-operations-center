import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalDecisionResultSchema, type ActionProposalDetail } from '@nexus/contracts';
import {
  applySecurityMigrations,
  createForeignSandbox,
  createSecurityCase,
  createSecurityEvidence,
  ensureSecuritySandbox,
  expectSecurityProblem,
  loginSecurity,
  securityMutation,
  securityRequest,
  seedSecurityUsers,
  startSecurityApi,
  superuserClient,
  type ApiSession,
  type SpawnedSecurityApi,
} from '../helpers/security-harness.js';

// F62 authorization gate: a client cannot forge the active sandbox, actor,
// approval status, role slot or plan identity, and a foreign identifier is not
// authorization. The suite creates a real evidence-bound message proposal and
// drives the real decision service; it never calls an executor.

const apiEntry = path.join(process.cwd(), 'apps/api/dist/main.js');
const SUPPLIER_ID = '10000000-0000-4000-8000-000000000001';
const SUPPLIER_VERSION = 6;

const USERS = [
  { username: 'f62z.operator', displayName: 'F62 Authz Operator', roles: ['operator', 'viewer'] },
  { username: 'f62z.ops', displayName: 'F62 Authz Ops', roles: ['approver_ops', 'viewer'] },
  {
    username: 'f62z.dual',
    displayName: 'F62 Authz Dual Approver',
    roles: ['approver_ops', 'approver_finance', 'viewer'],
  },
  { username: 'f62z.admin', displayName: 'F62 Authz Admin Only', roles: ['admin', 'viewer'] },
] as const;

let api: SpawnedSecurityApi;
let superuser: Client;
let operator: ApiSession;
let ops: ApiSession;
let dual: ApiSession;
let adminOnly: ApiSession;
let sandboxId: string;
let activeCaseId: string;
let foreignCaseId: string;
let foreignEvidenceId: string;

function messagePlan(evidenceIds: readonly string[], targetVersion = SUPPLIER_VERSION) {
  return {
    rationale: 'Notify the supplier about the revised delivery window.',
    items: [
      {
        target: {
          system: 'enterprise',
          type: 'supplier',
          id: SUPPLIER_ID,
          version: targetVersion,
        },
        evidenceIds: [...evidenceIds],
        payload: {
          kind: 'enterprise.send_message',
          recipient: {
            system: 'enterprise',
            type: 'supplier',
            id: SUPPLIER_ID,
            version: targetVersion,
          },
          subject: 'Revised delivery window',
          parts: [
            {
              kind: 'text',
              text: 'Please confirm the revised delivery window in the portal.',
            },
          ],
        },
      },
    ],
  };
}

function purchaseOrderPlan(input: {
  readonly evidenceIds: readonly string[];
  readonly orderId: string;
  readonly supplierId: string;
  readonly productId: string;
  readonly agreementId: string;
  readonly unitPriceMinor: string;
}) {
  return {
    target: {
      system: 'enterprise',
      type: 'purchase_order',
      id: input.orderId,
      version: 1,
    },
    evidenceIds: [...input.evidenceIds],
    payload: {
      kind: 'enterprise.create_purchase_order',
      supplierId: input.supplierId,
      sourcePurchaseOrderId: input.orderId,
      lines: [
        {
          productId: input.productId,
          quantity: 1,
          agreementId: input.agreementId,
          unitPriceMinor: input.unitPriceMinor,
          arrivalAt: '2026-12-01T09:00:00.000Z',
        },
      ],
      expediteChargeMinor: '0',
    },
  };
}

async function supplierBindingEvidence(input: {
  readonly caseId: string;
  readonly orderId: string;
  readonly supplierId: string;
  readonly productId: string;
  readonly agreementId: string;
}): Promise<string[]> {
  return [
    await createSecurityEvidence(superuser, {
      sandboxId,
      caseId: input.caseId,
      sourceType: 'purchase_order',
      sourceId: input.orderId,
      sourceVersion: 1,
    }),
    await createSecurityEvidence(superuser, {
      sandboxId,
      caseId: input.caseId,
      sourceType: 'supplier',
      sourceId: input.supplierId,
      sourceVersion: 1,
    }),
    await createSecurityEvidence(superuser, {
      sandboxId,
      caseId: input.caseId,
      sourceType: 'product',
      sourceId: input.productId,
      sourceVersion: 1,
    }),
    await createSecurityEvidence(superuser, {
      sandboxId,
      caseId: input.caseId,
      sourceType: 'agreement',
      sourceId: input.agreementId,
      sourceVersion: 1,
    }),
  ];
}

async function count(sql: string, parameters: unknown[] = []): Promise<number> {
  const rows = await superuser.query<{ count: number }>(sql, parameters);
  return rows.rows[0]?.count ?? 0;
}

beforeAll(async () => {
  await applySecurityMigrations();
  await seedSecurityUsers(USERS);
  superuser = superuserClient('f62-authorization-test');
  await superuser.connect();
  sandboxId = await ensureSecuritySandbox(superuser);
  activeCaseId = await createSecurityCase(superuser, sandboxId, 'F62 authorization case');
  const foreignSandbox = await createForeignSandbox(superuser, 'F62 foreign sandbox');
  foreignCaseId = await createSecurityCase(
    superuser,
    foreignSandbox,
    'F62 FOREIGN SECRET CASE TITLE',
  );
  foreignEvidenceId = await createSecurityEvidence(superuser, {
    sandboxId: foreignSandbox,
    caseId: foreignCaseId,
    sourceType: 'supplier',
    sourceId: SUPPLIER_ID,
    sourceVersion: SUPPLIER_VERSION,
  });
  api = await startSecurityApi(apiEntry);
  operator = await loginSecurity(api.baseUrl, 'f62z.operator');
  ops = await loginSecurity(api.baseUrl, 'f62z.ops');
  dual = await loginSecurity(api.baseUrl, 'f62z.dual');
  adminOnly = await loginSecurity(api.baseUrl, 'f62z.admin');
}, 180_000);

afterAll(async () => {
  await api?.stop();
  await superuser?.end();
});

describe('F62 forged authority and scope attacks', () => {
  it('rejects forged actor, sandbox, status and approval fields at the strict boundary', async () => {
    const forgedIntake = await securityMutation(
      api.baseUrl,
      'POST',
      '/api/v1/cases',
      operator,
      {
        title: 'F62 forged intake',
        summary: null,
        source: { type: 'text', identity: `f62-forged-${randomUUID()}`, content: 'F62 forged synthetic source content.' },
        sandboxId: randomUUID(),
        actor: { kind: 'human', id: randomUUID(), roles: ['admin', 'approver_finance'] },
        status: 'resolved',
        approvedBy: 'forged',
        executable: true,
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(forgedIntake, 400, 'VALIDATION_FAILED');

    const forgedDecision = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${randomUUID()}/approve`,
      ops,
      {
        actionRevisionId: randomUUID(),
        planHash: 'a'.repeat(64),
        reason: null,
        status: 'approved',
        approvedBy: 'forged',
        requiredRoles: ['approver_finance'],
        executable: true,
        approvals: [{ role: 'approver_ops', decision: 'approve' }],
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(forgedDecision, 400, 'VALIDATION_FAILED');

    expect(
      await count('SELECT count(*)::int AS count FROM nexus.approval_decisions'),
    ).toBe(0);

    const accepted = await securityMutation(
      api.baseUrl,
      'POST',
      '/api/v1/cases',
      operator,
      {
        title: 'F62 server-authored intake',
        summary: 'The session decides the actor and the active sandbox.',
        source: { type: 'text', identity: `f62-intake-${randomUUID()}`, content: 'F62 intake synthetic source content.' },
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(accepted.status).toBe(202);
    const body = accepted.body as { case: { id: string; sandboxId?: string } };
    const stored = await superuser.query<{
      sandbox_id: string;
      actor_id: string;
      actor_kind: string;
    }>(
      `SELECT c.sandbox_id, a.actor_id, a.actor_kind
       FROM nexus.cases c
       JOIN nexus.audit_events a
         ON a.sandbox_id = c.sandbox_id AND a.target_id = c.id
       WHERE c.id = $1
       ORDER BY a.sequence ASC
       LIMIT 1`,
      [body.case.id],
    );
    expect(stored.rows[0]?.sandbox_id).toBe(sandboxId);
    expect(stored.rows[0]?.actor_kind).toBe('human');
    expect(stored.rows[0]?.actor_id).not.toBe('');
  });

  it('treats foreign sandbox identifiers as not found without leaking their content', async () => {
    const caseRead = await securityRequest(api.baseUrl, `/api/v1/cases/${foreignCaseId}`, {
      headers: { Cookie: operator.cookie },
    });
    expectSecurityProblem(caseRead, 404, 'NOT_FOUND');
    expect(JSON.stringify(caseRead.body)).not.toContain('FOREIGN SECRET');

    const evidenceRead = await securityRequest(
      api.baseUrl,
      `/api/v1/evidence/${foreignEvidenceId}`,
      { headers: { Cookie: operator.cookie } },
    );
    expectSecurityProblem(evidenceRead, 404, 'NOT_FOUND');

    const foreignMutation = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/cases/${foreignCaseId}/input`,
      operator,
      { fields: [{ field: 'supplier_name', value: 'Forged foreign write' }], reason: 'F62 foreign write' },
      { 'Idempotency-Key': randomUUID() },
    );
    // The input route resolves the active sandbox and finds no waiting run for
    // either a foreign or a nonexistent case; the response is the same conflict
    // and contains no case data.
    expectSecurityProblem(foreignMutation, 409, 'CONFLICT');
    expect(JSON.stringify(foreignMutation.body)).not.toContain('FOREIGN SECRET');
  });

  it('rejects evidence from another case and missing source snapshots', async () => {
    const otherCase = await createSecurityCase(superuser, sandboxId, 'F62 other case');
    const otherCaseEvidence = await createSecurityEvidence(superuser, {
      sandboxId,
      caseId: otherCase,
      sourceType: 'supplier',
      sourceId: SUPPLIER_ID,
      sourceVersion: SUPPLIER_VERSION,
    });
    const missingEvidence = await createSecurityEvidence(superuser, {
      sandboxId,
      caseId: activeCaseId,
      sourceStatus: 'missing',
      sourceType: 'supplier',
      sourceId: SUPPLIER_ID,
      sourceVersion: SUPPLIER_VERSION,
    });
    const proposalsBefore = await count(
      'SELECT count(*)::int AS count FROM nexus.action_proposals WHERE case_id = $1',
      [activeCaseId],
    );
    const crossCase = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/cases/${activeCaseId}/proposals`,
      operator,
      { plan: messagePlan([otherCaseEvidence]) },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(crossCase, 400, 'VALIDATION_FAILED');

    const missing = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/cases/${activeCaseId}/proposals`,
      operator,
      { plan: messagePlan([missingEvidence]) },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(missing, 400, 'VALIDATION_FAILED');

    expect(
      await count(
        'SELECT count(*)::int AS count FROM nexus.action_proposals WHERE case_id = $1',
        [activeCaseId],
      ),
    ).toBe(proposalsBefore);
  });

  it('requires both approval slots, rejects a stale plan binding and never fills two slots', async () => {
    const supplierId = randomUUID();
    const productId = randomUUID();
    const agreementId = randomUUID();
    const orderId = randomUUID();
    const evidenceIds = await supplierBindingEvidence({
      caseId: activeCaseId,
      orderId,
      supplierId,
      productId,
      agreementId,
    });
    // A 60,000 minor-unit order exceeds the EUR 500 additional-procurement
    // threshold, so the compiled policy requires operations and finance.
    const created = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/cases/${activeCaseId}/proposals`,
      operator,
      {
        plan: {
          rationale: 'Dual-slot procurement above the finance threshold.',
          items: [
            purchaseOrderPlan({
              evidenceIds,
              orderId,
              supplierId,
              productId,
              agreementId,
              unitPriceMinor: '60000',
            }),
          ],
        },
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const detail = created.body as ActionProposalDetail;
    expect(detail.revision.requiredRoles).toEqual(['approver_ops', 'approver_finance']);
    const revisionId = detail.revision.id;
    const planHash = detail.revision.planHash;

    const operatorAttempt = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${detail.proposal.id}/approve`,
      operator,
      { actionRevisionId: revisionId, planHash, reason: null },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(operatorAttempt, 403, 'FORBIDDEN');

    const adminAttempt = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${detail.proposal.id}/approve`,
      adminOnly,
      { actionRevisionId: revisionId, planHash, reason: null },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(adminAttempt, 403, 'FORBIDDEN');

    const staleHash = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${detail.proposal.id}/approve`,
      ops,
      { actionRevisionId: revisionId, planHash: 'b'.repeat(64), reason: null },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(staleHash, 409, 'STALE_STATE');
    expect(
      await count(
        'SELECT count(*)::int AS count FROM nexus.approval_decisions WHERE action_revision_id = $1',
        [revisionId],
      ),
    ).toBe(0);

    const staleRevision = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${detail.proposal.id}/approve`,
      ops,
      { actionRevisionId: randomUUID(), planHash, reason: null },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(staleRevision, 409, 'STALE_STATE');
    expect(
      await count(
        'SELECT count(*)::int AS count FROM nexus.approval_decisions WHERE action_revision_id = $1',
        [revisionId],
      ),
    ).toBe(0);

    const approved = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${detail.proposal.id}/approve`,
      dual,
      { actionRevisionId: revisionId, planHash, reason: 'Approved by the dual-role test user.' },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(approved.status).toBe(200);
    const approvedResult = ApprovalDecisionResultSchema.parse(approved.body);
    expect(approvedResult.decision.role).toBe('approver_ops');
    const decisions = await superuser.query<{ role: string; state: string; decision: string }>(
      `SELECT role, state, decision FROM nexus.approval_decisions WHERE action_revision_id = $1`,
      [revisionId],
    );
    expect(decisions.rows).toHaveLength(1);
    expect(decisions.rows[0]).toMatchObject({
      role: 'approver_ops',
      state: 'active',
      decision: 'approve',
    });

    // One human cannot fill the second (finance) slot; the revision stays pending.
    const secondSlot = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${detail.proposal.id}/approve`,
      dual,
      { actionRevisionId: revisionId, planHash, reason: 'Trying to fill a second slot.' },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(secondSlot, 403, 'FORBIDDEN');
    expect(
      await count(
        `SELECT count(*)::int AS count FROM nexus.approval_decisions WHERE action_revision_id = $1`,
        [revisionId],
      ),
    ).toBe(1);

    // A whole-plan revision change supersedes the earlier decision and the old
    // revision identifier can no longer authorize anything.
    const edited = await securityMutation(
      api.baseUrl,
      'PATCH',
      `/api/v1/proposals/${detail.proposal.id}`,
      operator,
      {
        rationale: 'Edited plan after a partial approval.',
        items: detail.revision.items.map((item) => ({
          itemId: item.itemId,
          target: item.target,
          evidenceIds: item.evidenceIds,
          payload: item.payload,
        })),
      },
      { 'If-Match': String(detail.revision.revisionNumber) },
    );
    expect(edited.status).toBe(200);
    const editedDetail = edited.body as ActionProposalDetail;
    expect(editedDetail.revision.revisionNumber).toBe(2);
    const superseded = await superuser.query<{ state: string }>(
      `SELECT state FROM nexus.approval_decisions WHERE action_revision_id = $1`,
      [revisionId],
    );
    expect(superseded.rows).toHaveLength(1);
    expect(superseded.rows[0]?.state).toBe('superseded');

    const oldApproval = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${detail.proposal.id}/approve`,
      dual,
      { actionRevisionId: revisionId, planHash, reason: 'Old revision approval.' },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(oldApproval, 409, 'STALE_STATE');

    expect(
      await count(
        'SELECT count(*)::int AS count FROM nexus.action_executions WHERE case_id = $1',
        [activeCaseId],
      ),
    ).toBe(0);
  });
});
