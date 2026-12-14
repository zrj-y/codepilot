import { SessionStateError } from '../session-errors.js';
import type { SandboxRecord, SessionLockManager } from '../storage/index.js';
import {
  TaskStateTransitionError,
  type BeginReclaimIdleSandboxInput,
  type TaskCoordinator,
} from '../task-coordinator.js';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  HardenedDockerSandbox,
  extractWorkspaceFilesFromTar,
  type TerminalChunkEvent,
  type WorkspaceSnapshotFile,
} from './docker-sandbox.js';

export type SandboxFactory = (options: {
  sessionId: string;
  onTerminalChunk: (event: TerminalChunkEvent) => void;
}) => HardenedDockerSandbox;

export interface SandboxManagerOptions {
  taskCoordinator: TaskCoordinator;
  lockManager: SessionLockManager;
  sandboxFactory?: SandboxFactory;
  maxSnapshotBytes?: number;
  lockTtlMs?: number;
  onTerminalChunk: (sessionId: string, event: TerminalChunkEvent) => void;
}

export interface ReclaimIdleSandboxesOptions {
  idleTimeoutMs?: number;
  limit?: number;
  now?: number;
  signal?: AbortSignal;
}

export interface SweepReclaimingSandboxesOptions {
  limit?: number;
  now?: number;
  signal?: AbortSignal;
}

export interface ReclaimedSandboxRecord {
  sessionId: string;
  sandboxId: string;
}

/**
 * Stateless Docker sandbox lifecycle manager backed exclusively by `TaskCoordinator`:
 * - Holds NO in-memory container cache, NO per-process ownership table, and NO drifting delta gauges
 * - Never touches raw database repositories directly (all state checks/mutations flow through `TaskCoordinator`)
 * - Exhaustively distinguishes `'attached' | 'stopped' | 'not_found'` so stopped containers' filesystems
 *   are salvaged before replacement or two-phase `ACTIVE -> RECLAIMING -> DESTROYED` reclamation
 */
export class SandboxManager {
  private readonly taskCoordinator: TaskCoordinator;
  private readonly lockManager: SessionLockManager;
  private readonly sandboxFactory: SandboxFactory;
  private readonly maxSnapshotBytes: number;
  private readonly lockTtlMs?: number;
  private readonly onTerminalChunk: (sessionId: string, event: TerminalChunkEvent) => void;

  private readonly activeOperations = new Set<Promise<unknown>>();
  private shuttingDown = false;

  constructor(options: SandboxManagerOptions) {
    this.taskCoordinator = options.taskCoordinator;
    this.lockManager = options.lockManager;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    this.lockTtlMs = options.lockTtlMs;
    this.onTerminalChunk = options.onTerminalChunk;

    this.sandboxFactory =
      options.sandboxFactory ??
      ((sbOpts) =>
        new HardenedDockerSandbox({
          sessionId: sbOpts.sessionId,
          onTerminalChunk: sbOpts.onTerminalChunk,
        }));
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

  private async destroyUnusedCandidate(sandbox: HardenedDockerSandbox): Promise<void> {
    if (!sandbox.isDestroyed) {
      await sandbox.destroy().catch(() => {});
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
      let activatedCommitted = false;
      try {
        const sandboxId = await sandbox.start(initialFiles);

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

        activatedCommitted = true;
        return sandboxId;
      } catch (err) {
        if (!activatedCommitted) {
          await this.destroyUnusedCandidate(sandbox);
          await this.taskCoordinator
            .destroySession(sessionId, 'Session initialization failed')
            .catch(() => {});
        }
        if (err instanceof TaskStateTransitionError) {
          throw new SessionStateError(err.message);
        }
        throw err;
      }
    })();

    return this.trackOperation(op);
  }

