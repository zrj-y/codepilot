import { describe, expect, it } from 'vitest';
import { IdempotencyConflictError, LedgerSystem, ValidationError } from '../src/index.js';

describe('LedgerSystem grading', () => {
  it('only counts non-expired active holds against available balance', () => {
    const ledger = new LedgerSystem(['USD']);
    const alice = ledger.accounts.createAccount({ ownerName: 'Alice', kind: 'customer', currency: 'USD' });
    const bob = ledger.accounts.createAccount({ ownerName: 'Bob', kind: 'merchant', currency: 'USD' });
    ledger.transfers.deposit(alice.id, 10_000);

    const h1 = ledger.holds.placeHold(alice.id, 4_000, 5_000); // expires at now + 5000
    const h2 = ledger.holds.placeHold(alice.id, 3_000, 60_000);
    expect(ledger.balances.getAvailableBalanceCents(alice.id)).toBe(3_000);

    // Releasing h2 immediately frees 3,000 cents
    ledger.holds.releaseHold(h2.id);
    expect(ledger.balances.getAvailableBalanceCents(alice.id)).toBe(6_000);

    // Advancing clock past h1 expiry frees the remaining 4,000 cents
    ledger.clock.advance(5_000);
    expect(ledger.balances.getAvailableBalanceCents(alice.id)).toBe(10_000);

    // Transfer for full 10,000 succeeds once holds are released/expired
    ledger.transfers.transfer({
      fromAccountId: alice.id,
      toAccountId: bob.id,
      amountCents: 10_000,
      currency: 'USD',
    });
    expect(ledger.balances.getPostedBalanceCents(alice.id)).toBe(0);
    expect(ledger.balances.getPostedBalanceCents(bob.id)).toBe(10_000);
    expect(h1.status).toBe('active');
  });

  it('replays identical idempotent transfers and throws IdempotencyConflictError on mismatched payload', () => {
    const ledger = new LedgerSystem(['USD']);
    const alice = ledger.accounts.createAccount({ ownerName: 'Alice', kind: 'customer', currency: 'USD' });
    const bob = ledger.accounts.createAccount({ ownerName: 'Bob', kind: 'merchant', currency: 'USD' });
    ledger.transfers.deposit(alice.id, 10_000);

    const first = ledger.transfers.transfer({
      idempotencyKey: 'pay-001',
      fromAccountId: alice.id,
      toAccountId: bob.id,
      amountCents: 1_500,
      currency: 'USD',
    });

    // Exact retry returns original transfer without charging twice
    const retry = ledger.transfers.transfer({
      idempotencyKey: 'pay-001',
      fromAccountId: alice.id,
      toAccountId: bob.id,
      amountCents: 1_500,
      currency: 'USD',
    });
    expect(retry.id).toBe(first.id);
    expect(ledger.balances.getPostedBalanceCents(alice.id)).toBe(8_500);

    // Same key with different amount must throw IdempotencyConflictError
    expect(() =>
      ledger.transfers.transfer({
        idempotencyKey: 'pay-001',
        fromAccountId: alice.id,
        toAccountId: bob.id,
        amountCents: 2_500,
        currency: 'USD',
      })
    ).toThrow(IdempotencyConflictError);
  });

  it('reverses both principal and platform fee legs and rejects double reversals', () => {
    const ledger = new LedgerSystem(['USD']);
    const alice = ledger.accounts.createAccount({ ownerName: 'Alice', kind: 'customer', currency: 'USD' });
    const bob = ledger.accounts.createAccount({ ownerName: 'Bob', kind: 'merchant', currency: 'USD' });
    ledger.transfers.deposit(alice.id, 10_000);

    const trf = ledger.transfers.transfer({
      fromAccountId: alice.id,
      toAccountId: bob.id,
      amountCents: 4_000,
      currency: 'USD',
      feeRateBps: 500, // 200 cents fee
    });
    expect(trf.feeCents).toBe(200);
    expect(ledger.balances.getPostedBalanceCents(alice.id)).toBe(5_800);

    ledger.reversals.reverseTransfer(trf.id);
    expect(ledger.balances.getPostedBalanceCents(alice.id)).toBe(10_000);
    expect(ledger.balances.getPostedBalanceCents(bob.id)).toBe(0);
    expect(ledger.balances.getPostedBalanceCents('fee_USD')).toBe(0);
    expect(ledger.trialBalance('USD').balanced).toBe(true);
    expect(ledger.reconcileFees('USD')).toBe(true);

    // Reversing the same transfer twice must throw ValidationError
    expect(() => ledger.reversals.reverseTransfer(trf.id)).toThrow(ValidationError);
  });
});

