import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ActionProposalProgressSchema,
  ApprovalQueueResponseSchema,
  type ActionProposalProgress,
} from '@nexus/contracts';
import {
  INITIAL_SANDBOX_ID,
  applySecurityMigrations,
  ensureSecuritySandbox,
  loginSecurity,
  requiredSecurityEnv,
  securityRequest,
  seedSecurityUsers,
  startSecurityApi,
  superuserClient,
  type ApiSession,
  type SpawnedSecurityApi,
} from '../helpers/security-harness.js';

const apiEntry = path.join(process.cwd(), 'apps/api/dist/main.js');
const SANDBOX_ID = INITIAL_SANDBOX_ID;

const USERS = [
  { username: 'f73.viewer', displayName: 'F73 Viewer', roles: ['viewer'] },
  { username: 'f73.ops', displayName: 'F73 Ops', roles: ['approver_ops', 'viewer'] },
  {
    username: 'f73.finance',
    displayName: 'F73 Finance',
    roles: ['approver_finance', 'viewer'],
  },
  {
    username: 'f73.norole',
    displayName: 'F73 No Role',
    roles: ['viewer'],
  },
] as const;

let api: SpawnedSecurityApi;
let superuser: Client;
let viewer: ApiSession;
let ops: ApiSession;
let finance: ApiSession;
let noRole: ApiSession;
let opsUserId: string;
let financeUserId: string;

interface SeedItem {
  readonly itemId: string;
  readonly kind: string;
}

interface SeededProposal {
  readonly sandboxId: string;
  readonly caseId: string;
  readonly proposalId: string;
  readonly revisionId: string;
  readonly planHash: string;
  readonly items: readonly SeedItem[];
}

function randomHash(): string {
  return createHash('sha256').update(randomUUID()).digest('hex');
}

function purchaseItem(): Record<string, unknown> {
  return {
    itemId: randomUUID(),
    target: {
      system: 'enterprise',
      type: 'purchase_order',
      id: randomUUID(),
      version: 1,
    },
    evidenceIds: [],
    payload: {
      kind: 'enterprise.create_purchase_order',
      supplierId: randomUUID(),
      sourcePurchaseOrderId: randomUUID(),
      lines: [
        {
          productId: randomUUID(),
          quantity: 1,
          agreementId: randomUUID(),
          unitPriceMinor: '1000',
          arrivalAt: '2026-12-01T09:00:00.000Z',
        },
      ],
      expediteChargeMinor: '0',
    },
    dependsOnItemIds: [],
    baseExpectedVersions: [],
  };
}

async function createCase(sandboxId = SANDBOX_ID): Promise<string> {
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, NULL, 'investigating', 1, clock_timestamp(), clock_timestamp())`,
    [id, sandboxId, `F73 progress case ${id.slice(0, 8)}`],
  );
  return id;
}

async function seedProposal(input: {
  readonly sandboxId?: string;
  readonly items?: ReadonlyArray<Record<string, unknown>>;
  readonly requiredRoles?: readonly string[];
  readonly proposalStatus?: string;
  readonly revisionState?: string;
  readonly expiresAt?: string;
  readonly createdAt?: string;
} = {}): Promise<SeededProposal> {
  const sandboxId = input.sandboxId ?? SANDBOX_ID;
  const caseId = await createCase(sandboxId);
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  const planHash = randomHash();
  const items = input.items ?? [purchaseItem()];
  const requiredRoles = input.requiredRoles ?? [
    'approver_ops',
    'approver_finance',
  ];
  const proposalStatus = input.proposalStatus ?? 'pending_approval';
  const revisionState = input.revisionState ?? proposalStatus;
  const expiresAt =
    input.expiresAt ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const createdAt = input.createdAt ?? new Date().toISOString();
  await superuser.query(
    `INSERT INTO nexus.action_proposals
       (id, sandbox_id, case_id, status, has_procurement, created_by_kind,
        created_by_id, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, true, 'workflow', 'f73-seed', 1,
             clock_timestamp(), clock_timestamp())`,
    [proposalId, sandboxId, caseId, proposalStatus],
  );
  await superuser.query(
    `INSERT INTO nexus.action_revisions
       (id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
        required_roles, aggregate_impact_minor, is_procurement, policy_revision,
        policy_content_hash, rationale, authored_by_kind, authored_by_id,
        authored_by_roles, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, 1, $4, $5, $6::jsonb, $7::jsonb, NULL, true,
             'policy-v1', $8, 'F73 progression fixture', 'workflow',
             'workflow-author', '["operator"]'::jsonb, $9,
             $10, clock_timestamp())`,
    [
      revisionId,
      sandboxId,
      proposalId,
      revisionState,
      planHash,
      JSON.stringify(items),
      JSON.stringify(requiredRoles),
      randomHash(),
      expiresAt,
      createdAt,
    ],
  );
  await superuser.query(
    `UPDATE nexus.action_proposals SET current_revision_id = $1 WHERE id = $2`,
    [revisionId, proposalId],
  );
  return {
    sandboxId,
    caseId,
    proposalId,
    revisionId,
    planHash,
    items: items.map((item) => ({
      itemId: String(item['itemId']),
      kind: String((item['payload'] as { kind: string }).kind),
    })),
  };
}

async function seedDecision(input: {
  readonly seed: SeededProposal;
  readonly role: string;
  readonly actorId: string;
  readonly decision?: 'approve' | 'reject';
  readonly state?: 'active' | 'superseded';
  readonly planHash?: string;
  readonly proposalId?: string;
  readonly revisionId?: string;
}): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.approval_decisions
       (id, sandbox_id, proposal_id, action_revision_id, plan_hash, decision,
        role, required_roles, state, actor_kind, actor_id, actor_roles, reason,
        expires_at, decided_at, superseded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7,
             '["approver_ops","approver_finance"]'::jsonb, $8, 'human', $9,
             $10::jsonb, 'F73 progression decision',
             clock_timestamp() + interval '1 day', clock_timestamp(),
             $11)`,
    [
      randomUUID(),
      input.seed.sandboxId,
      input.proposalId ?? input.seed.proposalId,
      input.revisionId ?? input.seed.revisionId,
      input.planHash ?? input.seed.planHash,
      input.decision ?? 'approve',
      input.role,
      input.state ?? 'active',
      input.actorId,
      JSON.stringify([input.role, 'viewer']),
      input.state === 'superseded' ? new Date().toISOString() : null,
    ],
  );
}

