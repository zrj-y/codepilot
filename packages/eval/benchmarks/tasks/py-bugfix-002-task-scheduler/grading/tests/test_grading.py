import pytest

from scheduler import SchedulerEngine, TaskSpec


def test_diamond_dependency_partial_failure_cancels_join_only():
    tasks = [
        TaskSpec("root"),
        TaskSpec("left", deps=["root"], max_retries=0, handler=lambda _a: False),
        TaskSpec("right", deps=["root"], handler=lambda _a: True),
        TaskSpec("join", deps=["left", "right"]),
        TaskSpec("after_join", deps=["join"]),
    ]
    summary = SchedulerEngine(tasks, max_concurrency=2).run()
    assert summary.status == {
        "root": "succeeded",
        "left": "failed",
        "right": "succeeded",
        "join": "cancelled",
        "after_join": "cancelled",
    }


def test_cycle_inside_disconnected_subgraph_raises():
    tasks = [
        TaskSpec("ok"),
        TaskSpec("x", deps=["y"]),
        TaskSpec("y", deps=["x"]),
    ]
    with pytest.raises(ValueError):
        SchedulerEngine(tasks).run()


def test_retry_exhaustion_with_zero_retries():
    tasks = [
        TaskSpec("fail_fast", max_retries=0, handler=lambda _a: False),
        TaskSpec("child", deps=["fail_fast"]),
    ]
    summary = SchedulerEngine(tasks).run()
    assert summary.attempts["fail_fast"] == 1
    assert summary.status == {"fail_fast": "failed", "child": "cancelled"}
