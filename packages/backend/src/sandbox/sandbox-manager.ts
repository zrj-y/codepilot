import { SessionStateError } from '../session-errors.js';
import type {
  SandboxRecord,
  SandboxRepository,
  SessionLockManager,
  SessionRepository,
  SnapshotRepository,
} from '../storage/index.js';
import {
  TaskStateTransitionError,
  type BeginReclaimIdleSandboxInput,
  type TaskCoordinator,
} from '../task-coordinator.js';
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
  sandboxes: SandboxRepository;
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

export interface SweepReclaimingSandboxesOptions {
  limit?: number;
  now?: number;
}

export interface ReclaimedSandboxRecord {
  sessionId: string;
  sandboxId: string;
}

/**
 * Stateless Docker sandbox lifecycle manager backed by the PostgreSQL `sandboxes` table:
 * - Holds NO in-memory shared container handle cache (constructs lightweight ephemeral handles per call)
 * - Uses PG `sandboxes` (`ACTIVE -> RECLAIMING -> DESTROYED`) as the single source of truth
 * - Performs two-phase idle container reclamation & retryable `RECLAIMING` orphan teardown
 */
export class SandboxManager {
  private readonly sessions: SessionRepository;
  private readonly sandboxes: SandboxRepository;
  private readonly snapshots: SnapshotRepository;
  private readonly taskCoordinator: TaskCoordinator;
  private readonly lockManager: SessionLockManager;
  private readonly sandboxFactory: SandboxFactory;
  private readonly maxSnapshotBytes: number;
  private readonly lockTtlMs?: number;
  private readonly onTerminalChunk: (sessionId: string, event: TerminalChunkEvent) => void;
  private readonly onSandboxCountChange?: (delta: number) => void;

  private readonly activeOperations = new Set<Promise<unknown>>();
  /** Tracks only IDs (`sandboxId -> sessionId`) created by this process for metrics and local shutdown teardown. */
  private readonly locallyCreatedSandboxes = new Map<string, string>();
  private shuttingDown = false;

