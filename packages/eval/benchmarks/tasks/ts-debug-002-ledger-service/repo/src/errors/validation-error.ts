import { LedgerError } from './ledger-error.js';

export class ValidationError extends LedgerError {
  constructor(message: string) {
    super('VALIDATION_ERROR', message);
    this.name = 'ValidationError';
  }
}