async function seedExecution(input: {
  readonly seed: SeededProposal;
  readonly item: SeedItem;
  readonly state: string;
  readonly planHash?: string;
  readonly revisionId?: string;
}): Promise<{ executionId: string; receiptKey: string }> {
  const executionId = randomUUID();
  const receiptKey = `f73-receipt-${randomUUID()}`;
  await superuser.query(
    `INSERT INTO nexus.action_executions
       (id, sandbox_id, case_id, proposal_id, action_revision_id, item_id,
        command_kind, execution_key, plan_hash, item_hash, state,
        authorization_basis, policy_revision, policy_content_hash,
        committed_minor, receipt_key, receipt_id, result_entity_type,
        result_entity_id, result_entity_version, attempt_count, created_at,
        updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'human',
             'policy-v1', $12, NULL, $13, NULL, $14, $15, 1, 1,
             clock_timestamp(), clock_timestamp())`,
    [
      executionId,
      input.seed.sandboxId,
      input.seed.caseId,
      input.seed.proposalId,
      input.revisionId ?? input.seed.revisionId,
      input.item.itemId,
      input.item.kind,
      `f73-execution-${randomUUID()}`,
      input.planHash ?? input.seed.planHash,
      randomHash(),
      input.state,
      randomHash(),
      receiptKey,
      input.state === 'succeeded' ? 'purchase_order' : null,
      input.state === 'succeeded' ? randomUUID() : null,
    ],
  );
  return { executionId, receiptKey };
}

