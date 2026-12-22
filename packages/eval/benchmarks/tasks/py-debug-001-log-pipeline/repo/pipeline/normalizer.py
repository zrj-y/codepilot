from datetime import datetime, timezone
from typing import Any

FX_RATES_TO_USD: dict[str, float] = {
    "USD": 1.0,
    "EUR": 1.1,
    "GBP": 1.25,
    "JPY": 0.0065,
}


def normalize_event(record: dict[str, Any]) -> dict[str, Any]:
    currency = str(record["currency"]).strip()
    rate = FX_RATES_TO_USD.get(currency, 1.0)
    raw_cents = int(record["amount_cents"])
    usd_cents = round(raw_cents * rate)
    utc_day = str(record["timestamp"])[:10]

    return {
        "event_id": str(record["event_id"]),
        "utc_day": utc_day,
        "usd_cents": usd_cents,
        "kind": str(record.get("kind", "charge")),
    }
