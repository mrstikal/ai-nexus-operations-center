export class MemoryNotFoundError extends Error {
  constructor(message = 'Operational memory was not found') {
    super(message);
    this.name = 'MemoryNotFoundError';
  }
}

export class MemoryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryValidationError';
  }
}

export class MemoryConflictError extends Error {
  readonly conflict: string;

  constructor(conflict: string, message: string) {
    super(message);
    this.name = 'MemoryConflictError';
    this.conflict = conflict;
  }
}

export class MemoryForbiddenError extends Error {
  constructor(message = 'A distinct human reviewer must approve this memory') {
    super(message);
    this.name = 'MemoryForbiddenError';
  }
}
