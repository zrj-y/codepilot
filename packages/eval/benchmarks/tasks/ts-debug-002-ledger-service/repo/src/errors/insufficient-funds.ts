import { LedgerError } from './ledger-error.js';

export class InsufficientFundsError extends LedgerError {
  constructor(accountId: string, requiredCents: number, availableCents: number) {
    super(
      'INSUFFICIENT_FUNDS',
      `Account ${accountId} requires ${requiredCents} cents but only ${availableCents} cents available`
    );
    this.name = 'InsufficientFundsError';
  }
}

