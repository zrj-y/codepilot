import { LedgerError } from './ledger-error.js';

export class IdempotencyConflictError extends LedgerError {
  constructor(key: string) {
    super(
      'IDEMPOTENCY_CONFLICT',
      `Idempotency key "${key}" was already used with a different request payload`
    );
    this.name = 'IdempotencyConflictError';
  }
}

