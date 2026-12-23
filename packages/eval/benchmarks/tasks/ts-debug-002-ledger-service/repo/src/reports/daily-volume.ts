import type { TransferService } from '../services/transfer-service.js';
import type { CurrencyCode } from '../types/money.js';

export function computeNetTransferVolumeCents(
  transfers: TransferService,
  currency: CurrencyCode
): number {
  let total = 0;
  for (const t of transfers.listTransfers()) {
    if (t.currency === currency && !t.reversed) {
      total += t.amountCents;
    }
  }
  return total;
}

