import { z } from 'zod';
import { IsoUtcTimestampSchema, UuidSchema } from './common.js';

/**
 * Internal lifecycle contract between the worker adapter and the private
 * enterprise simulator. It is never exposed to the browser or to tools.
 */
export const ENTERPRISE_SANDBOX_STATUSES = [
  'active',
  'inactive',
  'frozen',
  'retired',
] as const;
export const EnterpriseSandboxStatusSchema = z.enum(ENTERPRISE_SANDBOX_STATUSES);
export type EnterpriseSandboxStatus = z.infer<typeof EnterpriseSandboxStatusSchema>;

export const EnterpriseSandboxLifecycleRequestSchema = z
  .object({
    sandboxId: UuidSchema,
  })
  .strict();
export type EnterpriseSandboxLifecycleRequest = z.infer<
  typeof EnterpriseSandboxLifecycleRequestSchema
>;

export const EnterpriseSandboxSeedRequestSchema = z
  .object({
    sandboxId: UuidSchema,
    name: z.string().min(1).max(200),
    businessEffectiveAt: IsoUtcTimestampSchema,
  })
  .strict();
export type EnterpriseSandboxSeedRequest = z.infer<
  typeof EnterpriseSandboxSeedRequestSchema
>;

export const EnterpriseSandboxLifecycleReceiptSchema = z
  .object({
    sandboxId: UuidSchema,
    status: EnterpriseSandboxStatusSchema,
    priorStatus: EnterpriseSandboxStatusSchema.nullable(),
    changed: z.boolean(),
    entityCounts: z
      .record(z.string(), z.number().int().nonnegative())
      .optional(),
  })
  .strict();
export type EnterpriseSandboxLifecycleReceipt = z.infer<
  typeof EnterpriseSandboxLifecycleReceiptSchema
>;
