import { createHash } from 'node:crypto';

export function fingerprintPayload(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload).sort();
  const normalized: Record<string, unknown> = {};
  for (const key of keys) {
    if (payload[key] !== undefined) {
      normalized[key] = payload[key];
    }
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

