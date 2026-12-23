import { ValidationError } from '../errors/validation-error.js';
import type { Account } from '../types/account.js';

export function assertAccountActive(account: Account | undefined, accountId: string): Account {
  if (!account) {
    throw new ValidationError(`Account not found: ${accountId}`);
  }
  if (account.frozen) {
    throw new ValidationError(`Account is frozen: ${accountId}`);
  }
  return account;
}

