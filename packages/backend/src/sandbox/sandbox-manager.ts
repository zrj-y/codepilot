import { SessionStateError } from '../session-errors.js';
import type {
  SessionLockManager,
  SessionRecord,
  SessionRepository,
  SnapshotRepository,
  TaskRepository,
} from '../storage/index.js';
import type { TaskCoordinator } from '../task-coordinator.js';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  HardenedDockerSandbox,
  type TerminalChunkEvent,
} from './docker-sandbox.js';

export type SandboxFactory = (options: {
  sessionId: string;
  onTerminalChunk: (event: TerminalChunkEvent) => void;
}) => HardenedDockerSandbox;

export interface SandboxManagerOptions {
  sessions: SessionRepository;
  tasks: TaskRepository;
  snapshots: SnapshotRepository;
  taskCoordinator: TaskCoordinator;
  lockManager: SessionLockManager;
  sandboxFactory?: SandboxFactory;
  maxSnapshotBytes?: number;
  lockTtlMs?: number;
  onTerminalChunk: (sessionId: string, event: TerminalChunkEvent) => void;
  onSandboxCountChange?: (delta: number) => void;
}

export interface ReclaimIdleSandboxesOptions {
  idleTimeoutMs?: number;
  limit?: number;
  now?: number;
}

export interface ReclaimedSandboxRecord {
  sessionId: string;
  sandboxId: string;
}

/**
 * Owns Docker sandbox container lifecycle across stateless replicas:
 * - Local handle tracking & in-flight cold-start deduplication
 * - Remote container attachment & PostgreSQL `BYTEA` workspace snapshot cold recovery
 * - Explicit PG-backed idle container reclamation (replacing per-container in-process timers)
 */
export class SandboxManager {
  private readonly sessions: SessionRepository;
  private readonly tasks: TaskRepository;
  private readonly snapshots: SnapshotRepository;
  private readonly taskCoordinator: TaskCoordinator;
  private readonly lockManager: SessionLockManager;
  private readonly sandboxFactory: SandboxFactory;
  private readonly maxSnapshotBytes: number;
  private readonly lockTtlMs?: number;
  private readonly onTerminalChunk: (sessionId: string, event: TerminalChunkEvent) => void;
  private readonly onSandboxCountChange?: (delta: number) => void;

  private readonly localSandboxes = new Map<string, HardenedDockerSandbox>();
  private readonly pendingProvisions = new Map<string, Promise<HardenedDockerSandbox>>();
  private readonly inFlightBySession = new Map<string, Set<Promise<unknown>>>();
  private readonly activeOperations = new Set<Promise<unknown>>();
  private shuttingDown = false;

  constructor(options: SandboxManagerOptions) {
    this.sessions = options.sessions;
    this.tasks = options.tasks;
    this.snapshots = options.snapshots;
    this.taskCoordinator = options.taskCoordinator;
    this.lockManager = options.lockManager;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    this.lockTtlMs = options.lockTtlMs;
    this.onTerminalChunk = options.onTerminalChunk;
    this.onSandboxCountChange = options.onSandboxCountChange;

    this.sandboxFactory =
      options.sandboxFactory ??
      ((sbOpts) =>
        new HardenedDockerSandbox({
          sessionId: sbOpts.sessionId,
          onTerminalChunk: sbOpts.onTerminalChunk,
        }));
  }

  private safeCountDelta(delta: number): void {
    try {
      this.onSandboxCountChange?.(delta);
    } catch {
      // Metrics callbacks must never break container lifecycle transitions.
    }
  }

  private createHandle(sessionId: string): HardenedDockerSandbox {
    return this.sandboxFactory({
      sessionId,
      onTerminalChunk: (chunk) => {
        this.onTerminalChunk(sessionId, chunk);
      },
    });
  }

