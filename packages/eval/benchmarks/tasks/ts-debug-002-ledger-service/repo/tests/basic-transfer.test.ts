import { describe, expect, it } from 'vitest';
import { LedgerSystem } from '../src/index.js';

describe('basic transfer', () => {
  it('transfers funds with platform fee', () => {
    const ledger = new LedgerSystem(['USD']);
    const alice = ledger.accounts.createAccount({ ownerName: 'Alice', kind: 'customer', currency: 'USD' });
    const bob = ledger.accounts.createAccount({ ownerName: 'Bob', kind: 'merchant', currency: 'USD' });
    ledger.transfers.deposit(alice.id, 10_000);

    const trf = ledger.transfers.transfer({
      fromAccountId: alice.id,
      toAccountId: bob.id,
      amountCents: 2_000,
      currency: 'USD',
      feeRateBps: 250,
    });

    expect(trf.feeCents).toBe(50);
    expect(ledger.balances.getPostedBalanceCents(alice.id)).toBe(7_950);
    expect(ledger.balances.getPostedBalanceCents(bob.id)).toBe(2_000);
    expect(ledger.reconcileFees('USD')).toBe(true);
  });
});

