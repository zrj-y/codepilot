from dataclasses import dataclass, field
from typing import Callable


@dataclass
class TaskSpec:
    task_id: str
    deps: list[str] = field(default_factory=list)
    priority: int = 0
    max_retries: int = 0
    base_delay_ms: int = 100
    max_delay_ms: int = 1000
    handler: Callable[[int], bool] = lambda attempt: True


def detect_cycle(tasks: dict[str, TaskSpec]) -> None:
    for task_id, spec in tasks.items():
        if task_id in spec.deps:
            raise ValueError(f"Dependency cycle detected involving {task_id}")
        for dep in spec.deps:
            if dep not in tasks:
                raise ValueError(f"Unknown dependency {dep} for task {task_id}")


def select_ready_tasks(
    tasks: dict[str, TaskSpec],
    status: dict[str, str],
    ready_at: dict[str, int],
    now_ms: int,
) -> list[str]:
    ready: list[str] = []
    for task_id, spec in tasks.items():
        if status[task_id] != "pending":
            continue
        if ready_at.get(task_id, 0) > now_ms:
            continue
        if all(status[dep] == "succeeded" for dep in spec.deps):
            ready.append(task_id)

    ready.sort(key=lambda tid: (tasks[tid].priority, tid))
    return ready
