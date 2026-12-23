import { ValidationError } from '../errors/validation-error.js';
import type { CurrencyCode } from '../types/money.js';
import { isSupportedCurrency } from '../utils/currency.js';

export function assertMatchingCurrency(
  expected: CurrencyCode,
  actual: CurrencyCode,
  context: string
): void {
  if (!isSupportedCurrency(expected) || !isSupportedCurrency(actual)) {
    throw new ValidationError(`Unsupported currency in ${context}`);
  }
  if (expected !== actual) {
    throw new ValidationError(`Currency mismatch in ${context}: expected ${expected}, got ${actual}`);
  }
}

