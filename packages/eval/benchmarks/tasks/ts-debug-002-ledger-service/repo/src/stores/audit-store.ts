export interface AuditEvent {
  type: string;
  entityId: string;
  timestampMs: number;
  details: Record<string, unknown>;
}

export class AuditStore {
  private readonly events: AuditEvent[] = [];

  public record(event: AuditEvent): void {
    this.events.push({ ...event, details: { ...event.details } });
  }

  public list(): AuditEvent[] {
    return this.events.map((e) => ({ ...e, details: { ...e.details } }));
  }
}

