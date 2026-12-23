import { ValidationError } from '../errors/validation-error.js';
import type { AuthorizationHold } from '../types/hold.js';

export function assertHoldCapturable(hold: AuthorizationHold | undefined, holdId: string, nowMs: number): AuthorizationHold {
  if (!hold) {
    throw new ValidationError(`Hold not found: ${holdId}`);
  }
  if (hold.status !== 'active') {
    throw new ValidationError(`Hold ${holdId} is not active (status=${hold.status})`);
  }
  if (hold.expiresAtMs <= nowMs) {
    throw new ValidationError(`Hold ${holdId} has expired`);
  }
  return hold;
}

