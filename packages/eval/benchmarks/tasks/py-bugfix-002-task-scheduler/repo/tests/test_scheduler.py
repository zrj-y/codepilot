import pytest

from scheduler import SchedulerEngine, TaskSpec


def test_detects_multi_node_cycle():
    tasks = [
        TaskSpec("a", deps=["c"]),
        TaskSpec("b", deps=["a"]),
        TaskSpec("c", deps=["b"]),
    ]
    with pytest.raises(ValueError):
        SchedulerEngine(tasks).run()


def test_priority_descending_and_concurrency_limit():
    tick_batches: list[str] = []

    def make_handler(tid: str):
        def _run(_attempt: int) -> bool:
            tick_batches.append(tid)
            return True
        return _run

    tasks = [
        TaskSpec("low", priority=1, handler=make_handler("low")),
        TaskSpec("high-b", priority=10, handler=make_handler("high-b")),
        TaskSpec("high-a", priority=10, handler=make_handler("high-a")),
        TaskSpec("mid", priority=5, handler=make_handler("mid")),
    ]
    summary = SchedulerEngine(tasks, max_concurrency=2).run()
    assert summary.execution_order == ["high-a", "high-b", "mid", "low"]


def test_respects_max_concurrency_when_higher_priority_unblocks_next_tick():
    # With max_concurrency=1: tick 0 runs "root" (priority 5) instead of "other" (priority 1).
    # That unblocks "urgent" (priority 20) on tick 1 BEFORE "other" runs!
    tasks = [
        TaskSpec("root", priority=5),
        TaskSpec("other", priority=1),
        TaskSpec("urgent", deps=["root"], priority=20),
    ]
    summary = SchedulerEngine(tasks, max_concurrency=1).run()
    assert summary.execution_order == ["root", "urgent", "other"]


def test_exponential_backoff_cap_and_exact_retry_count():
    tasks = [
        TaskSpec(
            "flaky",
            max_retries=3,
            base_delay_ms=100,
            max_delay_ms=250,
            handler=lambda attempt: attempt == 4,
        )
    ]
    summary = SchedulerEngine(tasks).run()
    assert summary.status["flaky"] == "succeeded"
    assert summary.attempts["flaky"] == 4
    assert summary.retry_delays["flaky"] == [100, 200, 250]


def test_cascading_cancellation_on_permanent_failure():
    tasks = [
        TaskSpec("extract", max_retries=1, handler=lambda _a: False),
        TaskSpec("transform", deps=["extract"]),
        TaskSpec("load", deps=["transform"]),
        TaskSpec("independent"),
    ]
    summary = SchedulerEngine(tasks).run()
    assert summary.status == {
        "extract": "failed",
        "transform": "cancelled",
        "load": "cancelled",
        "independent": "succeeded",
    }
    assert summary.attempts["extract"] == 2
    assert summary.attempts["transform"] == 0
    assert summary.attempts["load"] == 0
