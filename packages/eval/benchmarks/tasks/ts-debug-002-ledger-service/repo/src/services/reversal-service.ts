import { ValidationError } from '../errors/validation-error.js';
import type { AuditStore } from '../stores/audit-store.js';
import type { JournalStore } from '../stores/journal-store.js';
import type { JournalEntry, Posting } from '../types/journal.js';
import type { LedgerClock } from '../utils/clock.js';
import type { IdGenerator } from '../utils/id.js';
import type { TransferService } from './transfer-service.js';

export class ReversalService {
  constructor(
    private readonly transfers: TransferService,
    private readonly journals: JournalStore,
    private readonly audit: AuditStore,
    private readonly ids: IdGenerator,
    private readonly clock: LedgerClock
  ) {}

  public reverseTransfer(transferId: string, nowMs = this.clock.now()): JournalEntry {
    const original = this.transfers.getTransfer(transferId);
    if (!original) {
      throw new ValidationError(`Transfer not found: ${transferId}`);
    }

    const reversalId = this.ids.next('rev');
    const postings: Posting[] = [
      {
        accountId: original.toAccountId,
        direction: 'debit',
        amountCents: original.amountCents,
        currency: original.currency,
      },
      {
        accountId: original.fromAccountId,
        direction: 'credit',
        amountCents: original.amountCents,
        currency: original.currency,
      },
    ];

    const entry: JournalEntry = {
      id: this.ids.next('jrn'),
      referenceId: reversalId,
      kind: 'reversal',
      description: `Reversal of ${original.id}`,
      postings,
      createdAtMs: nowMs,
    };
    this.journals.append(entry);
    this.transfers.markReversed(original.id, reversalId);
    this.audit.record({
      type: 'transfer.reversed',
      entityId: original.id,
      timestampMs: nowMs,
      details: { reversalId },
    });
    return entry;
  }
}

