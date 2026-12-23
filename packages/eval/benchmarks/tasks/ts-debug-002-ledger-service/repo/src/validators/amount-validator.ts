import { ValidationError } from '../errors/validation-error.js';

export function assertPositiveIntegerCents(amountCents: number, label = 'amountCents'): void {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new ValidationError(`${label} must be a positive integer, got ${amountCents}`);
  }
}

