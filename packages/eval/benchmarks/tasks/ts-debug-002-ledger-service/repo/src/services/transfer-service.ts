import { InsufficientFundsError } from '../errors/insufficient-funds.js';
import type { AccountStore } from '../stores/account-store.js';
import type { AuditStore } from '../stores/audit-store.js';
import type { IdempotencyStore } from '../stores/idempotency-store.js';
import type { JournalStore } from '../stores/journal-store.js';
import type { JournalEntry, Posting } from '../types/journal.js';
import type { TransferRecord, TransferRequest } from '../types/transfer.js';
import type { LedgerClock } from '../utils/clock.js';
import { fingerprintPayload } from '../utils/hash.js';
import type { IdGenerator } from '../utils/id.js';
import { assertAccountActive } from '../validators/account-validator.js';
import { assertMatchingCurrency } from '../validators/currency-validator.js';
import { validateTransferRequest } from '../validators/transfer-validator.js';
import type { BalanceService } from './balance-service.js';
import type { FeeService } from './fee-service.js';

export class TransferService {
  private readonly transfers = new Map<string, TransferRecord>();

  constructor(
    private readonly accounts: AccountStore,
    private readonly journals: JournalStore,
    private readonly balances: BalanceService,
    private readonly fees: FeeService,
    private readonly idempotency: IdempotencyStore<TransferRecord>,
    private readonly audit: AuditStore,
    private readonly ids: IdGenerator,
    private readonly clock: LedgerClock
  ) {}

  public deposit(accountId: string, amountCents: number, nowMs = this.clock.now()): JournalEntry {
    const account = assertAccountActive(this.accounts.get(accountId), accountId);
    const settlement = this.accounts.findByKind('settlement', account.currency);
    if (!settlement) {
      throw new Error(`No settlement account for currency ${account.currency}`);
    }
    const entry: JournalEntry = {
      id: this.ids.next('jrn'),
      referenceId: this.ids.next('dep'),
      kind: 'deposit',
      description: `Deposit to ${accountId}`,
      postings: [
        { accountId: settlement.id, direction: 'debit', amountCents, currency: account.currency },
        { accountId: account.id, direction: 'credit', amountCents, currency: account.currency },
      ],
      createdAtMs: nowMs,
    };
    this.journals.append(entry);
    return entry;
  }

  public transfer(req: TransferRequest): TransferRecord {
    validateTransferRequest(req);
    const nowMs = req.nowMs ?? this.clock.now();
    const fingerprint = fingerprintPayload({
      fromAccountId: req.fromAccountId,
      toAccountId: req.toAccountId,
      amountCents: req.amountCents,
      currency: req.currency,
      feeRateBps: req.feeRateBps ?? 0,
    });

    if (req.idempotencyKey) {
      const existing = this.idempotency.get(req.idempotencyKey);
      if (existing) {
        return { ...existing.response };
      }
    }

    const from = assertAccountActive(this.accounts.get(req.fromAccountId), req.fromAccountId);
    const to = assertAccountActive(this.accounts.get(req.toAccountId), req.toAccountId);
    assertMatchingCurrency(req.currency, from.currency, 'fromAccount');
    assertMatchingCurrency(req.currency, to.currency, 'toAccount');

    const feeCents = this.fees.calculateFeeCents(req.amountCents, req.feeRateBps ?? 0);
    const feeAccountId = feeCents > 0 ? this.fees.resolveFeeAccountId(req.currency) : undefined;
    const totalDebit = req.amountCents + (feeAccountId ? feeCents : 0);

    const available = this.balances.getAvailableBalanceCents(from.id, nowMs);
    if (!from.allowOverdraft && available < totalDebit) {
      throw new InsufficientFundsError(from.id, totalDebit, available);
    }

    const transferId = this.ids.next('trf');
    const postings: Posting[] = [
      { accountId: from.id, direction: 'debit', amountCents: totalDebit, currency: req.currency },
      { accountId: to.id, direction: 'credit', amountCents: req.amountCents, currency: req.currency },
    ];
    if (feeAccountId && feeCents > 0) {
      postings.push({
        accountId: feeAccountId,
        direction: 'credit',
        amountCents: feeCents,
        currency: req.currency,
      });
    }

    const journalEntry: JournalEntry = {
      id: this.ids.next('jrn'),
      referenceId: transferId,
      kind: 'transfer',
      description: req.description ?? `Transfer ${from.id} -> ${to.id}`,
      postings,
      createdAtMs: nowMs,
    };
    this.journals.append(journalEntry);

    const record: TransferRecord = {
      id: transferId,
      journalEntryId: journalEntry.id,
      fromAccountId: from.id,
      toAccountId: to.id,
      ...(feeAccountId && feeCents > 0 ? { feeAccountId } : {}),
      amountCents: req.amountCents,
      feeCents: feeAccountId ? feeCents : 0,
      currency: req.currency,
      reversed: false,
      createdAtMs: nowMs,
    };
    this.transfers.set(record.id, record);

    if (req.idempotencyKey) {
      this.idempotency.set({
        key: req.idempotencyKey,
        fingerprint,
        response: { ...record },
        createdAtMs: nowMs,
      });
    }

    this.audit.record({
      type: 'transfer.posted',
      entityId: record.id,
      timestampMs: nowMs,
      details: { amountCents: record.amountCents, feeCents: record.feeCents },
    });
    return { ...record };
  }

  public getTransfer(id: string): TransferRecord | undefined {
    const found = this.transfers.get(id);
    return found ? { ...found } : undefined;
  }

  public markReversed(transferId: string, reversalId: string): void {
    const found = this.transfers.get(transferId);
    if (found) {
      found.reversed = true;
      found.reversalId = reversalId;
    }
  }

  public listTransfers(): TransferRecord[] {
    return Array.from(this.transfers.values(), (t) => ({ ...t }));
  }
}