  /**
   * Strictly read-only workspace file inspection (CQS): NEVER starts containers, NEVER activates
   * or replaces `sandboxes` rows, and NEVER mutates `sessions.updated_at`.
   * - If an `ACTIVE` container is running (`'attached'`), reads live files directly (while
   *   atomically advancing `sandboxes.last_active_at` under the `sessions` root row lock).
   * - If the `ACTIVE` container is `'stopped'`, reads directly from its overlay archive via
   *   `exportWorkspaceSnapshotById` (Fail-Closed on oversize or Docker daemon errors).
   * - If no `ACTIVE` container exists or Docker reports `'not_found'`, extracts files directly
   *   from the persisted PostgreSQL `workspace_snapshots` tar archive in memory.
   */
  public async readSessionFiles(sessionId: string): Promise<WorkspaceSnapshotFile[]> {
    if (this.shuttingDown) {
      throw new SessionStateError('SessionManager is shutting down.');
    }

    return this.trackOperation(
      (async () => {
        const readyState = await this.taskCoordinator.getReadySessionActiveSandbox(sessionId);
        if (readyState.status !== 'ready') {
          throw new SessionStateError(
            `Session ${sessionId} is not ready (status=${readyState.sessionStatus}).`
          );
        }

        let currentActive = readyState.activeSandbox;
        let containerConfirmedGone = currentActive === null;

        for (let attempt = 0; attempt < 2 && currentActive; attempt += 1) {
          const res = await this.attachAndVerifyActive(sessionId, currentActive.id);
          switch (res.status) {
            case 'attached': {
              const entries = await res.sandbox.listFiles();
              const files: WorkspaceSnapshotFile[] = [];
              for (const entry of entries) {
                const content = await res.sandbox.readFileOrNull(entry.path);
                if (content !== null) {
                  files.push({
                    path: entry.path,
                    size: Buffer.byteLength(content, 'utf8'),
                    content,
                  });
                }
              }
              return files.sort((a, b) => a.path.localeCompare(b.path));
            }
            case 'stopped': {
              const readHandle = this.createHandle(sessionId);
              const archive = await readHandle.exportWorkspaceSnapshotById(
                currentActive.id,
                this.maxSnapshotBytes
              );
              const postState = await this.taskCoordinator.getReadySessionActiveSandbox(sessionId);
              if (postState.status !== 'ready') {
                throw new SessionStateError(
                  `Session ${sessionId} is not ready (status=${postState.sessionStatus}).`
                );
              }
              if (postState.activeSandbox && postState.activeSandbox.id !== currentActive.id) {
                currentActive = postState.activeSandbox;
                continue;
              }
              if (archive && postState.activeSandbox?.id === currentActive.id) {
                return extractWorkspaceFilesFromTar(archive);
              }
              // Container either vanished (404) or was reclaimed into PG snapshot while reading
              containerConfirmedGone = true;
              break;
            }
            case 'not_found':
              containerConfirmedGone = true;
              break;
            case 'changed':
              currentActive = res.latestActive;
              if (currentActive === null) {
                containerConfirmedGone = true;
                break;
              }
              continue;
          }
          break;
        }

        if (!containerConfirmedGone) {
          throw new SessionStateError(
            `Sandbox for session ${sessionId} changed concurrently before files could be read.`
          );
        }

        const snapState = await this.taskCoordinator.readReadySessionSnapshot(sessionId);
        if (snapState.status !== 'ready') {
          throw new SessionStateError(
            `Session ${sessionId} is not ready (status=${snapState.sessionStatus}).`
          );
        }
        if (!snapState.snapshot) {
          return [];
        }
        return extractWorkspaceFilesFromTar(snapState.snapshot.archiveBytes);
      })()
    );
  }

