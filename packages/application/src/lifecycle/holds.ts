import type {
  RetentionHold,
  RetentionSubjectType,
} from '@nexus/contracts';
import {
  RetentionHoldNotFoundError,
  RetentionValidationError,
  RetentionSubjectTypeSchema,
  UuidSchema,
} from '@nexus/contracts';

export interface RetentionHoldStore {
  createHold(input: {
    readonly subjectType: RetentionSubjectType;
    readonly subjectId: string;
    readonly reason: string;
    readonly createdBy: string;
  }): Promise<RetentionHold>;
  releaseHold(id: string): Promise<RetentionHold>;
  findHold(id: string): Promise<RetentionHold | null>;
  listHolds(includeReleased: boolean): Promise<readonly RetentionHold[]>;
}

export class RetentionHoldService {
  constructor(private readonly store: RetentionHoldStore) {}

  async create(input: {
    readonly subjectType: string;
    readonly subjectId: string;
    readonly reason: string;
    readonly createdBy: string;
  }): Promise<RetentionHold> {
    const subjectType = RetentionSubjectTypeSchema.safeParse(input.subjectType);
    if (!subjectType.success || !UuidSchema.safeParse(input.subjectId).success) {
      throw new RetentionValidationError(
        'A valid subject type and UUID are required',
      );
    }
    const reason = input.reason.trim();
    if (reason === '' || reason.length > 500) {
      throw new RetentionValidationError('A bounded hold reason is required');
    }
    if (input.createdBy.trim() === '') {
      throw new RetentionValidationError('The hold author is required');
    }
    return this.store.createHold({
      subjectType: subjectType.data,
      subjectId: input.subjectId,
      reason,
      createdBy: input.createdBy,
    });
  }

  async release(id: string): Promise<RetentionHold> {
    if (!UuidSchema.safeParse(id).success) {
      throw new RetentionHoldNotFoundError();
    }
    return this.store.releaseHold(id);
  }

  async list(): Promise<readonly RetentionHold[]> {
    return this.store.listHolds(false);
  }
}
