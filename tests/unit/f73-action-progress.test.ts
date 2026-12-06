import { describe, expect, it } from 'vitest';
import {
  ActionProposalDetailSchema,
  type ActionProgressItem,
  type ActionProposalDetail,
  type Role,
} from '@nexus/contracts';
import {
  ActionProgressNotFoundError,
  ActionProgressService,
  ActionProgressValidationError,
  type ActionProgressReadResult,
  type ActionProgressSnapshot,
  type ActionProgressStore,
} from '@nexus/application/actions/progress';
import { SandboxUnavailableError } from '@nexus/application/cases/context';

const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const TIMESTAMP = '2026-12-06T12:00:00.000Z';
const HASH = 'a'.repeat(64);

function uuid(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
}

function detail(): ActionProposalDetail {
  const caseId = uuid(10);
  const proposalId = uuid(11);
  const revisionId = uuid(12);
  return ActionProposalDetailSchema.parse({
    proposal: {
      id: proposalId,
      caseId,
      sandboxId: SANDBOX_ID,
      currentRevisionId: revisionId,
      status: 'pending_approval',
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    },
    revision: {
      id: revisionId,
      proposalId,
      revisionNumber: 1,
      planHash: HASH,
      state: 'pending_approval',
      items: [
        {
          itemId: uuid(13),
          target: { system: 'nexus', type: 'case', id: caseId, version: 0 },
          evidenceIds: [],
          payload: {
            kind: 'case.add_internal_note',
            caseId,
            text: 'Observed during the demo tour.',
          },
          dependsOnItemIds: [],
          baseExpectedVersions: [],
        },
      ],
      requiredRoles: ['approver_finance', 'approver_ops'],
      policyRevision: 'policy-v1',
      policyContentHash: HASH,
      aggregateImpact: null,
      createdBy: {
        kind: 'workflow',
        id: 'workflow-author',
        roles: ['operator'],
      },
      createdAt: TIMESTAMP,
      expiresAt: '2026-12-07T12:00:00.000Z',
    },
  });
}

function snapshot(
  overrides: Partial<ActionProgressSnapshot> = {},
): ActionProgressSnapshot {
  return {
    sandboxId: SANDBOX_ID,
    asOf: TIMESTAMP,
    detail: detail(),
    filledRoles: [],
    approvalExpired: false,
    items: [
      {
        itemId: uuid(13),
        kind: 'case.add_internal_note',
        status: null,
        receipt: null,
      },
    ],
    ...overrides,
  };
}

function store(
  input: {
    readonly result?: ActionProgressReadResult;
    readonly failure?: Error;
  } = {},
): ActionProgressStore {
  return {
    async readProgress() {
      if (input.failure) {
        throw input.failure;
      }
      return (
        input.result ?? { status: 'ok', snapshot: snapshot() }
      );
    },
  };
}

describe('F73 action progress service', () => {
  it('returns the current detail with canonical filled and missing roles', async () => {
    const service = new ActionProgressService(
      store({
        result: {
          status: 'ok',
          snapshot: snapshot({
            filledRoles: [
              'approver_finance',
              'approver_ops',
              'approver_finance',
            ],
          }),
        },
      }),
    );
    const progress = await service.get(uuid(11));
    expect(progress.sandboxId).toBe(SANDBOX_ID);
    expect(progress.detail.revision.createdBy).toEqual({
      kind: 'workflow',
      id: 'workflow-author',
      roles: ['operator'],
    });
    expect(progress.filledRoles).toEqual(['approver_ops', 'approver_finance']);
    expect(progress.missingRoles).toEqual([]);
    expect(progress.approvalExpired).toBe(false);
    expect(progress.items).toHaveLength(1);
  });

  it('computes missing roles from the current required roles only', async () => {
    const service = new ActionProgressService(
      store({
        result: {
          status: 'ok',
          snapshot: snapshot({ filledRoles: ['approver_ops'] }),
        },
      }),
    );
    const progress = await service.get(uuid(11));
    expect(progress.filledRoles).toEqual(['approver_ops']);
    expect(progress.missingRoles).toEqual(['approver_finance']);
  });

  it('rejects a malformed proposal id before reading the store', async () => {
    let reads = 0;
    const failingStore: ActionProgressStore = {
      async readProgress() {
        reads += 1;
        return { status: 'not_found' };
      },
    };
    const service = new ActionProgressService(failingStore);
    await expect(service.get('not-a-uuid')).rejects.toBeInstanceOf(
      ActionProgressValidationError,
    );
    expect(reads).toBe(0);
  });

  it('hides missing, foreign and inactive sandbox results', async () => {
    await expect(
      new ActionProgressService(
        store({ result: { status: 'not_found' } }),
      ).get(uuid(11)),
    ).rejects.toBeInstanceOf(ActionProgressNotFoundError);
    await expect(
      new ActionProgressService(
        store({ result: { status: 'sandbox_inactive' } }),
      ).get(uuid(11)),
    ).rejects.toBeInstanceOf(ActionProgressNotFoundError);
    await expect(
      new ActionProgressService(
        store({ result: { status: 'sandbox_unavailable' } }),
      ).get(uuid(11)),
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it('propagates store failures to the controller as dependency errors', async () => {
    const failure = new Error('database unavailable');
    await expect(
      new ActionProgressService(store({ failure })).get(uuid(11)),
    ).rejects.toBe(failure);
  });

  it('keeps expired revision facts while passing persisted receipts through', async () => {
    const receipt = {
      id: uuid(30),
      recordedAt: TIMESTAMP,
      result: {
        system: 'enterprise' as const,
        type: 'purchase_order',
        id: uuid(31),
        version: 2,
      },
    };
    const items: ActionProgressItem[] = [
      {
        itemId: uuid(13),
        kind: 'case.add_internal_note',
        status: 'succeeded',
        receipt,
      },
    ];
    const service = new ActionProgressService(
      store({
        result: {
          status: 'ok',
          snapshot: snapshot({
            filledRoles: [
              'approver_finance',
              'approver_ops',
            ] satisfies Role[],
            approvalExpired: true,
            items,
          }),
        },
      }),
    );
    const progress = await service.get(uuid(11));
    expect(progress.approvalExpired).toBe(true);
    expect(progress.items[0]?.receipt).toEqual(receipt);
    expect(progress.missingRoles).toEqual([]);
  });
});
