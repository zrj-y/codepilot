import { SessionStateError } from '../session-errors.js';
import { DEFAULT_IDLE_TIMEOUT_MS } from './docker-sandbox.js';
import type {
  ReclaimIdleSandboxesOptions,
  ReclaimedSandboxRecord,
  SweepReclaimingSandboxesOptions,
} from './sandbox-manager.js';

export const DEFAULT_REAPER_INTERVAL_MS = 60_000;
export const DEFAULT_REAPER_LIMIT = 100;

export type SandboxReaperState = 'STOPPED' | 'RUNNING' | 'STOPPING';
export type SandboxReaperPhase = 'sweep_reclaiming' | 'reclaim_idle';

export interface IdleReaperCycleSummary {
  sweptReclaiming: ReclaimedSandboxRecord[];
  reclaimedIdle: ReclaimedSandboxRecord[];
  durationMs: number;
}

export interface IdleReaperOptions {
  /** Cooldown delay between completed maintenance cycles in milliseconds (default: 60_000). */
  intervalMs?: number;
  /** Optional random jitter `[0, jitterMs]` added to each delay to spread multi-replica sweeps (default: 0). */
  jitterMs?: number;
  /** Idle inactivity threshold passed to `reclaimIdleSandboxes` (default: 15 minutes). */
  idleTimeoutMs?: number;
  /** Maximum candidates processed per phase per cycle (default: 100). */
  limit?: number;
  /** Launch the first maintenance cycle immediately on `start()` instead of waiting `intervalMs` (default: false). */
  runImmediately?: boolean;
  /** Optional callback invoked after each completed (non-aborted) cycle. */
  onCycleComplete?: (summary: IdleReaperCycleSummary) => void;
  /** Optional error callback for cycle phase failures (defaults to `console.error`). */
  onError?: (phase: SandboxReaperPhase, error: unknown) => void;
}

export interface SandboxReaperDeps {
  reclaimIdleSandboxes: (
    options?: ReclaimIdleSandboxesOptions
  ) => Promise<ReclaimedSandboxRecord[]>;
  sweepReclaimingSandboxes: (
    options?: SweepReclaimingSandboxesOptions
  ) => Promise<ReclaimedSandboxRecord[]>;
  random?: () => number;
}

interface NormalizedReaperOptions {
  intervalMs: number;
  jitterMs: number;
  idleTimeoutMs: number;
  limit: number;
  runImmediately: boolean;
  onCycleComplete?: (summary: IdleReaperCycleSummary) => void;
  onError?: (phase: SandboxReaperPhase, error: unknown) => void;
}

function normalizeReaperOptions(options: IdleReaperOptions): NormalizedReaperOptions {
  const intervalMs = options.intervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
  const jitterMs = options.jitterMs ?? 0;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const limit = options.limit ?? DEFAULT_REAPER_LIMIT;

  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`Idle reaper intervalMs must be a positive finite number, got ${intervalMs}`);
  }
  if (!Number.isFinite(jitterMs) || jitterMs < 0) {
    throw new RangeError(`Idle reaper jitterMs must be a non-negative finite number, got ${jitterMs}`);
  }
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    throw new RangeError(
      `Idle reaper idleTimeoutMs must be a positive finite number, got ${idleTimeoutMs}`
    );
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(`Idle reaper limit must be a positive integer, got ${limit}`);
  }

  return {
    intervalMs,
    jitterMs,
    idleTimeoutMs,
    limit,
    runImmediately: Boolean(options.runImmediately),
    onCycleComplete: options.onCycleComplete,
    onError: options.onError,
  };
}

/**
 * Re-entrancy-safe background sandbox maintenance scheduler with an explicit
 * `STOPPED -> RUNNING -> STOPPING -> STOPPED` state machine:
 * - Uses chained `setTimeout` (never `setInterval`) so maintenance cycles strictly never overlap.
 * - Sweeps `RECLAIMING` sandboxes first, then reclaims idle `ACTIVE` sandboxes, giving any
 *   freshly failed `removeById` transition a full cooldown interval before retry.
 * - Isolates per-phase and callback errors so transient PG/Redis/Docker faults never kill scheduling.
 * - Uses `.unref()` on idle timers and supports cooperative `AbortSignal` draining on `stop()`.
 */
export class SandboxReaper {
  private readonly reclaimIdle: SandboxReaperDeps['reclaimIdleSandboxes'];
  private readonly sweepReclaiming: SandboxReaperDeps['sweepReclaimingSandboxes'];
  private readonly random: () => number;

  private state: SandboxReaperState = 'STOPPED';
  private generation = 0;
  private activeOptions: NormalizedReaperOptions | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private cycleAbortController: AbortController | null = null;
  private inFlightCycle: Promise<void> | null = null;

  constructor(deps: SandboxReaperDeps) {
    this.reclaimIdle = deps.reclaimIdleSandboxes;
    this.sweepReclaiming = deps.sweepReclaimingSandboxes;
    this.random = deps.random ?? Math.random;
  }

