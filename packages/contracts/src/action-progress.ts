import { z } from 'zod';
import {
  ActionExecutionStatusSchema,
  ActionKindSchema,
  ActionProposalDetailSchema,
} from './actions.js';
import {
  EntityRefSchema,
  IsoUtcTimestampSchema,
  ROLE_VALUES,
  RoleSchema,
  UuidSchema,
} from './common.js';

/**
 * Bounded receipt summary exposed by the progress read projection. Only the
 * persisted receipt identity and resulting enterprise entity are exposed; full
 * receipt bodies and action payloads stay out of this wire contract.
 */
export const ActionProgressReceiptSchema = z
  .object({
    id: UuidSchema,
    recordedAt: IsoUtcTimestampSchema,
    result: EntityRefSchema,
  })
  .strict();
export type ActionProgressReceipt = z.infer<typeof ActionProgressReceiptSchema>;

export const ActionProgressItemSchema = z
  .object({
    itemId: UuidSchema,
    kind: ActionKindSchema,
    status: ActionExecutionStatusSchema.nullable(),
    receipt: ActionProgressReceiptSchema.nullable(),
  })
  .strict();
export type ActionProgressItem = z.infer<typeof ActionProgressItemSchema>;

function roleRank(role: (typeof ROLE_VALUES)[number]): number {
  return ROLE_VALUES.indexOf(role);
}

const StableRoleListSchema = z
  .array(RoleSchema)
  .max(5)
  .refine(
    (roles) =>
      roles.every((role, index) => {
        const previous = roles[index - 1];
        return previous === undefined || roleRank(previous) < roleRank(role);
      }),
    'Roles must be distinct and in canonical role order',
  );

/**
 * Revision-scoped approval and execution facts. It is a viewer read, never
 * execution authority: expiry is reported separately from recorded decisions
 * and receipts so historical outcomes remain inspectable.
 */
export const ActionProposalProgressSchema = z
  .object({
    sandboxId: UuidSchema,
    asOf: IsoUtcTimestampSchema,
    detail: ActionProposalDetailSchema,
    filledRoles: StableRoleListSchema,
    missingRoles: StableRoleListSchema,
    approvalExpired: z.boolean(),
    items: z.array(ActionProgressItemSchema).max(6),
  })
  .strict();
export type ActionProposalProgress = z.infer<typeof ActionProposalProgressSchema>;
