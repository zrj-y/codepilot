import type { TransferService } from '../services/transfer-service.js';
import type { CurrencyCode } from '../types/money.js';

export function computeEarnedFeesCents(
  transfers: TransferService,
  currency: CurrencyCode
): number {
  let fees = 0;
  for (const t of transfers.listTransfers()) {
    if (t.currency === currency && !t.reversed) {
      fees += t.feeCents;
    }
  }
  return fees;
}

