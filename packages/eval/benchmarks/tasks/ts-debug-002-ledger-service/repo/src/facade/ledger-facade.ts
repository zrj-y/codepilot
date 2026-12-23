import { computeTrialBalance } from '../reports/trial-balance.js';
import { verifyFeeAccountMatchesEarnedFees } from '../reports/reconciliation.js';
import { AccountService } from '../services/account-service.js';
import { BalanceService } from '../services/balance-service.js';
import { FeeService } from '../services/fee-service.js';
import { FxService } from '../services/fx-service.js';
import { HoldService } from '../services/hold-service.js';
import { ReversalService } from '../services/reversal-service.js';
import { StatementService } from '../services/statement-service.js';
import { TransferService } from '../services/transfer-service.js';
import { AccountStore } from '../stores/account-store.js';
import { AuditStore } from '../stores/audit-store.js';
import { FxStore } from '../stores/fx-store.js';
import { HoldStore } from '../stores/hold-store.js';
import { IdempotencyStore } from '../stores/idempotency-store.js';
import { JournalStore } from '../stores/journal-store.js';
import type { CurrencyCode } from '../types/money.js';
import type { TransferRecord } from '../types/transfer.js';
import { LedgerClock } from '../utils/clock.js';
import { IdGenerator } from '../utils/id.js';

export class LedgerSystem {
  public readonly clock = new LedgerClock();
  public readonly ids = new IdGenerator();
  public readonly accountStore = new AccountStore();
  public readonly journalStore = new JournalStore();
  public readonly holdStore = new HoldStore();
  public readonly idempotencyStore = new IdempotencyStore<TransferRecord>();
  public readonly auditStore = new AuditStore();
  public readonly fxStore = new FxStore();

  public readonly accounts: AccountService;
  public readonly balances: BalanceService;
  public readonly fees: FeeService;
  public readonly fx: FxService;
  public readonly holds: HoldService;
  public readonly transfers: TransferService;
  public readonly reversals: ReversalService;
  public readonly statements: StatementService;

  constructor(currencies: CurrencyCode[] = ['USD', 'EUR', 'GBP']) {
    this.accounts = new AccountService(this.accountStore, this.auditStore, this.ids, this.clock);
    this.balances = new BalanceService(
      this.accountStore,
      this.journalStore,
      this.holdStore,
      this.clock
    );
    this.fees = new FeeService(this.accountStore);
    this.fx = new FxService(this.fxStore);
    this.holds = new HoldService(
      this.accountStore,
      this.holdStore,
      this.balances,
      this.auditStore,
      this.ids,
      this.clock
    );
    this.transfers = new TransferService(
      this.accountStore,
      this.journalStore,
      this.balances,
      this.fees,
      this.idempotencyStore,
      this.auditStore,
      this.ids,
      this.clock
    );
    this.reversals = new ReversalService(
      this.transfers,
      this.journalStore,
      this.auditStore,
      this.ids,
      this.clock
    );
    this.statements = new StatementService(this.journalStore);

    for (const currency of currencies) {
      this.accounts.createAccount({
        id: `settlement_${currency}`,
        ownerName: `Settlement (${currency})`,
        kind: 'settlement',
        currency,
        allowOverdraft: true,
      });
      this.accounts.createAccount({
        id: `fee_${currency}`,
        ownerName: `Platform Fees (${currency})`,
        kind: 'fee',
        currency,
        allowOverdraft: true,
      });
    }
  }

  public trialBalance(currency: CurrencyCode) {
    return computeTrialBalance(this.journalStore, currency);
  }

  public reconcileFees(currency: CurrencyCode): boolean {
    return verifyFeeAccountMatchesEarnedFees(
      this.accountStore,
      this.balances,
      this.transfers,
      currency
    );
  }
}