async function seedReceipt(input: {
  readonly seed: SeededProposal;
  readonly executionId: string;
  readonly receiptKey: string;
  readonly item: SeedItem;
  readonly itemId?: string;
  readonly planHash?: string;
  readonly marker: string;
}): Promise<string> {
  const receiptId = randomUUID();
  const resultEntityId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.action_execution_receipts
       (id, sandbox_id, execution_id, receipt_key, command_kind,
        action_revision_id, item_id, plan_hash, item_hash, result_entity_type,
        result_entity_id, result_entity_version, receipt, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'purchase_order', $10, 1,
             $11::jsonb, clock_timestamp())`,
    [
      receiptId,
      input.seed.sandboxId,
      input.executionId,
      input.receiptKey,
      input.item.kind,
      input.seed.revisionId,
      input.itemId ?? input.item.itemId,
      input.planHash ?? input.seed.planHash,
      randomHash(),
      resultEntityId,
      JSON.stringify({ marker: input.marker }),
    ],
  );
  await superuser.query(
    `UPDATE nexus.action_executions
        SET receipt_id = $1, result_entity_id = $2 WHERE id = $3`,
    [receiptId, resultEntityId, input.executionId],
  );
  return receiptId;
}

async function progressFor(
  proposalId: string,
  session: ApiSession | null = viewer,
): Promise<{ status: number; body: unknown }> {
  const response = await securityRequest(
    api.baseUrl,
    `/api/v1/proposals/${proposalId}/progress`,
    session === null ? {} : { headers: { Cookie: session.cookie } },
  );
  return { status: response.status, body: response.body };
}

async function progressOrThrow(
  proposalId: string,
): Promise<ActionProposalProgress> {
  const response = await progressFor(proposalId);
  expect(response.status).toBe(200);
  return ActionProposalProgressSchema.parse(response.body);
}

async function readCounts(): Promise<Record<string, number>> {
  const result = await superuser.query<Record<string, number>>(
    `SELECT
       (SELECT count(*) FROM nexus.audit_events)::int AS audit_events,
       (SELECT count(*) FROM nexus.model_calls)::int AS model_calls,
       (SELECT count(*) FROM nexus.action_command_idempotency)::int AS commands,
       (SELECT count(*) FROM nexus.action_executions)::int AS executions,
       (SELECT count(*) FROM nexus.action_execution_receipts)::int AS receipts,
       (SELECT count(*) FROM nexus.schema_migrations)::int AS migrations`,
  );
  return result.rows[0] ?? {};
}

beforeAll(async () => {
  await applySecurityMigrations();
  await seedSecurityUsers(USERS);
  const setup = superuserClient('f73-progress-setup');
  await setup.connect();
  try {
    await ensureSecuritySandbox(setup);
  } finally {
    await setup.end();
  }
  superuser = superuserClient('f73-progress-test');
  await superuser.connect();
  const ids = await superuser.query<{ username: string; id: string }>(
    `SELECT username, id FROM nexus.users WHERE username = ANY($1::text[])`,
    [['f73.ops', 'f73.finance']],
  );
  opsUserId = ids.rows.find((row) => row.username === 'f73.ops')?.id ?? '';
  financeUserId = ids.rows.find((row) => row.username === 'f73.finance')?.id ?? '';
  expect(opsUserId).not.toBe('');
  expect(financeUserId).not.toBe('');
  await superuser.query(
    `DELETE FROM nexus.user_roles
      WHERE user_id = (SELECT id FROM nexus.users WHERE username = 'f73.norole')`,
  );
  api = await startSecurityApi(apiEntry);
  viewer = await loginSecurity(api.baseUrl, 'f73.viewer');
  ops = await loginSecurity(api.baseUrl, 'f73.ops');
  finance = await loginSecurity(api.baseUrl, 'f73.finance');
  noRole = await loginSecurity(api.baseUrl, 'f73.norole');
}, 180_000);

afterAll(async () => {
  await api?.stop();
  await superuser?.end();
});

describe('F73 revision-scoped approval and receipt progress API', () => {
  it('serves a viewer the current revision with null item facts and the standard guards', async () => {
    const seeded = await seedProposal();
    const progress = await progressOrThrow(seeded.proposalId);
    expect(progress.sandboxId).toBe(SANDBOX_ID);
    expect(progress.detail.revision.id).toBe(seeded.revisionId);
    expect(progress.detail.revision.createdBy).toMatchObject({
      kind: 'workflow',
      id: 'workflow-author',
    });
    expect(progress.filledRoles).toEqual([]);
    expect(progress.missingRoles).toEqual([
      'approver_ops',
      'approver_finance',
    ]);
    expect(progress.approvalExpired).toBe(false);
    expect(progress.items).toHaveLength(1);
    expect(progress.items[0]?.status).toBeNull();
    expect(progress.items[0]?.receipt).toBeNull();

    expect((await progressFor('not-a-uuid')).status).toBe(400);
    expect((await progressFor(seeded.proposalId, null)).status).toBe(401);
    expect((await progressFor(seeded.proposalId, noRole)).status).toBe(403);
    expect((await progressFor(randomUUID())).status).toBe(404);

    const foreignSandboxId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.sandboxes
         (id, name, status, business_effective_at, version, created_at,
          updated_at)
       VALUES ($1, 'F73 foreign sandbox', 'active', clock_timestamp(), 1,
               clock_timestamp(), clock_timestamp())`,
      [foreignSandboxId],
    );
    const foreign = await seedProposal({ sandboxId: foreignSandboxId });
    expect((await progressFor(foreign.proposalId)).status).toBe(404);
  });

  it('proves recorded roles independently of queue membership and excludes wrong bindings', async () => {
    const seeded = await seedProposal();
    await seedDecision({ seed: seeded, role: 'approver_ops', actorId: opsUserId });
    const first = await progressOrThrow(seeded.proposalId);
    expect(first.filledRoles).toEqual(['approver_ops']);
    expect(first.missingRoles).toEqual(['approver_finance']);
    const financeView = await progressFor(seeded.proposalId, finance);
    expect(financeView.status).toBe(200);
    expect(
      ActionProposalProgressSchema.parse(financeView.body).filledRoles,
    ).toEqual(first.filledRoles);

    const queue = await securityRequest(api.baseUrl, '/api/v1/approvals', {
      headers: { Cookie: ops.cookie },
    });
    expect(queue.status).toBe(200);
    const queued = ApprovalQueueResponseSchema.parse(queue.body);
    expect(
      queued.items.some((item) => item.proposal.id === seeded.proposalId),
    ).toBe(false);

    await seedDecision({
      seed: seeded,
      role: 'approver_finance',
      actorId: financeUserId,
    });
    await superuser.query(
      `UPDATE nexus.action_proposals SET status = 'approved' WHERE id = $1`,
      [seeded.proposalId],
    );
    await superuser.query(
      `UPDATE nexus.action_revisions SET state = 'approved' WHERE id = $1`,
      [seeded.revisionId],
    );
    const both = await progressOrThrow(seeded.proposalId);
    expect(both.filledRoles).toEqual(['approver_ops', 'approver_finance']);
    expect(both.missingRoles).toEqual([]);
    expect(both.detail.proposal.status).toBe('approved');

    const rejected = await seedProposal();
    await seedDecision({
      seed: rejected,
      role: 'approver_ops',
      actorId: opsUserId,
      decision: 'reject',
    });
    await seedDecision({
      seed: rejected,
      role: 'approver_finance',
      actorId: financeUserId,
      state: 'superseded',
    });
    const rejectedProgress = await progressOrThrow(rejected.proposalId);
    expect(rejectedProgress.filledRoles).toEqual([]);

    const wrongHash = await seedProposal();
    await seedDecision({
      seed: wrongHash,
      role: 'approver_ops',
      actorId: opsUserId,
      planHash: randomHash(),
    });
    expect((await progressOrThrow(wrongHash.proposalId)).filledRoles).toEqual(
      [],
    );

    const revised = await seedProposal();
    await seedDecision({
      seed: revised,
      role: 'approver_ops',
      actorId: opsUserId,
    });
    const secondRevisionId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.action_revisions
         (id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
          required_roles, aggregate_impact_minor, is_procurement,
          policy_revision, policy_content_hash, rationale, authored_by_kind,
          authored_by_id, authored_by_roles, expires_at, created_at, updated_at)
       SELECT $1, sandbox_id, proposal_id, 2, 'pending_approval', $2, items,
              required_roles, aggregate_impact_minor, is_procurement,
              policy_revision, policy_content_hash, rationale, authored_by_kind,
              authored_by_id, authored_by_roles, expires_at,
              clock_timestamp(), clock_timestamp()
         FROM nexus.action_revisions WHERE id = $3`,
      [secondRevisionId, randomHash(), revised.revisionId],
    );
    await superuser.query(
      `UPDATE nexus.action_proposals SET current_revision_id = $1 WHERE id = $2`,
      [secondRevisionId, revised.proposalId],
    );
    const afterEdit = await progressOrThrow(revised.proposalId);
    expect(afterEdit.detail.revision.id).toBe(secondRevisionId);
    expect(afterEdit.filledRoles).toEqual([]);
  });

  it('reports expiry separately from historical receipts and bounded execution states', async () => {
    const seeded = await seedProposal({
      expiresAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2025-12-30T00:00:00.000Z',
      proposalStatus: 'approved',
      revisionState: 'approved',
      items: [purchaseItem(), purchaseItem(), purchaseItem(), purchaseItem()],
    });
    await seedDecision({ seed: seeded, role: 'approver_ops', actorId: opsUserId });
    await seedDecision({
      seed: seeded,
      role: 'approver_finance',
      actorId: financeUserId,
    });

    const first = seeded.items[0]!;
    const okExecution = await seedExecution({
      seed: seeded,
      item: first,
      state: 'succeeded',
    });
    await seedReceipt({
      seed: seeded,
      executionId: okExecution.executionId,
      receiptKey: okExecution.receiptKey,
      item: first,
      marker: 'FULL_RECEIPT_BODY',
    });

    const second = seeded.items[1]!;
    const mismatched = await seedExecution({
      seed: seeded,
      item: second,
      state: 'succeeded',
    });
    await seedReceipt({
      seed: seeded,
      executionId: mismatched.executionId,
      receiptKey: mismatched.receiptKey,
      item: second,
      planHash: randomHash(),
      marker: 'WRONG_PLAN_RECEIPT',
    });

    const foreignRevision = (await seedProposal()).revisionId;
    await seedExecution({
      seed: seeded,
      item: seeded.items[2]!,
      state: 'succeeded',
      revisionId: foreignRevision,
    });

    const fourth = seeded.items[3]!;
    const wrongItemExecution = await seedExecution({
      seed: seeded,
      item: fourth,
      state: 'succeeded',
    });
    await seedReceipt({
      seed: seeded,
      executionId: wrongItemExecution.executionId,
      receiptKey: wrongItemExecution.receiptKey,
      item: fourth,
      itemId: randomUUID(),
      marker: 'WRONG_ITEM_RECEIPT',
    });

    const partial = await seedProposal({
      items: [purchaseItem(), purchaseItem(), purchaseItem()],
    });
    const partialOk = await seedExecution({
      seed: partial,
      item: partial.items[0]!,
      state: 'succeeded',
    });
    await seedReceipt({
      seed: partial,
      executionId: partialOk.executionId,
      receiptKey: partialOk.receiptKey,
      item: partial.items[0]!,
      marker: 'PARTIAL_RECEIPT',
    });
    await seedExecution({
      seed: partial,
      item: partial.items[1]!,
      state: 'unknown',
    });
    await seedExecution({
      seed: partial,
      item: partial.items[2]!,
      state: 'permanent_failure',
    });

    const before = await readCounts();
    const progress = await progressOrThrow(seeded.proposalId);
    const after = await readCounts();
    expect(after).toEqual(before);

    expect(progress.approvalExpired).toBe(true);
    expect(progress.filledRoles).toEqual(['approver_ops', 'approver_finance']);
    expect(progress.items[0]?.status).toBe('succeeded');
    expect(progress.items[0]?.receipt).toMatchObject({
      result: { system: 'enterprise', type: 'purchase_order', version: 1 },
    });
    expect(progress.items[1]?.status).toBe('succeeded');
    expect(progress.items[1]?.receipt).toBeNull();
    expect(progress.items[2]?.status).toBeNull();
    expect(progress.items[3]?.status).toBe('succeeded');
    expect(progress.items[3]?.receipt).toBeNull();

    const serialized = JSON.stringify(progress);
    expect(serialized).not.toContain('FULL_RECEIPT_BODY');
    expect(serialized).not.toContain('WRONG_PLAN_RECEIPT');
    expect(serialized).not.toContain('WRONG_ITEM_RECEIPT');
    expect(serialized).not.toContain(opsUserId);
    expect(serialized).not.toContain(financeUserId);
    expect(serialized).toContain('workflow-author');

    const partialProgress = await progressOrThrow(partial.proposalId);
    expect(partialProgress.items.map((item) => item.status)).toEqual([
      'succeeded',
      'unknown',
      'permanent_failure',
    ]);
    expect(partialProgress.items[0]?.receipt).not.toBeNull();
    expect(partialProgress.items[1]?.receipt).toBeNull();
    expect(partialProgress.items[2]?.receipt).toBeNull();
  });

  it('hides retired-sandbox proposals and maps storage failures to 503', async () => {
    const seeded = await seedProposal();
    await superuser.query(
      `UPDATE nexus.sandboxes SET status = 'inactive' WHERE id = $1`,
      [SANDBOX_ID],
    );
    try {
      expect((await progressFor(seeded.proposalId)).status).toBe(404);
    } finally {
      await superuser.query(
        `UPDATE nexus.sandboxes SET status = 'active' WHERE id = $1`,
        [SANDBOX_ID],
      );
    }

    const apiUser = requiredSecurityEnv('NEXUS_TEST_NEXUS_API_USER');
    if (!/^[a-z_][a-z0-9_]*$/i.test(apiUser)) {
      throw new Error('Unexpected API database user name');
    }
    await superuser.query(
      `REVOKE SELECT ON nexus.approval_decisions FROM ${apiUser}`,
    );
    try {
      expect((await progressFor(seeded.proposalId)).status).toBe(503);
    } finally {
      await superuser.query(
        `GRANT SELECT ON nexus.approval_decisions TO ${apiUser}`,
      );
    }
  });
});
