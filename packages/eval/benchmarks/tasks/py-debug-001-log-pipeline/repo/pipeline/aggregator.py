from collections import defaultdict
from typing import Any, Iterable

from pipeline.normalizer import normalize_event


def aggregate_daily_net(records: Iterable[dict[str, Any]]) -> dict[str, int]:
    seen_ids: set[str] = set()
    totals: dict[str, int] = defaultdict(int)

    for rec in records:
        norm = normalize_event(rec)
        if norm["event_id"] in seen_ids:
            continue
        seen_ids.add(norm["event_id"])
        totals[norm["utc_day"]] += norm["usd_cents"]

    return dict(totals)