  private trackOperation<T>(promise: Promise<T>): Promise<T> {
    this.activeOperations.add(promise);
    const cleanup = () => {
      this.activeOperations.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  private trackSessionOperation<T>(sessionId: string, promise: Promise<T>): Promise<T> {
    this.trackOperation(promise);
    let set = this.inFlightBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.inFlightBySession.set(sessionId, set);
    }
    set.add(promise);
    const cleanup = () => {
      const current = this.inFlightBySession.get(sessionId);
      if (current) {
        current.delete(promise);
        if (current.size === 0) {
          this.inFlightBySession.delete(sessionId);
        }
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  private trackLocal(sessionId: string, sandbox: HardenedDockerSandbox): void {
    const previous = this.localSandboxes.get(sessionId);
    if (previous === sandbox) {
      return;
    }
    if (previous) {
      // Do not call `previous.detach()` here: an in-flight caller may still hold a
      // reference to `previous` and mutating it in place would break active container calls.
      this.localSandboxes.delete(sessionId);
      this.safeCountDelta(-1);
    }
    this.localSandboxes.set(sessionId, sandbox);
    this.safeCountDelta(1);
  }

  private untrackLocal(sessionId: string, sandbox: HardenedDockerSandbox): boolean {
    if (this.localSandboxes.get(sessionId) !== sandbox) {
      return false;
    }
    this.localSandboxes.delete(sessionId);
    this.safeCountDelta(-1);
    return true;
  }

  /**
   * Starts a fresh sandbox for a `CREATING` session and transitions it to `READY`.
   * Destroys the container and marks the session `DESTROYED` on any initialization failure.
   */
  public async provisionInitial(
    sessionId: string,
    initialFiles: Record<string, string>
  ): Promise<string> {
    if (this.shuttingDown) {
      await this.taskCoordinator
        .destroySession(sessionId, 'SessionManager is shutting down.')
        .catch(() => {});
      throw new SessionStateError('SessionManager is shutting down.');
    }

    const op = (async () => {
      const sandbox = this.createHandle(sessionId);
      try {
        const sandboxId = await sandbox.start(initialFiles);
        if (this.shuttingDown) {
          throw new SessionStateError('SessionManager is shutting down.');
        }
        const ready = await this.taskCoordinator.markSessionReady(sessionId, sandboxId);
        if (!ready) {
          await sandbox.destroy().catch(() => {});
          throw new SessionStateError(`Session ${sessionId} was destroyed during initialization.`);
        }
        this.trackLocal(sessionId, sandbox);
        return sandboxId;
      } catch (err) {
        this.untrackLocal(sessionId, sandbox);
        await sandbox.destroy().catch(() => {});
        await this.taskCoordinator
          .destroySession(sessionId, 'Session initialization failed')
          .catch(() => {});
        throw err;
      }
    })();

    return this.trackSessionOperation(sessionId, op);
  }

  /**
   * Returns a running sandbox handle for a `READY` session:
   * 1. Reuses local handle if it matches `session.sandboxId` (re-verifying PG on mismatch so
   *    callers passing a stale SessionRecord never evict or sabotage a live rebound container).
   * 2. Attaches to `session.sandboxId` on Docker Engine if still running.
   * 3. When `allowColdStart` is true (default), starts a fresh container, restores the
   *    PostgreSQL `BYTEA` workspace snapshot, and rebinds `sessions.sandbox_id` via CAS.
   */
  public async ensureForSession(
    session: SessionRecord,
    options: { allowColdStart?: boolean } = {}
  ): Promise<HardenedDockerSandbox> {
    if (this.shuttingDown) {
      throw new SessionStateError('SessionManager is shutting down.');
    }

    const allowColdStart = options.allowColdStart ?? true;
    let effectiveSession = session;
    if (effectiveSession.status !== 'READY') {
      throw new SessionStateError(
        `Session ${effectiveSession.id} is not ready (status=${effectiveSession.status}).`
      );
    }

    const existing = this.localSandboxes.get(effectiveSession.id);
    if (existing) {
      if (existing.isDestroyed || !existing.id) {
        this.untrackLocal(effectiveSession.id, existing);
      } else if (effectiveSession.sandboxId && existing.id === effectiveSession.sandboxId) {
        return existing;
      } else {
        // Re-verify against latest PG state before evicting a locally tracked handle.
        const latest = await this.sessions.findById(effectiveSession.id);
        if (this.shuttingDown) {
          throw new SessionStateError('SessionManager is shutting down.');
        }
        if (!latest || latest.status !== 'READY') {
          this.untrackLocal(effectiveSession.id, existing);
          throw new SessionStateError(
            `Session ${effectiveSession.id} is not ready (status=${latest?.status ?? 'missing'}).`
          );
        }
        if (latest.sandboxId && existing.id === latest.sandboxId) {
          return existing;
        }
        // Only remove from the cache map; do NOT call `existing.detach()` in case an
        // in-flight caller still holds a reference to it.
        this.untrackLocal(effectiveSession.id, existing);
        effectiveSession = latest;
      }
    }

    const inFlight = this.pendingProvisions.get(effectiveSession.id);
    if (inFlight) {
      return inFlight;
    }

    if (!allowColdStart) {
      return this.trackSessionOperation(
        effectiveSession.id,
        this.attachOrRecover(effectiveSession, false)
      );
    }

    const promise = this.trackSessionOperation(
      effectiveSession.id,
      this.attachOrRecover(effectiveSession, true)
    );
    this.pendingProvisions.set(effectiveSession.id, promise);
    const clearPending = () => {
      if (this.pendingProvisions.get(effectiveSession.id) === promise) {
        this.pendingProvisions.delete(effectiveSession.id);
      }
    };
    promise.then(clearPending, clearPending);
    return promise;
  }

  private async attachOrRecover(
    session: SessionRecord,
    allowColdStart: boolean
  ): Promise<HardenedDockerSandbox> {
    const sandbox = this.createHandle(session.id);

    if (session.sandboxId) {
      const attached = await sandbox.attach(session.sandboxId);
      if (attached) {
        const latest = await this.sessions.findById(session.id);
        if (this.shuttingDown) {
          sandbox.detach();
          throw new SessionStateError('SessionManager is shutting down.');
        }
        if (!latest || latest.status !== 'READY') {
          sandbox.detach();
          throw new SessionStateError(`Session ${session.id} has been destroyed.`);
        }
        this.trackLocal(session.id, sandbox);
        return sandbox;
      }
    }

    if (!allowColdStart) {
      throw new SessionStateError(
        `Sandbox container for session ${session.id} is unavailable while a task is actively running.`
      );
    }

    const newSandboxId = await sandbox.start();
    try {
      if (this.shuttingDown) {
        throw new SessionStateError('SessionManager is shutting down.');
      }
      const snapshot = await this.snapshots.findBySessionId(session.id);
      if (snapshot) {
        await sandbox.restoreWorkspaceSnapshot(snapshot.archiveBytes);
      }

      let rebound = await this.taskCoordinator.rebindSandbox(
        session.id,
        newSandboxId,
        session.sandboxId
      );
      if (!rebound) {
        const latest = await this.sessions.findById(session.id);
        if (!latest || latest.status !== 'READY') {
          await sandbox.destroy().catch(() => {});
          throw new SessionStateError(
            `Session ${session.id} is not ready (status=${latest?.status ?? 'missing'}).`
          );
        }

        // If idle reclamation detached the dead container (`sandbox_id` -> null) while
        // cold-starting, retry CAS against `null` before discarding this container.
        if (latest.sandboxId === null && session.sandboxId !== null) {
          rebound = await this.taskCoordinator.rebindSandbox(session.id, newSandboxId, null);
        }

        if (!rebound) {
          await sandbox.destroy().catch(() => {});
          const afterRetry = await this.sessions.findById(session.id);
          if (!afterRetry || afterRetry.status !== 'READY') {
            throw new SessionStateError(
              `Session ${session.id} is not ready (status=${afterRetry?.status ?? 'missing'}).`
            );
          }
          if (afterRetry.sandboxId) {
            const fallback = this.createHandle(session.id);
            const attached = await fallback.attach(afterRetry.sandboxId);
            if (attached) {
              const postAttach = await this.sessions.findById(session.id);
              if (!postAttach || postAttach.status !== 'READY') {
                fallback.detach();
                throw new SessionStateError(`Session ${session.id} has been destroyed.`);
              }
              this.trackLocal(session.id, fallback);
              return fallback;
            }
          }
          throw new SessionStateError(
            `Failed to rebind sandbox for session ${session.id} after concurrent update.`
          );
        }
      }

      this.trackLocal(session.id, sandbox);
      return sandbox;
    } catch (err) {
      if (!sandbox.isDestroyed) {
        await sandbox.destroy().catch(() => {});
      }
      throw err;
    }
  }

  public async exportRequiredSnapshot(sandbox: HardenedDockerSandbox): Promise<Buffer> {
    return sandbox.exportWorkspaceSnapshot(this.maxSnapshotBytes);
  }

  public async exportBestEffortSnapshot(
    sandbox: HardenedDockerSandbox
  ): Promise<Buffer | undefined> {
    try {
      return await sandbox.exportWorkspaceSnapshot(this.maxSnapshotBytes);
    } catch {
      return undefined;
    }
  }

  /**
   * Waits for any in-flight local provision/attach on `sessionId`, then tears down either the
   * locally tracked container or a remote container identified by `previousSandboxId`.
   */
  public async teardownForSession(
    sessionId: string,
    previousSandboxId: string | null
  ): Promise<void> {
    while (true) {
      const inFlight = this.inFlightBySession.get(sessionId);
      if (!inFlight || inFlight.size === 0) {
        break;
      }
      await Promise.allSettled([...inFlight]);
    }

    const localSandbox = this.localSandboxes.get(sessionId);
    if (localSandbox) {
      this.untrackLocal(sessionId, localSandbox);
      await localSandbox.destroy().catch(() => {});
      return;
    }

    if (previousSandboxId) {
      const remoteSandbox = this.createHandle(sessionId);
      try {
        const attached = await remoteSandbox.attach(previousSandboxId);
        if (attached) {
          await remoteSandbox.destroy();
        }
      } catch {
        // Best-effort remote container teardown
      }
    }
  }

  /**
   * Reclaims idle Docker containers across replicas using PostgreSQL as the single source of truth.
   *
   * For each candidate `READY` session whose `updated_at <= now - idleTimeoutMs` and has no
   * `RUNNING` task:
   * 1. Acquires the per-session Redis lock (fail-fast) so active turns/resumes are never disrupted.
   * 2. Re-verifies in PG that the session is still idle/WAITING on the same `sandboxId`.
   * 3. Always exports and persists a fresh workspace snapshot from a live container before teardown
   *    (skipping reclamation if backup fails so workspace state is never silently lost).
   * 4. Detaches `sandbox_id` in PG via CAS without bumping `sessions.updated_at` and destroys the container.
   */
  public async reclaimIdleSandboxes(
    options: ReclaimIdleSandboxesOptions = {}
  ): Promise<ReclaimedSandboxRecord[]> {
    if (this.shuttingDown) {
      return [];
    }

    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const now = options.now ?? Date.now();
    const limit = options.limit ?? 100;
    const cutoffMs = now - idleTimeoutMs;

    return this.trackOperation(
      (async () => {
        const candidates = await this.sessions.listIdleWithSandbox(cutoffMs, limit);
        const reclaimed: ReclaimedSandboxRecord[] = [];

        for (const candidate of candidates) {
          if (this.shuttingDown) {
            break;
          }
          if (!candidate.sandboxId) {
            continue;
          }

          try {
            const lockRes = await this.lockManager.withSessionLock(
              candidate.id,
              async () => {
                if (this.shuttingDown) {
                  return null;
                }

                const latest = await this.sessions.findById(candidate.id);
                if (
                  !latest ||
                  latest.status !== 'READY' ||
                  !latest.sandboxId ||
                  latest.sandboxId !== candidate.sandboxId ||
                  latest.updatedAt > cutoffMs
                ) {
                  return null;
                }

                if (latest.activeTaskId) {
                  const activeTask = await this.tasks.findById(latest.activeTaskId);
                  if (activeTask?.status === 'RUNNING') {
                    return null;
                  }
                }

                const targetSandboxId = latest.sandboxId;
                const local = this.localSandboxes.get(latest.id);
                let handle: HardenedDockerSandbox | null = null;
                let isLocal = false;

                if (local && !local.isDestroyed && local.id === targetSandboxId) {
                  handle = local;
                  isLocal = true;
                } else {
                  const remote = this.createHandle(latest.id);
                  const attached = await remote.attach(targetSandboxId).catch(() => false);
                  if (attached) {
                    handle = remote;
                  }
                }

                // Always persist a fresh workspace snapshot before tearing down a live container.
                // If export or save fails, skip reclaiming this session rather than wiping unsaved files.
                if (handle) {
                  const snapBytes = await this.exportBestEffortSnapshot(handle);
                  if (!snapBytes) {
                    console.warn(
                      `[SandboxManager] Skipping idle reclamation for session "${latest.id}": failed to export workspace snapshot from live container "${targetSandboxId}".`
                    );
                    if (!isLocal) {
                      handle.detach();
                    }
                    return null;
                  }
                  try {
                    await this.taskCoordinator.saveWorkspaceSnapshot(latest.id, snapBytes, {
                      now,
                      touchSession: false,
                    });
                  } catch (err) {
                    console.warn(
                      `[SandboxManager] Skipping idle reclamation for session "${latest.id}": failed to save workspace snapshot before teardown:`,
                      err
                    );
                    if (!isLocal) {
                      handle.detach();
                    }
                    return null;
                  }
                }

                const detached = await this.taskCoordinator.detachSandbox(
                  latest.id,
                  targetSandboxId,
                  null
                );
                if (!detached) {
                  if (handle && !isLocal) {
                    handle.detach();
                  }
                  return null;
                }

                if (local && (local.id === targetSandboxId || local.isDestroyed)) {
                  this.untrackLocal(latest.id, local);
                }
                if (handle) {
                  await handle.destroy().catch(() => {});
                }

                return { sessionId: latest.id, sandboxId: targetSandboxId };
              },
              this.lockTtlMs !== undefined ? { ttlMs: this.lockTtlMs } : undefined
            );

            if (lockRes.acquired && lockRes.value) {
              reclaimed.push(lockRes.value);
            }
          } catch (err) {
            console.error(
              `[SandboxManager] Error reclaiming idle sandbox for session "${candidate.id}":`,
              err
            );
          }
        }

        return reclaimed;
      })()
    );
  }

  public async shutdown(options: { destroySandboxes?: boolean } = {}): Promise<void> {
    this.shuttingDown = true;
    const destroySandboxes = options.destroySandboxes ?? true;

    while (this.activeOperations.size > 0) {
      await Promise.allSettled([...this.activeOperations]);
    }

    const entries = Array.from(this.localSandboxes.entries());
    this.localSandboxes.clear();

    await Promise.allSettled(
      entries.map(async ([, sb]) => {
        this.safeCountDelta(-1);
        if (destroySandboxes) {
          if (!sb.isDestroyed) {
            await sb.destroy();
          }
        } else {
          sb.detach();
        }
      })
    );
  }
}
