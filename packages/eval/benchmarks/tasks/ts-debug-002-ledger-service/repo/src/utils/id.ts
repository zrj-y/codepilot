export class IdGenerator {
  private seq = 0;

  public next(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(6, '0')}`;
  }
}

