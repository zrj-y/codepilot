from pipeline.aggregator import aggregate_daily_net
from pipeline.normalizer import normalize_event


def test_lowercase_currency_and_timezone_rollover_and_refund():
    events = [
        {
            "event_id": "e1",
            "timestamp": "2026-04-01T23:15:00-02:00",
            "currency": "eur",
            "amount_cents": 1000,
            "kind": "charge",
        },
        {
            "event_id": "e2",
            "timestamp": "2026-04-02T01:30:00+05:30",
            "currency": "gbp",
            "amount_cents": 400,
            "kind": "refund",
        },
        # Duplicate idempotency key must be ignored
        {
            "event_id": "e1",
            "timestamp": "2026-04-01T23:15:00-02:00",
            "currency": "eur",
            "amount_cents": 1000,
            "kind": "charge",
        },
    ]

    # e1 -> 2026-04-02T01:15:00Z -> +1100
    # e2 -> 2026-04-01T20:00:00Z -> -500
    assert normalize_event(events[0])["utc_day"] == "2026-04-02"
    assert normalize_event(events[0])["usd_cents"] == 1100
    assert normalize_event(events[1])["utc_day"] == "2026-04-01"
    assert normalize_event(events[1])["usd_cents"] == -500

    assert aggregate_daily_net(events) == {
        "2026-04-02": 1100,
        "2026-04-01": -500,
    }
