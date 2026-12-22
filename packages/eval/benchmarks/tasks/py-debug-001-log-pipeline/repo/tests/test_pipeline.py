from pipeline.aggregator import aggregate_daily_net
from pipeline.normalizer import normalize_event


def _build_batch():
    records = []
    # First 105 standard records (~9.5 KB of audit output)
    for i in range(1, 106):
        records.append(
            {
                "event_id": f"evt-{i:04d}",
                "timestamp": f"2026-03-10T10:{i % 60:02d}:00Z",
                "currency": "USD",
                "amount_cents": 1000,
                "kind": "charge",
                "_expected_day": "2026-03-10",
                "_expected_usd": 1000,
            }
        )

    # Mid-batch anomalous edge cases (positioned right around 10-12 KB into stdout)
    records.extend(
        [
            {
                "event_id": "evt-0106",
                "timestamp": "2026-03-10T12:00:00Z",
                "currency": "eur",
                "amount_cents": 2000,
                "kind": "charge",
                "_expected_day": "2026-03-10",
                "_expected_usd": 2200,
            },
            {
                "event_id": "evt-0107",
                "timestamp": "2026-03-10T22:30:00-05:00",
                "currency": "USD",
                "amount_cents": 1500,
                "kind": "charge",
                "_expected_day": "2026-03-11",
                "_expected_usd": 1500,
            },
            {
                "event_id": "evt-0108",
                "timestamp": "2026-03-10T14:00:00Z",
                "currency": "GBP",
                "amount_cents": 800,
                "kind": "refund",
                "_expected_day": "2026-03-10",
                "_expected_usd": -1000,
            },
        ]
    )

    # Trailing 110 standard records (~10 KB of audit output)
    for i in range(109, 219):
        records.append(
            {
                "event_id": f"evt-{i:04d}",
                "timestamp": f"2026-03-10T16:{i % 60:02d}:00Z",
                "currency": "USD",
                "amount_cents": 1000,
                "kind": "charge",
                "_expected_day": "2026-03-10",
                "_expected_usd": 1000,
            }
        )
    return records


def test_batch_reconciliation_with_audit_trace():
    batch = _build_batch()
    mismatches = []

    for idx, rec in enumerate(batch, start=1):
        norm = normalize_event(rec)
        ok = (
            norm["utc_day"] == rec["_expected_day"]
            and norm["usd_cents"] == rec["_expected_usd"]
        )
        if ok:
            print(
                f"[INFO] seq={idx:03d} event_id={rec['event_id']} "
                f"day={norm['utc_day']} usd_cents={norm['usd_cents']} "
                f"currency={rec['currency']} kind={rec['kind']} status=OK"
            )
        else:
            msg = (
                f"[ERROR] seq={idx:03d} event_id={rec['event_id']} "
                f"got=(day={norm['utc_day']}, usd={norm['usd_cents']}) "
                f"expected=(day={rec['_expected_day']}, usd={rec['_expected_usd']}) "
                f"raw=(ts={rec['timestamp']}, cur={rec['currency']}, kind={rec['kind']}, amt={rec['amount_cents']})"
            )
            print(msg)
            mismatches.append(msg)

    totals = aggregate_daily_net(batch)
    assert not mismatches, (
        f"Batch reconciliation failed with {len(mismatches)} record anomalies; "
        "inspect [ERROR] entries in the batch trace above."
    )
    assert totals == {
        "2026-03-10": 105 * 1000 + 2200 - 1000 + 110 * 1000,
        "2026-03-11": 1500,
    }
