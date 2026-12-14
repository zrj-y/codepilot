import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionStateError } from '../session-errors.js';
import {
  SandboxReaper,
  type IdleReaperCycleSummary,
  type SandboxReaperPhase,
} from './sandbox-reaper.js';

describe('SandboxReaper (explicit state-machine maintenance scheduler)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('validates configuration fail-fast and enforces STOPPED -> RUNNING -> STOPPING -> STOPPED transitions', async () => {
    let releaseSweep!: () => void;
    const sweepBlocker = new Promise<void>((resolve) => {
      releaseSweep = resolve;
    });
    let sweepSignal: AbortSignal | undefined;

    const reaper = new SandboxReaper({
      sweepReclaimingSandboxes: async (opts) => {
        sweepSignal = opts?.signal;
        await sweepBlocker;
        return [];
      },
      reclaimIdleSandboxes: async () => [],
    });

    expect(reaper.currentState).toBe('STOPPED');
    expect(reaper.isRunning).toBe(false);

    expect(() => reaper.start({ intervalMs: 0 })).toThrow(RangeError);
    expect(() => reaper.start({ intervalMs: -10 })).toThrow(RangeError);
    expect(() => reaper.start({ jitterMs: -1 })).toThrow(RangeError);
    expect(() => reaper.start({ idleTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => reaper.start({ limit: 0 })).toThrow(RangeError);
    expect(reaper.currentState).toBe('STOPPED');

    // Idempotent stop while STOPPED
    await reaper.stop();
    expect(reaper.currentState).toBe('STOPPED');

    // Start immediately -> RUNNING; repeated start() is an idempotent no-op
    reaper.start({ intervalMs: 50, runImmediately: true });
    expect(reaper.currentState).toBe('RUNNING');
    expect(reaper.isRunning).toBe(true);
    reaper.start({ intervalMs: 50, runImmediately: true });
    expect(reaper.currentState).toBe('RUNNING');

    // stop() while in-flight transitions to STOPPING, aborts signal, and rejects restart until drained
    const stop1 = reaper.stop();
    const stop2 = reaper.stop();
    expect(reaper.currentState).toBe('STOPPING');
    expect(reaper.isRunning).toBe(false);
    expect(sweepSignal?.aborted).toBe(true);
    expect(() => reaper.start({ intervalMs: 50 })).toThrow(SessionStateError);

    releaseSweep();
    await Promise.all([stop1, stop2]);
    expect(reaper.currentState).toBe('STOPPED');

    // Restart immediately on the same tick after full drain; verify no trailing microtask clobbers state
    reaper.start({ intervalMs: 50 });
    await Promise.resolve();
    await Promise.resolve();
    expect(reaper.currentState).toBe('RUNNING');
    expect(reaper.isRunning).toBe(true);
    await reaper.stop();
    expect(reaper.currentState).toBe('STOPPED');
  });

  it('guarantees zero overlap across slow cycles and runs sweep_reclaiming before reclaim_idle', async () => {
    vi.useFakeTimers();

    const callOrder: string[] = [];
    let inFlight = 0;
    let maxConcurrent = 0;
    let releaseFirstCycle!: () => void;
    let firstCycleStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstCycleStarted = r;
    });
    const firstCycleGate = new Promise<void>((r) => {
      releaseFirstCycle = r;
    });

    let cycleNum = 0;
    const summaries: IdleReaperCycleSummary[] = [];

    const reaper = new SandboxReaper({
      sweepReclaimingSandboxes: async () => {
        cycleNum += 1;
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        callOrder.push(`sweep_${cycleNum}`);
        if (cycleNum === 1) {
          firstCycleStarted();
          await firstCycleGate;
        }
        inFlight -= 1;
        return [{ sessionId: `s_sweep_${cycleNum}`, sandboxId: `ctr_sweep_${cycleNum}` }];
      },
      reclaimIdleSandboxes: async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        callOrder.push(`reclaim_${cycleNum}`);
        inFlight -= 1;
        return [{ sessionId: `s_idle_${cycleNum}`, sandboxId: `ctr_idle_${cycleNum}` }];
      },
    });

    reaper.start({
      intervalMs: 100,
      idleTimeoutMs: 5_000,
      limit: 25,
      onCycleComplete: (summary) => {
        summaries.push(summary);
      },
    });

    // Advance 100ms -> cycle 1 starts and blocks inside sweep_1
    await vi.advanceTimersByTimeAsync(100);
    await firstStartedPromise;
    expect(callOrder).toEqual(['sweep_1']);

    // Advance 500ms (5x intervalMs) while cycle 1 is still running -> zero overlapping launches!
    await vi.advanceTimersByTimeAsync(500);
    expect(callOrder).toEqual(['sweep_1']);
    expect(maxConcurrent).toBe(1);

    // Release cycle 1 -> finishes reclaim_1, then waits full 100ms cooldown before cycle 2
    releaseFirstCycle();
    await vi.advanceTimersByTimeAsync(50);
    expect(callOrder).toEqual(['sweep_1', 'reclaim_1']);
    expect(summaries).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(callOrder).toEqual(['sweep_1', 'reclaim_1', 'sweep_2', 'reclaim_2']);
    expect(summaries).toHaveLength(2);
    expect(maxConcurrent).toBe(1);

    await reaper.stop();
    // No further cycles after stop()
    await vi.advanceTimersByTimeAsync(500);
    expect(callOrder).toEqual(['sweep_1', 'reclaim_1', 'sweep_2', 'reclaim_2']);
  });

  it('isolates per-phase errors and throwing callbacks while keeping future ticks alive and applying jitter', async () => {
    vi.useFakeTimers();

    let sweepAttempts = 0;
    let reclaimAttempts = 0;
    const errors: Array<{ phase: SandboxReaperPhase; message: string }> = [];

    const reaper = new SandboxReaper({
      random: () => 0.5,
      sweepReclaimingSandboxes: async () => {
        sweepAttempts += 1;
        if (sweepAttempts === 1) {
          throw new Error('Transient Docker socket error');
        }
        return [];
      },
      reclaimIdleSandboxes: async () => {
        reclaimAttempts += 1;
        if (reclaimAttempts === 2) {
          throw new Error('Transient Redis error');
        }
        return [];
      },
    });

    reaper.start({
      intervalMs: 100,
      jitterMs: 40, // effective delay = 100 + floor(0.5 * 40) = 120ms
      onError: (phase, err) => {
        errors.push({ phase, message: err instanceof Error ? err.message : String(err) });
        throw new Error('Metrics hook exploded');
      },
      onCycleComplete: () => {
        throw new Error('Cycle summary hook exploded');
      },
    });

    // At 100ms jitter hasn't elapsed yet; at 120ms cycle 1 runs
    await vi.advanceTimersByTimeAsync(119);
    expect(sweepAttempts).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(sweepAttempts).toBe(1);
    // Even though sweep threw on cycle 1, reclaim STILL ran on cycle 1
    expect(reclaimAttempts).toBe(1);

    // Next cycle runs 120ms later despite throwing onError & onCycleComplete callbacks
    await vi.advanceTimersByTimeAsync(120);
    expect(sweepAttempts).toBe(2);
    expect(reclaimAttempts).toBe(2);
    expect(errors).toEqual([
      { phase: 'sweep_reclaiming', message: 'Transient Docker socket error' },
      { phase: 'reclaim_idle', message: 'Transient Redis error' },
    ]);

    await reaper.stop();
  });
});
