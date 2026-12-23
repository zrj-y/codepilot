import type { TransferRecord, TransferRequest } from '../types/transfer.js';
import type { LedgerSystem } from './ledger-facade.js';

export interface BatchTransferResult {
  succeeded: TransferRecord[];
  failed: Array<{ index: number; error: string }>;
}

export function processTransferBatch(
  ledger: LedgerSystem,
  requests: TransferRequest[]
): BatchTransferResult {
  const succeeded: TransferRecord[] = [];
  const failed: Array<{ index: number; error: string }> = [];

  for (let i = 0; i < requests.length; i += 1) {
    try {
      succeeded.push(ledger.transfers.transfer(requests[i]));
    } catch (err) {
      failed.push({ index: i, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { succeeded, failed };
}

