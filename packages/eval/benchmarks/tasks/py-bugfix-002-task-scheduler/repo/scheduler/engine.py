from dataclasses import dataclass
from typing import Iterable

from scheduler.dag import TaskSpec, detect_cycle, select_ready_tasks
from scheduler.retry import can_retry, next_retry_delay_ms


@dataclass
class RunSummary:
    status: dict[str, str]
    attempts: dict[str, int]
    execution_order: list[str]
    retry_delays: dict[str, list[int]]


class SchedulerEngine:
    def __init__(self, tasks: Iterable[TaskSpec], max_concurrency: int = 2) -> None:
        self.tasks: dict[str, TaskSpec] = {t.task_id: t for t in tasks}
        self.max_concurrency = max_concurrency

    def run(self) -> RunSummary:
        detect_cycle(self.tasks)

        status: dict[str, str] = {tid: "pending" for tid in self.tasks}
        attempts: dict[str, int] = {tid: 0 for tid in self.tasks}
        ready_at: dict[str, int] = {tid: 0 for tid in self.tasks}
        retry_delays: dict[str, list[int]] = {tid: [] for tid in self.tasks}
        execution_order: list[str] = []
        now_ms = 0

        for _ in range(1000):
            if all(s in ("succeeded", "failed", "cancelled") for s in status.values()):
                break

            ready = select_ready_tasks(self.tasks, status, ready_at, now_ms)
            if not ready:
                future_times = [
                    ready_at[tid]
                    for tid, s in status.items()
                    if s == "pending" and ready_at[tid] > now_ms
                ]
                if not future_times:
                    break
                now_ms = min(future_times)
                continue

            batch = ready
            for tid in batch:
                spec = self.tasks[tid]
                attempts[tid] += 1
                execution_order.append(tid)
                ok = spec.handler(attempts[tid])
                if ok:
                    status[tid] = "succeeded"
                elif can_retry(attempts[tid], spec.max_retries):
                    delay = next_retry_delay_ms(
                        attempts[tid], spec.base_delay_ms, spec.max_delay_ms
                    )
                    retry_delays[tid].append(delay)
                    ready_at[tid] = now_ms + delay
                else:
                    status[tid] = "failed"

            now_ms += 1

        return RunSummary(
            status=status,
            attempts=attempts,
            execution_order=execution_order,
            retry_delays=retry_delays,
        )
