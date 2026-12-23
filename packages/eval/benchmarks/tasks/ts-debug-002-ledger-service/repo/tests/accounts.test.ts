import { describe, expect, it } from 'vitest';
import { LedgerSystem } from '../src/index.js';

describe('accounts & deposits', () => {
  it('creates accounts and records deposits with balanced trial balance', () => {
    const ledger = new LedgerSystem(['USD']);
    const alice = ledger.accounts.createAccount({ ownerName: 'Alice', kind: 'customer', currency: 'USD' });
    ledger.transfers.deposit(alice.id, 10_000);
    expect(ledger.balances.getPostedBalanceCents(alice.id)).toBe(10_000);
    expect(ledger.trialBalance('USD').balanced).toBe(true);
  });
});

