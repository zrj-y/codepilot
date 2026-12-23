import type { Account } from '../types/account.js';

export class AccountStore {
  private readonly accounts = new Map<string, Account>();

  public save(account: Account): void {
    this.accounts.set(account.id, { ...account });
  }

  public get(id: string): Account | undefined {
    const found = this.accounts.get(id);
    return found ? { ...found } : undefined;
  }

  public list(): Account[] {
    return Array.from(this.accounts.values(), (a) => ({ ...a }));
  }

  public findByKind(kind: Account['kind'], currency: Account['currency']): Account | undefined {
    for (const acc of this.accounts.values()) {
      if (acc.kind === kind && acc.currency === currency) {
        return { ...acc };
      }
    }
    return undefined;
  }
}