  public get currentState(): SandboxReaperState {
    return this.state;
  }

  public get isRunning(): boolean {
    return this.state === 'RUNNING';
  }

  public start(options: IdleReaperOptions = {}): void {
    if (this.state === 'RUNNING') {
      return;
    }
    if (this.state === 'STOPPING') {
      throw new SessionStateError(
        'Idle sandbox reaper is stopping; await stopIdleReaper() before restarting.'
      );
    }

    const normalized = normalizeReaperOptions(options);
    this.generation += 1;
    const myGeneration = this.generation;
    this.activeOptions = normalized;
    this.state = 'RUNNING';

    if (normalized.runImmediately) {
      this.launchCycle(myGeneration);
    } else {
      this.scheduleNext(myGeneration);
    }
  }

  public async stop(): Promise<void> {
    if (this.state === 'STOPPED') {
      return;
    }

    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    this.cycleAbortController?.abort(new Error('SandboxReaper stopped'));

    const pending = this.inFlightCycle;
    if (!pending) {
      this.state = 'STOPPED';
      this.activeOptions = null;
      return;
    }

    this.state = 'STOPPING';
    // `pending` already chains the single `.finally()` owner that transitions
    // `STOPPING -> STOPPED` before resolving, so awaiting it directly guarantees
    // zero trailing microtasks can clobber an immediate restart after `await stop()`.
    await pending;
  }

  private computeDelayMs(opts: NormalizedReaperOptions): number {
    if (opts.jitterMs <= 0) {
      return opts.intervalMs;
    }
    const raw = this.random();
    const clamped = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
    return opts.intervalMs + Math.floor(clamped * opts.jitterMs);
  }

  private scheduleNext(gen: number): void {
    if (this.state !== 'RUNNING' || this.generation !== gen || !this.activeOptions) {
      return;
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const delayMs = this.computeDelayMs(this.activeOptions);
    const handle = setTimeout(() => {
      if (this.timer === handle) {
        this.timer = null;
      }
      this.launchCycle(gen);
    }, delayMs);

    if (typeof (handle as { unref?: () => void }).unref === 'function') {
      (handle as { unref: () => void }).unref();
    }
    this.timer = handle;
  }

  private launchCycle(gen: number): void {
    if (this.state !== 'RUNNING' || this.generation !== gen || this.inFlightCycle !== null) {
      return;
    }

    const ac = new AbortController();
    this.cycleAbortController = ac;

    const cyclePromise = this.executeCycle(ac.signal).finally(() => {
      if (this.cycleAbortController === ac) {
        this.cycleAbortController = null;
      }
      if (this.inFlightCycle === cyclePromise) {
        this.inFlightCycle = null;
      }
      if (this.generation !== gen) {
        return;
      }
      if (this.state === 'RUNNING') {
        this.scheduleNext(gen);
      } else if (this.state === 'STOPPING') {
        this.state = 'STOPPED';
        this.activeOptions = null;
      }
    });

    this.inFlightCycle = cyclePromise;
  }

  private reportError(
    opts: NormalizedReaperOptions,
    phase: SandboxReaperPhase,
    error: unknown
  ): void {
    if (opts.onError) {
      try {
        opts.onError(phase, error);
      } catch (cbErr) {
        console.error(`[SandboxReaper] Error in onError callback during ${phase}:`, cbErr);
      }
      return;
    }
    console.error(`[SandboxReaper] Error during ${phase} cycle:`, error);
  }

  private async executeCycle(signal: AbortSignal): Promise<void> {
    const opts = this.activeOptions;
    if (!opts || signal.aborted) {
      return;
    }

    const startedAt = Date.now();
    let sweptReclaiming: ReclaimedSandboxRecord[] = [];
    let reclaimedIdle: ReclaimedSandboxRecord[] = [];

    // Phase 1: Drain previously fenced RECLAIMING rows before creating new ones so
    // Docker resources free up first and freshly failed removals get a full interval cooldown.
    if (!signal.aborted) {
      try {
        sweptReclaiming = await this.sweepReclaiming({
          limit: opts.limit,
          signal,
        });
      } catch (err) {
        if (!signal.aborted) {
          this.reportError(opts, 'sweep_reclaiming', err);
        }
      }
    }

    // Phase 2: Reclaim idle ACTIVE sandboxes that exceeded idleTimeoutMs.
    if (!signal.aborted) {
      try {
        reclaimedIdle = await this.reclaimIdle({
          idleTimeoutMs: opts.idleTimeoutMs,
          limit: opts.limit,
          signal,
        });
      } catch (err) {
        if (!signal.aborted) {
          this.reportError(opts, 'reclaim_idle', err);
        }
      }
    }

    if (!signal.aborted && opts.onCycleComplete) {
      try {
        opts.onCycleComplete({
          sweptReclaiming,
          reclaimedIdle,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        console.error('[SandboxReaper] Error in onCycleComplete callback:', err);
      }
    }
  }
}
