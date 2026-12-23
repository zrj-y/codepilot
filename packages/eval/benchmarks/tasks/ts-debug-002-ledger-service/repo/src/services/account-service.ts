import type { AccountStore } from '../stores/account-store.js';
import type { AuditStore } from '../stores/audit-store.js';
import type { Account, AccountKind } from '../types/account.js';
import type { CurrencyCode } from '../types/money.js';
import type { LedgerClock } from '../utils/clock.js';
import type { IdGenerator } from '../utils/id.js';

export interface CreateAccountInput {
  id?: string;
  ownerName: string;
  kind: AccountKind;
  currency: CurrencyCode;
  allowOverdraft?: boolean;
}

export class AccountService {
  constructor(
    private readonly accounts: AccountStore,
    private readonly audit: AuditStore,
    private readonly ids: IdGenerator,
    private readonly clock: LedgerClock
  ) {}

  public createAccount(input: CreateAccountInput): Account {
    const account: Account = {
      id: input.id ?? this.ids.next('acc'),
      ownerName: input.ownerName,
      kind: input.kind,
      currency: input.currency,
      allowOverdraft: input.allowOverdraft ?? false,
      frozen: false,
      createdAtMs: this.clock.now(),
    };
    this.accounts.save(account);
    this.audit.record({
      type: 'account.created',
      entityId: account.id,
      timestampMs: account.createdAtMs,
      details: { kind: account.kind, currency: account.currency },
    });
    return account;
  }

  public setFrozen(accountId: string, frozen: boolean): void {
    const account = this.accounts.get(accountId);
    if (!account) throw new Error(`Account not found: ${accountId}`);
    account.frozen = frozen;
    this.accounts.save(account);
  }
}

