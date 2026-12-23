import { InsufficientFundsError } from '../errors/insufficient-funds.js';
import type { AccountStore } from '../stores/account-store.js';
import type { AuditStore } from '../stores/audit-store.js';
import type { HoldStore } from '../stores/hold-store.js';
import type { AuthorizationHold } from '../types/hold.js';
import type { LedgerClock } from '../utils/clock.js';
import type { IdGenerator } from '../utils/id.js';
import { assertAccountActive } from '../validators/account-validator.js';
import { assertPositiveIntegerCents } from '../validators/amount-validator.js';
import { assertHoldCapturable } from '../validators/hold-validator.js';
import type { BalanceService } from './balance-service.js';

export class HoldService {
  constructor(
    private readonly accounts: AccountStore,
    private readonly holds: HoldStore,
    private readonly balances: BalanceService,
    private readonly audit: AuditStore,
    private readonly ids: IdGenerator,
    private readonly clock: LedgerClock
  ) {}

  public placeHold(accountId: string, amountCents: number, ttlMs: number, nowMs = this.clock.now()): AuthorizationHold {
    const account = assertAccountActive(this.accounts.get(accountId), accountId);
    assertPositiveIntegerCents(amountCents, 'hold.amountCents');
    const available = this.balances.getAvailableBalanceCents(accountId, nowMs);
    if (!account.allowOverdraft && available < amountCents) {
      throw new InsufficientFundsError(accountId, amountCents, available);
    }

    const hold: AuthorizationHold = {
      id: this.ids.next('hold'),
      accountId,
      amountCents,
      currency: account.currency,
      status: 'active',
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    };
    this.holds.save(hold);
    this.audit.record({
      type: 'hold.placed',
      entityId: hold.id,
      timestampMs: nowMs,
      details: { accountId, amountCents, expiresAtMs: hold.expiresAtMs },
    });
    return hold;
  }

  public releaseHold(holdId: string, nowMs = this.clock.now()): AuthorizationHold {
    const hold = this.holds.get(holdId);
    if (!hold) throw new Error(`Hold not found: ${holdId}`);
    if (hold.status === 'active') {
      hold.status = 'released';
      this.holds.save(hold);
      this.audit.record({
        type: 'hold.released',
        entityId: hold.id,
        timestampMs: nowMs,
        details: { accountId: hold.accountId },
      });
    }
    return hold;
  }

  public markCaptured(holdId: string, transferId: string, nowMs = this.clock.now()): AuthorizationHold {
    const hold = assertHoldCapturable(this.holds.get(holdId), holdId, nowMs);
    hold.status = 'captured';
    hold.capturedTransferId = transferId;
    this.holds.save(hold);
    return hold;
  }
}

