import { z } from 'zod';
import { CaseDetailSchema } from './cases.js';
import { UuidSchema, plainTextSchema } from './common.js';
import { WorkflowScenarioSchema, type WorkflowScenario } from './events/payloads.js';

export const INGRESS_CASE_ROUTE = '/api/v1/cases';

export const IdempotencyKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,
    'Expected a bounded idempotency key',
  );
export type IdempotencyKey = z.infer<typeof IdempotencyKeySchema>;

export const CaseIntakeSourceSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('email'),
      messageId: z
        .string()
        .trim()
        .min(3)
        .max(200)
        .regex(/^[\x21-\x7e]+$/, 'Expected a normalized email message ID'),
      /**
       * The accessible source content. An email identity alone is not a
       * source: the operator must supply the actual message body so the case
       * records what was received rather than only a dedupe key.
       */
      content: plainTextSchema(5000),
    })
    .strict(),
  z
    .object({
      type: z.literal('document'),
      documentId: UuidSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('text'),
      identity: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .regex(/^[\x20-\x7e]+$/, 'Expected a printable text source identity'),
      content: plainTextSchema(5000),
    })
    .strict(),
]);
export type CaseIntakeSource = z.infer<typeof CaseIntakeSourceSchema>;

export const CaseIntakeRequestSchema = z
  .object({
    title: plainTextSchema(200),
    summary: z.string().min(1).max(5000).nullable(),
    source: CaseIntakeSourceSchema,
    // Explicit launcher selection; an ordinary intake defaults to supply.
    scenario: WorkflowScenarioSchema.optional(),
    /**
     * F83 admitted execution identity. Absence is explicit legacy replay with
     * visible provenance; a present identity must be admitted for this
     * sandbox and operation kind.
     */
    admissionId: UuidSchema.optional(),
  })
  .strict();
export type CaseIntakeRequest = z.infer<typeof CaseIntakeRequestSchema>;

export const CaseIntakeResponseSchema = z
  .object({
    case: CaseDetailSchema,
    eventId: UuidSchema,
    eventType: z.literal('nexus.case.created.v1'),
    queued: z.literal(true),
    deduplicated: z.boolean(),
  })
  .strict();
export type CaseIntakeResponse = z.infer<typeof CaseIntakeResponseSchema>;

export function caseIntakeSourceIdentity(source: CaseIntakeSource): string {
  switch (source.type) {
    case 'email':
      return `email:${source.messageId.trim().toLowerCase()}`;
    case 'document':
      return `document:${source.documentId}`;
    case 'text':
      return `text:${source.identity.trim()}`;
  }
}

export function normalizeCaseIntakeSource(
  source: CaseIntakeSource,
): CaseIntakeSource {
  switch (source.type) {
    case 'email':
      return {
        type: 'email',
        messageId: source.messageId.trim().toLowerCase(),
        content: source.content,
      };
    case 'document':
      return { type: 'document', documentId: source.documentId };
    case 'text':
      return {
        type: 'text',
        identity: source.identity.trim(),
        content: source.content,
      };
  }
}

/** The actual accessible source bytes/text; documents carry their own blob. */
export function caseIntakeSourceContent(
  source: CaseIntakeSource,
): string | null {
  switch (source.type) {
    case 'email':
    case 'text':
      return source.content;
    case 'document':
      return null;
  }
}

/**
 * Server-recomputable identity of the authorized intake. The browser previews
 * the same parts; workflow intake refuses an admission prepared for a different
 * title, source, content or scenario.
 */
export function caseIntakeAdmissionParts(input: {
  readonly title: string;
  readonly summary: string | null;
  readonly source: CaseIntakeSource;
  readonly scenario: WorkflowScenario;
}): string[] {
  const source = normalizeCaseIntakeSource(input.source);
  return [
    'case-intake',
    caseIntakeSourceIdentity(source),
    caseIntakeSourceContent(source) ?? '',
    input.title,
    input.summary ?? '',
    input.scenario,
  ];
}
