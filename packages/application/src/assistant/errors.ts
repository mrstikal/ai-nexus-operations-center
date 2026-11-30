export class AssistantNotFoundError extends Error {
  constructor(message = 'Assistant resource was not found') {
    super(message);
    this.name = 'AssistantNotFoundError';
  }
}

export class AssistantValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssistantValidationError';
  }
}

export class AssistantConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssistantConflictError';
  }
}