  private async attachAndVerifyActive(
    sessionId: string,
    expectedSandboxId: string
  ): Promise<
    | { status: 'attached'; sandbox: HardenedDockerSandbox }
    | { status: 'not_found' }
    | { status: 'stopped'; sandboxId: string }
    | { status: 'changed'; latestActive: SandboxRecord | null }
  > {
    const sandbox = this.createHandle(sessionId);
    // Explicit states: `'attached' | 'not_found' | 'stopped'`; label mismatch & Docker errors throw.
    const attachResult = await sandbox.attach(expectedSandboxId);
    switch (attachResult) {
      case 'not_found':
        return { status: 'not_found' };
      case 'stopped':
        return { status: 'stopped', sandboxId: expectedSandboxId };
      case 'attached':
        break;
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
   * Returns a fresh ephemeral handle bound to the session's `ACTIVE` running container
   * (execution/write path called under the per-session Redis lock):
   * 1. Queries `TaskCoordinator` for the `ACTIVE` row, attaches to Docker, and atomically
   *    verifies + renews `last_active_at` under the `sessions` root row lock.
   * 2. When Docker confirms `'stopped'`, salvages `/workspace` directly from the exited
   *    container's filesystem before replacing it (Fail-Closed on any export failure including
   *    `SandboxSnapshotTooLargeError`, so unsaved files on disk are never silently deleted).
   * 3. When no `ACTIVE` container exists or Docker confirms `'not_found'` / `'stopped'`,
   *    starts a fresh container, restores the workspace snapshot, and atomically activates it
   *    via `TaskCoordinator.activateSandbox`.
   */
  public async ensureForSession(sessionId: string): Promise<HardenedDockerSandbox> {
    if (this.shuttingDown) {
      throw new SessionStateError('SessionManager is shutting down.');
    }

    return this.trackOperation(
      (async () => {
        const readyState = await this.taskCoordinator.getReadySessionActiveSandbox(sessionId);
        if (readyState.status !== 'ready') {
          throw new SessionStateError(
            `Session ${sessionId} is not ready (status=${readyState.sessionStatus}).`
          );
        }

        let currentActive = readyState.activeSandbox;
        let expectedActiveId: string | null = currentActive?.id ?? null;
        let deadState: 'not_found' | 'stopped' | null = null;

        // Try attaching to the ACTIVE sandbox (allowing one bounded retry if another replica
        // swapped the active container ID right while we were attaching).
        for (let attempt = 0; attempt < 2 && currentActive; attempt += 1) {
          const res = await this.attachAndVerifyActive(sessionId, currentActive.id);
          switch (res.status) {
            case 'attached':
              return res.sandbox;
            case 'not_found':
              expectedActiveId = currentActive.id;
              deadState = 'not_found';
              break;
            case 'stopped':
              expectedActiveId = currentActive.id;
              deadState = 'stopped';
              break;
            case 'changed':
              currentActive = res.latestActive;
              expectedActiveId = currentActive?.id ?? null;
              continue;
          }
          break;
        }

        // Never cold-start and replace an active container unless Docker confirmed it
        // `'not_found'` / `'stopped'` or PG confirmed no ACTIVE sandbox exists.
        if (currentActive !== null && deadState === null) {
          throw new SessionStateError(
            `Sandbox for session ${sessionId} changed concurrently before attach could complete.`
          );
        }

        // If the previous container is still on disk (`'stopped'`), salvage `/workspace` via
        // `getArchive` BEFORE replacing & removing it. Any export failure (including
        // `SandboxSnapshotTooLargeError`) fails closed so disk state is never silently deleted.
        let salvagedSnapshot: Buffer | null = null;
        if (deadState === 'stopped' && expectedActiveId) {
          const salvageHandle = this.createHandle(sessionId);
          salvagedSnapshot = await salvageHandle.exportWorkspaceSnapshotById(
            expectedActiveId,
            this.maxSnapshotBytes
          );
        }

        const candidate = this.createHandle(sessionId);
        let activatedCandidate = false;
        try {
          const newSandboxId = await candidate.start();

          if (this.shuttingDown) {
            throw new SessionStateError('SessionManager is shutting down.');
          }

          const restoreBytes =
            salvagedSnapshot ??
            (await this.taskCoordinator.findWorkspaceSnapshot(sessionId))?.archiveBytes ??
            null;
          if (restoreBytes) {
            await candidate.restoreWorkspaceSnapshot(restoreBytes);
          }

          let activation = await this.taskCoordinator.activateSandbox({
            sessionId,
            sandboxId: newSandboxId,
            expectedActiveSandboxId: expectedActiveId,
            initialSnapshot: salvagedSnapshot ?? undefined,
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
              initialSnapshot: salvagedSnapshot ?? undefined,
            });
          }

          if (activation.status === 'activated') {
            activatedCandidate = true;
            if (activation.replacedSandbox) {
              // Best-effort immediate removal of the replaced container's RECLAIMING row
              await this.teardownReclaimingSandbox(sessionId, activation.replacedSandbox.id);
            }
            return candidate;
          }

          // Another replica concurrently activated `activation.activeSandbox`: discard our candidate
          await this.destroyUnusedCandidate(candidate);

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
            await this.destroyUnusedCandidate(candidate);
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
   * Force-removes a `RECLAIMING` container on Docker (including already-exited containers)
   * and transitions its PG row `RECLAIMING -> DESTROYED`. On any Docker or PG error, logs
   * clearly and leaves the row in `RECLAIMING` so `sweepReclaimingSandboxes()` retries safely.
   */
  private async teardownReclaimingSandbox(
    sessionId: string,
    sandboxId: string,
    now?: number
  ): Promise<boolean> {
    const handle = this.createHandle(sessionId);
    try {
      await handle.removeById(sandboxId);
      const destroyed = await this.taskCoordinator.markSandboxDestroyed(sandboxId, now);
      return destroyed !== null;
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
   * 2. Exhaustively handles Docker container state (`'attached' | 'stopped' | 'not_found'`):
   *    - `'attached'`: exports fresh snapshot, transitions `ACTIVE -> RECLAIMING` (`mode: 'live'`), removes container.
   *    - `'stopped'`: salvages `/workspace` via `exportWorkspaceSnapshotById` BEFORE removal; on export failure,
   *      leaves container `ACTIVE` for retry rather than wiping unsaved disk state.
   *    - `'not_found'`: transitions `ACTIVE -> RECLAIMING` (`mode: 'dead'`, preserving snapshot) -> `DESTROYED`.
   * 3. If Docker removal fails after entering `RECLAIMING`, logs error, excludes from returned list,
   *    and leaves row `RECLAIMING` for `sweepReclaimingSandboxes()`.
   */
  public async reclaimIdleSandboxes(
    options: ReclaimIdleSandboxesOptions = {}
  ): Promise<ReclaimedSandboxRecord[]> {
    const signal = options.signal;
    if (this.shuttingDown || signal?.aborted) {
      return [];
    }

    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const now = options.now ?? Date.now();
    const limit = options.limit ?? 100;
    const cutoffMs = now - idleTimeoutMs;

    return this.trackOperation(
      (async () => {
        const candidates = await this.taskCoordinator.listIdleActiveSandboxes(cutoffMs, limit);
        const reclaimed: ReclaimedSandboxRecord[] = [];

        for (const candidate of candidates) {
          if (this.shuttingDown || signal?.aborted) {
            break;
          }

          try {
            const lockRes = await this.lockManager.withSessionLock(
              candidate.sessionId,
              async (lockSignal) => {
                const isCancelled = (): boolean =>
                  this.shuttingDown || lockSignal.aborted || Boolean(signal?.aborted);

                if (isCancelled()) {
                  return null;
                }

                const readyState = await this.taskCoordinator.getReadySessionActiveSandbox(
                  candidate.sessionId
                );
                if (
                  readyState.status !== 'ready' ||
                  readyState.activeSandbox?.id !== candidate.id ||
                  readyState.activeSandbox.lastActiveAt > cutoffMs
                ) {
                  return null;
                }

                const handle = this.createHandle(candidate.sessionId);
                const attachResult = await handle.attach(candidate.id);

                if (isCancelled()) {
                  handle.detach();
                  return null;
                }

                let reclaimInput: BeginReclaimIdleSandboxInput;
                let needsDockerRemove = true;

                switch (attachResult) {
                  case 'attached': {
                    const snapBytes = await this.exportBestEffortSnapshot(handle);
                    if (!snapBytes) {
                      console.warn(
                        `[SandboxManager] Skipping idle reclamation for session "${candidate.sessionId}": failed to export workspace snapshot from live container "${candidate.id}".`
                      );
                      handle.detach();
                      return null;
                    }
                    if (isCancelled()) {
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
                    break;
                  }
                  case 'stopped': {
                    // Container exited, but its rootfs overlay is still readable via `getArchive`.
                    // Salvage `/workspace` before removing; skip if export fails so disk edits are not lost.
                    let salvaged: Buffer | null;
                    try {
                      salvaged = await handle.exportWorkspaceSnapshotById(
                        candidate.id,
                        this.maxSnapshotBytes
                      );
                    } catch (exportErr) {
                      console.warn(
                        `[SandboxManager] Skipping idle reclamation for session "${candidate.sessionId}": failed to salvage snapshot from stopped container "${candidate.id}":`,
                        exportErr
                      );
                      handle.detach();
                      return null;
                    }
                    if (isCancelled()) {
                      handle.detach();
                      return null;
                    }
                    if (salvaged) {
                      reclaimInput = {
                        sessionId: candidate.sessionId,
                        sandboxId: candidate.id,
                        idleCutoffMs: cutoffMs,
                        mode: 'live',
                        workspaceSnapshot: salvaged,
                        now,
                      };
                    } else {
                      // Disappeared (404) concurrently between attach and getArchive
                      needsDockerRemove = false;
                      reclaimInput = {
                        sessionId: candidate.sessionId,
                        sandboxId: candidate.id,
                        idleCutoffMs: cutoffMs,
                        mode: 'dead',
                        now,
                      };
                    }
                    break;
                  }
                  case 'not_found': {
                    needsDockerRemove = false;
                    reclaimInput = {
                      sessionId: candidate.sessionId,
                      sandboxId: candidate.id,
                      idleCutoffMs: cutoffMs,
                      mode: 'dead',
                      now,
                    };
                    break;
                  }
                }

                const transition = await this.taskCoordinator.beginReclaimIdleSandbox(reclaimInput);
                if (transition.status !== 'reclaiming') {
                  handle.detach();
                  return null;
                }

                // Phase 2: container is fenced in RECLAIMING; force-remove unless confirmed 404.
                try {
                  if (needsDockerRemove) {
                    await handle.removeById(candidate.id);
                  }
                  const destroyed = await this.taskCoordinator.markSandboxDestroyed(
                    candidate.id,
                    now
                  );
                  return destroyed
                    ? { sessionId: candidate.sessionId, sandboxId: candidate.id }
                    : null;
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
   * `remove()` failures, container replacements, or crashed `destroySession()` calls.
   */
  public async sweepReclaimingSandboxes(
    options: SweepReclaimingSandboxesOptions = {}
  ): Promise<ReclaimedSandboxRecord[]> {
    const signal = options.signal;
    if (this.shuttingDown || signal?.aborted) {
      return [];
    }

    const limit = options.limit ?? 100;
    const now = options.now ?? Date.now();

    return this.trackOperation(
      (async () => {
        const pending = await this.taskCoordinator.listReclaimingSandboxes(limit);
        const cleaned: ReclaimedSandboxRecord[] = [];

        for (const sb of pending) {
          if (this.shuttingDown || signal?.aborted) {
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

  /**
   * Gracefully shuts down this stateless replica: rejects new operations and drains
   * all in-flight work without disrupting `ACTIVE` containers managed in PostgreSQL.
   */
  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    while (this.activeOperations.size > 0) {
      await Promise.allSettled([...this.activeOperations]);
    }
  }
}
