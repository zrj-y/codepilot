import { ValidationError } from '../errors/validation-error.js';
import type { TransferRequest } from '../types/transfer.js';
import { assertPositiveIntegerCents } from './amount-validator.js';

export function validateTransferRequest(req: TransferRequest): void {
  if (req.fromAccountId === req.toAccountId) {
    throw new ValidationError('fromAccountId and toAccountId must be different');
  }
  assertPositiveIntegerCents(req.amountCents, 'amountCents');
  if (req.feeRateBps !== undefined && (req.feeRateBps < 0 || req.feeRateBps > 5000)) {
    throw new ValidationError(`Invalid feeRateBps: ${req.feeRateBps}`);
  }
}

