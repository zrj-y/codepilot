import type { AuthorizationHold } from '../types/hold.js';

export class HoldStore {
  private readonly holds = new Map<string, AuthorizationHold>();

  public save(hold: AuthorizationHold): void {
    this.holds.set(hold.id, { ...hold });
  }

  public get(id: string): AuthorizationHold | undefined {
    const found = this.holds.get(id);
    return found ? { ...found } : undefined;
  }

  public listByAccount(accountId: string): AuthorizationHold[] {
    const out: AuthorizationHold[] = [];
    for (const h of this.holds.values()) {
      if (h.accountId === accountId) {
        out.push({ ...h });
      }
    }
    return out;
  }
}

