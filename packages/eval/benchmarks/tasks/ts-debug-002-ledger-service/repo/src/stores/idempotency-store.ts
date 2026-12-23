export interface IdempotencyRecord<T> {
  key: string;
  fingerprint: string;
  response: T;
  createdAtMs: number;
}

export class IdempotencyStore<T> {
  private readonly records = new Map<string, IdempotencyRecord<T>>();

  public get(key: string): IdempotencyRecord<T> | undefined {
    return this.records.get(key);
  }

  public set(record: IdempotencyRecord<T>): void {
    this.records.set(record.key, record);
  }
}