  constructor(options: SandboxManagerOptions) {
    this.sessions = options.sessions;
    this.sandboxes = options.sandboxes;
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

  private trackOperation<T>(promise: Promise<T>): Promise<T> {
    this.activeOperations.add(promise);
    const cleanup = () => {
      this.activeOperations.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  private createHandle(sessionId: string): HardenedDockerSandbox {
    return this.sandboxFactory({
      sessionId,
      onTerminalChunk: (chunk) => {
        this.onTerminalChunk(sessionId, chunk);
      },
    });
  }

  private recordLocalCreated(sandboxId: string, sessionId: string): void {
    if (!this.locallyCreatedSandboxes.has(sandboxId)) {
      this.locallyCreatedSandboxes.set(sandboxId, sessionId);
      this.safeCountDelta(1);
    }
  }

  private recordLocalDestroyed(sandboxId: string): void {
    if (this.locallyCreatedSandboxes.delete(sandboxId)) {
      this.safeCountDelta(-1);
    }
  }

  private async destroyUnusedCandidate(
    sandbox: HardenedDockerSandbox,
    sandboxId: string | null
  ): Promise<void> {
    if (!sandbox.isDestroyed) {
      await sandbox.destroy().catch(() => {});
    }
    if (sandboxId) {
      this.recordLocalDestroyed(sandboxId);
    }
  }

  /**
   * Starts a fresh sandbox for a `CREATING` session and atomically transitions the session
   * `CREATING -> READY` with an `ACTIVE` row in `sandboxes`.
   * Destroys the container and marks the session `DESTROYED` on any initialization failure.
   */
  public async provisionInitial(
    sessionId: string,
    initialFiles: Record<string, string>,
    options: { initialSnapshot?: Buffer } = {}
  ): Promise<string> {
    if (this.shuttingDown) {
      await this.taskCoordinator
        .destroySession(sessionId, 'SessionManager is shutting down.')
        .catch(() => {});
      throw new SessionStateError('SessionManager is shutting down.');
    }

    const op = (async () => {
      const sandbox = this.createHandle(sessionId);
      let sandboxId: string | null = null;
      try {
        sandboxId = await sandbox.start(initialFiles);
        this.recordLocalCreated(sandboxId, sessionId);

        if (this.shuttingDown) {
          throw new SessionStateError('SessionManager is shutting down.');
        }

        const activated = await this.taskCoordinator.activateSandbox({
          sessionId,
          sandboxId,
          initialSnapshot: options.initialSnapshot,
        });
        if (activated.status !== 'activated') {
          throw new SessionStateError(
            `Session ${sessionId} already has an active sandbox during initialization.`
          );
        }

        return sandboxId;
      } catch (err) {
        await this.destroyUnusedCandidate(sandbox, sandboxId);
        await this.taskCoordinator
          .destroySession(sessionId, 'Session initialization failed')
          .catch(() => {});
        if (err instanceof TaskStateTransitionError) {
          throw new SessionStateError(err.message);
        }
        throw err;
      }
    })();

    return this.trackOperation(op);
  }

  private async attachAndVerifyActive(
    sessionId: string,
    expectedSandboxId: string
  ): Promise<
    | { status: 'attached'; sandbox: HardenedDockerSandbox }
    | { status: 'dead' }
    | { status: 'changed'; latestActive: SandboxRecord | null }
  > {
    const sandbox = this.createHandle(sessionId);
    // Let transient Docker errors propagate instead of folding them into "dead".
    const attached = await sandbox.attach(expectedSandboxId);
    if (!attached) {
      this.recordLocalDestroyed(expectedSandboxId);
      return { status: 'dead' };
    }

    if (this.shuttingDown) {
      sandbox.detach();
      throw new SessionStateError('SessionManager is shutting down.');
    }

    // Atomically verify READY + ACTIVE sandbox ID and advance `last_active_at` under
    // the sessions root row lock so idle reclamation cannot race between check and touch.
    const verified = await this.taskCoordinator.verifyAndTouchActiveSandbox(
      sessionId,
      expectedSandboxId
    );
    if (verified.status === 'session_not_ready') {
      sandbox.detach();
      throw new SessionStateError(
        `Session ${sessionId} is not ready (status=${verified.sessionStatus}).`
      );
    }
    if (verified.status === 'changed') {
      sandbox.detach();
      return { status: 'changed', latestActive: verified.activeSandbox };
    }

    return { status: 'attached', sandbox };
  }

  /**
   * Returns a fresh ephemeral handle bound to the session's `ACTIVE` running container:
   * 1. Queries PG `sandboxes` for the `ACTIVE` row and attaches to Docker, verifying both
   *    `session.status === 'READY'` and `latestActive.id === expectedId` after attach.
   * 2. When no `ACTIVE` container exists (or Docker confirms it is missing/stopped) and
   *    `allowColdStart` is true, starts a fresh container, restores the PG `BYTEA` workspace
   *    snapshot, and atomically activates it via `TaskCoordinator.activateSandbox`.
   */
  public async ensureForSession(
    sessionId: string,
    options: { allowColdStart?: boolean } = {}
  ): Promise<HardenedDockerSandbox> {
    if (this.shuttingDown) {
      throw new SessionStateError('SessionManager is shutting down.');
    }

    const allowColdStart = options.allowColdStart ?? true;

    return this.trackOperation(
      (async () => {
        const session = await this.sessions.findById(sessionId);
        if (!session || session.status !== 'READY') {
          throw new SessionStateError(
            `Session ${sessionId} is not ready (status=${session?.status ?? 'missing'}).`
          );
        }

        let currentActive = await this.sandboxes.findActiveBySession(sessionId);
        let expectedActiveId: string | null = currentActive?.id ?? null;
        let confirmedDead = false;

        // Try attaching to the ACTIVE sandbox (allowing one bounded retry if another replica
        // swapped the active container ID right while we were attaching).
        for (let attempt = 0; attempt < 2 && currentActive; attempt += 1) {
          const res = await this.attachAndVerifyActive(sessionId, currentActive.id);
          if (res.status === 'attached') {
            return res.sandbox;
          }
          if (res.status === 'dead') {
            expectedActiveId = currentActive.id;
            confirmedDead = true;
            break;
          }
          currentActive = res.latestActive;
          expectedActiveId = currentActive?.id ?? null;
        }

        // Never cold-start and replace an active container unless Docker confirmed it dead
        // or PG confirmed no ACTIVE sandbox exists.
        if (currentActive !== null && !confirmedDead) {
          throw new SessionStateError(
            `Sandbox for session ${sessionId} changed concurrently before attach could complete.`
          );
        }

        if (!allowColdStart) {
          throw new SessionStateError(
            `Sandbox container for session ${sessionId} is unavailable while a task is actively running.`
          );
        }

        const candidate = this.createHandle(sessionId);
        let newSandboxId: string | null = null;
        let activatedCandidate = false;
        try {
          newSandboxId = await candidate.start();
          this.recordLocalCreated(newSandboxId, sessionId);

          if (this.shuttingDown) {
            throw new SessionStateError('SessionManager is shutting down.');
          }

          const snapshot = await this.snapshots.findBySessionId(sessionId);
          if (snapshot) {
            await candidate.restoreWorkspaceSnapshot(snapshot.archiveBytes);
          }

          let activation = await this.taskCoordinator.activateSandbox({
            sessionId,
            sandboxId: newSandboxId,
            expectedActiveSandboxId: expectedActiveId,
          });

          // If idle reclamation transitioned the dead `expectedActiveId -> RECLAIMING`
          // while we were cold-starting (leaving no ACTIVE sandbox), retry CAS against `null`.
          if (
            activation.status === 'conflict' &&
            expectedActiveId !== null &&
            activation.activeSandbox === null
          ) {
            activation = await this.taskCoordinator.activateSandbox({
              sessionId,
              sandboxId: newSandboxId,
              expectedActiveSandboxId: null,
            });
          }

          if (activation.status === 'activated') {
            activatedCandidate = true;
            if (activation.replacedSandbox) {
              // Best-effort immediate cleanup of the replaced dead container's RECLAIMING row
              await this.teardownReclaimingSandbox(sessionId, activation.replacedSandbox.id);
            }
            return candidate;
          }

          // Another replica concurrently activated `activation.activeSandbox`: discard our candidate
          await this.destroyUnusedCandidate(candidate, newSandboxId);
          newSandboxId = null;

          if (activation.activeSandbox) {
            const fallbackRes = await this.attachAndVerifyActive(
              sessionId,
              activation.activeSandbox.id
            );
            if (fallbackRes.status === 'attached') {
              return fallbackRes.sandbox;
            }
          }

          throw new SessionStateError(
            `Failed to activate sandbox for session ${sessionId} after concurrent update.`
          );
        } catch (err) {
          if (!activatedCandidate) {
            await this.destroyUnusedCandidate(candidate, newSandboxId);
          }
          if (err instanceof TaskStateTransitionError) {
            throw new SessionStateError(err.message);
          }
          throw err;
        }
      })()
    );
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
   * Attempts to remove a `RECLAIMING` container on Docker and transition its PG row
   * `RECLAIMING -> DESTROYED`. On any Docker or PG error, logs clearly and leaves the
   * row in `RECLAIMING` so `sweepReclaimingSandboxes()` retries it cleanly.
   */
  private async teardownReclaimingSandbox(
    sessionId: string,
    sandboxId: string,
    now?: number
  ): Promise<boolean> {
    const handle = this.createHandle(sessionId);
    try {
      await handle.removeById(sandboxId);
      this.recordLocalDestroyed(sandboxId);
      await this.taskCoordinator.markSandboxDestroyed(sandboxId, now);
      return true;
    } catch (err) {
      console.error(
        `[SandboxManager] Failed to tear down RECLAIMING sandbox "${sandboxId}" for session "${sessionId}"; left in RECLAIMING for retry:`,
        err
      );
      handle.detach();
      return false;
    }
  }

  /**
   * Tears down all `RECLAIMING` sandboxes handed off by `TaskCoordinator.destroySession()`.
   * Failures are isolated per sandbox and remain `RECLAIMING` for subsequent sweep retries.
   */
  public async teardownSandboxes(reclaimingSandboxes: readonly SandboxRecord[]): Promise<void> {
    if (reclaimingSandboxes.length === 0) {
      return;
    }
    await this.trackOperation(
      (async () => {
        for (const sb of reclaimingSandboxes) {
          await this.teardownReclaimingSandbox(sb.sessionId, sb.id);
        }
      })()
    );
  }

  /**
   * Reclaims idle `ACTIVE` containers across replicas using PostgreSQL `sandboxes` two-phase state:
   * 1. Acquires per-session Redis lock (fail-fast) and checks `lockSignal.aborted` across async steps.
   * 2. Attaches on Docker WITHOUT swallowing daemon errors (`throws` => skip & retry next sweep):
   *    - live container (`attach === true`): exports fresh snapshot, transitions `ACTIVE -> RECLAIMING`
   *      with `mode: 'live'` under PG `sessions FOR UPDATE` (verifying no `RUNNING` task and idle cutoff).
   *    - dead container (`attach === false`): transitions `ACTIVE -> RECLAIMING` with `mode: 'dead'`
   *      (preserving any existing snapshot).
   * 3. Destroys container on Docker and transitions `RECLAIMING -> DESTROYED`.
   *    If Docker `destroy()` fails, logs error, excludes from returned list, and leaves row `RECLAIMING`.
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
        const candidates = await this.sandboxes.listIdleActive(cutoffMs, limit);
        const reclaimed: ReclaimedSandboxRecord[] = [];

        for (const candidate of candidates) {
          if (this.shuttingDown) {
            break;
          }

          try {
            const lockRes = await this.lockManager.withSessionLock(
              candidate.sessionId,
              async (lockSignal) => {
                if (this.shuttingDown || lockSignal.aborted) {
                  return null;
                }

                const latestSession = await this.sessions.findById(candidate.sessionId);
                if (!latestSession || latestSession.status !== 'READY') {
                  return null;
                }

                const currentActive = await this.sandboxes.findActiveBySession(candidate.sessionId);
                if (
                  !currentActive ||
                  currentActive.id !== candidate.id ||
                  currentActive.lastActiveAt > cutoffMs
                ) {
                  return null;
                }

                const handle = this.createHandle(candidate.sessionId);
                // Do NOT swallow Docker errors: timeouts/daemon errors must skip this sweep.
                const attached = await handle.attach(candidate.id);

                if (this.shuttingDown || lockSignal.aborted) {
                  handle.detach();
                  return null;
                }

                let reclaimInput: BeginReclaimIdleSandboxInput;
                if (attached) {
                  const snapBytes = await this.exportBestEffortSnapshot(handle);
                  if (!snapBytes) {
                    console.warn(
                      `[SandboxManager] Skipping idle reclamation for session "${candidate.sessionId}": failed to export workspace snapshot from live container "${candidate.id}".`
                    );
                    handle.detach();
                    return null;
                  }
                  if (this.shuttingDown || lockSignal.aborted) {
                    handle.detach();
                    return null;
                  }
                  reclaimInput = {
                    sessionId: candidate.sessionId,
                    sandboxId: candidate.id,
                    idleCutoffMs: cutoffMs,
                    mode: 'live',
                    workspaceSnapshot: snapBytes,
                    now,
                  };
                } else {
                  reclaimInput = {
                    sessionId: candidate.sessionId,
                    sandboxId: candidate.id,
                    idleCutoffMs: cutoffMs,
                    mode: 'dead',
                    now,
                  };
                }

                const transition = await this.taskCoordinator.beginReclaimIdleSandbox(reclaimInput);
                if (transition.status !== 'reclaiming') {
                  handle.detach();
                  return null;
                }

                // Phase 2: container is now fenced in RECLAIMING; force-remove it on Docker
                // (including exited `mode: 'dead'` containers that were stopped but not removed).
                try {
                  await handle.removeById(candidate.id);
                  this.recordLocalDestroyed(candidate.id);
                  await this.taskCoordinator.markSandboxDestroyed(candidate.id, now);
                  return { sessionId: candidate.sessionId, sandboxId: candidate.id };
                } catch (destroyErr) {
                  console.error(
                    `[SandboxManager] Failed to remove reclaimed sandbox "${candidate.id}" for session "${candidate.sessionId}"; left in RECLAIMING for retry:`,
                    destroyErr
                  );
                  handle.detach();
                  return null;
                }
              },
              this.lockTtlMs !== undefined ? { ttlMs: this.lockTtlMs } : undefined
            );

            if (lockRes.acquired && lockRes.value) {
              reclaimed.push(lockRes.value);
            }
          } catch (err) {
            console.error(
              `[SandboxManager] Error reclaiming idle sandbox "${candidate.id}" for session "${candidate.sessionId}":`,
              err
            );
          }
        }

        return reclaimed;
      })()
    );
  }

  /**
   * Retries Docker teardown for any `RECLAIMING` sandboxes left behind by prior transient
   * `destroy()` failures, container replacements, or crashed `destroySession()` calls.
   */
  public async sweepReclaimingSandboxes(
    options: SweepReclaimingSandboxesOptions = {}
  ): Promise<ReclaimedSandboxRecord[]> {
    if (this.shuttingDown) {
      return [];
    }

    const limit = options.limit ?? 100;
    const now = options.now ?? Date.now();

    return this.trackOperation(
      (async () => {
        const pending = await this.sandboxes.listReclaiming(limit);
        const cleaned: ReclaimedSandboxRecord[] = [];

        for (const sb of pending) {
          if (this.shuttingDown) {
            break;
          }
          const ok = await this.teardownReclaimingSandbox(sb.sessionId, sb.id, now);
          if (ok) {
            cleaned.push({ sessionId: sb.sessionId, sandboxId: sb.id });
          }
        }

        return cleaned;
      })()
    );
  }

  public async shutdown(options: { destroySandboxes?: boolean } = {}): Promise<void> {
    this.shuttingDown = true;
    // Safe stateless multi-replica default: never tear down still-ACTIVE containers on replica shutdown.
    const destroySandboxes = options.destroySandboxes ?? false;

    while (this.activeOperations.size > 0) {
      await Promise.allSettled([...this.activeOperations]);
    }

    const entries = Array.from(this.locallyCreatedSandboxes.entries());
    this.locallyCreatedSandboxes.clear();

    await Promise.allSettled(
      entries.map(async ([sandboxId, sessionId]) => {
        this.safeCountDelta(-1);
        const row = await this.sandboxes.findById(sandboxId).catch(() => null);
        if (row?.status === 'RECLAIMING') {
          await this.teardownReclaimingSandbox(sessionId, sandboxId);
          return;
        }
        if (!destroySandboxes) {
          return;
        }
        const handle = this.createHandle(sessionId);
        try {
          await handle.removeById(sandboxId);
          await this.taskCoordinator.markSandboxDestroyed(sandboxId).catch(() => {});
        } catch {
          handle.detach();
        }
      })
    );
  }
}
