import {
  CaseIntakeRequestSchema,
  CaseIntakeResponseSchema,
  IdempotencyKeySchema,
  caseIntakeAdmissionParts,
  caseIntakeSourceContent,
  caseIntakeSourceIdentity,
  normalizeCaseIntakeSource,
  type Actor,
  type CaseIntakeRequest,
  type CaseIntakeResponse,
  type CaseIntakeSource,
  type WorkflowScenario,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { executionInputHashFromParts } from '../admission/operations.js';
import {
  SandboxInactiveError,
  SandboxUnavailableError,
} from '../cases/context.js';

export const CASE_INTAKE_ROUTE = '/api/v1/cases';

export interface IngressStoreInput {
  readonly actor: Actor;
  readonly route: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly sourceType: CaseIntakeSource['type'];
  readonly sourceIdentity: string;
  /** Actual accessible source content for non-document intake. */
  readonly sourceContent: string | null;
  readonly source: CaseIntakeSource;
  readonly title: string;
  readonly summary: string | null;
  readonly scenario: WorkflowScenario;
  readonly admissionId: string | null;
  /** Server-recomputed digest of the intake the admission authorized. */
  readonly admissionInputHash: string | null;
  readonly requestId: string;
  readonly correlationId: string;
}

export type IngressStoreResult =
  | { readonly status: 'accepted'; readonly response: CaseIntakeResponse }
  | { readonly status: 'duplicate'; readonly response: CaseIntakeResponse }
  | { readonly status: 'conflict' }
  | { readonly status: 'admission_invalid' }
  | { readonly status: 'admission_input_mismatch' }
  | { readonly status: 'admission_reused' }
  | { readonly status: 'document_conflict' }
  | { readonly status: 'sandbox_inactive' }
  | { readonly status: 'sandbox_unavailable' };

export interface IngressStore {
  ingest(input: IngressStoreInput): Promise<IngressStoreResult>;
  documentExists(documentId: string): Promise<boolean>;
}

export class IngressValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IngressValidationError';
  }
}

export class IngressIdempotencyMismatchError extends Error {
  constructor(message = 'Idempotency key or source identity was reused with a different body') {
    super(message);
    this.name = 'IngressIdempotencyMismatchError';
  }
}

export class DocumentReferenceNotFoundError extends Error {
  constructor(message = 'Document reference does not exist') {
    super(message);
    this.name = 'DocumentReferenceNotFoundError';
  }
}

export class DocumentAlreadyAttachedError extends Error {
  constructor(message = 'The referenced document is already attached to another case') {
    super(message);
    this.name = 'DocumentAlreadyAttachedError';
  }
}

export class IngressAdmissionError extends Error {
  constructor(message = 'The execution admission is not valid for this intake') {
    super(message);
    this.name = 'IngressAdmissionError';
  }
}

export class IngressService {
  constructor(private readonly store: IngressStore) {}

  async intake(input: {
    readonly body: unknown;
    readonly idempotencyKey: string | undefined;
    readonly actor: Actor;
    readonly requestId: string;
    readonly correlationId: string;
    /**
     * Trusted server-side parts for a non-UI launcher (demo catalog). The
     * ordinary HTTP intake always recomputes the parts from the request body.
     */
    readonly admissionInputParts?: readonly string[] | undefined;
  }): Promise<CaseIntakeResponse> {
    let parsed: CaseIntakeRequest;
    try {
      parsed = CaseIntakeRequestSchema.parse(input.body);
    } catch {
      throw new IngressValidationError('Case intake request is invalid');
    }
    let idempotencyKey: string;
    try {
      idempotencyKey = IdempotencyKeySchema.parse(input.idempotencyKey);
    } catch {
      throw new IngressValidationError('A valid Idempotency-Key header is required');
    }
    if (input.actor.roles.length === 0) {
      throw new IngressValidationError('The intake actor has no accepted role');
    }

    const source = normalizeCaseIntakeSource(parsed.source);
    if (source.type === 'document') {
      const exists = await this.store.documentExists(source.documentId);
      if (!exists) {
        throw new DocumentReferenceNotFoundError();
      }
    }
    const sourceIdentity = caseIntakeSourceIdentity(source);
    const sourceContent = caseIntakeSourceContent(source);
    const scenario = parsed.scenario ?? 'supply';
    const requestHash = canonicalJsonSha256({
      title: parsed.title,
      summary: parsed.summary,
      source,
      scenario,
      admissionId: parsed.admissionId ?? null,
    });
    const admissionInputParts =
      input.admissionInputParts ??
      caseIntakeAdmissionParts({
        title: parsed.title,
        summary: parsed.summary,
        source: parsed.source,
        scenario,
      });
    const admissionInputHash =
      parsed.admissionId === undefined
        ? null
        : executionInputHashFromParts(admissionInputParts);

    const result = await this.store.ingest({
      actor: input.actor,
      route: CASE_INTAKE_ROUTE,
      idempotencyKey,
      requestHash,
      sourceType: source.type,
      sourceIdentity,
      sourceContent,
      source,
      title: parsed.title,
      summary: parsed.summary,
      scenario,
      admissionId: parsed.admissionId ?? null,
      admissionInputHash,
      requestId: input.requestId,
      correlationId: input.correlationId,
    });
    switch (result.status) {
      case 'accepted':
        return CaseIntakeResponseSchema.parse(result.response);
      case 'duplicate':
        return CaseIntakeResponseSchema.parse({
          ...result.response,
          deduplicated: true,
        });
      case 'conflict':
        throw new IngressIdempotencyMismatchError();
      case 'admission_invalid':
        throw new IngressAdmissionError();
      case 'admission_input_mismatch':
        throw new IngressAdmissionError(
          'The intake input changed after the execution admission was prepared',
        );
      case 'admission_reused':
        throw new IngressAdmissionError(
          'The execution admission was already used by another workflow',
        );
      case 'document_conflict':
        throw new DocumentAlreadyAttachedError();
      case 'sandbox_inactive':
        throw new SandboxInactiveError();
      case 'sandbox_unavailable':
        throw new SandboxUnavailableError();
    }
  }
}
