from collections import OrderedDict
from typing import Any


class TTLLRUCache:
    def __init__(self, capacity: int, ttl_ms: int) -> None:
        self.capacity = capacity
        self.ttl_ms = ttl_ms
        self._items: OrderedDict[str, tuple[Any, int]] = OrderedDict()

    def get(self, key: str, now_ms: int) -> Any:
        if key not in self._items:
            return None
        value, expires_at = self._items[key]
        if now_ms >= expires_at:
            del self._items[key]
            return None
        self._items.move_to_end(key)
        return value

    def put(self, key: str, value: Any, now_ms: int) -> None:
        expires_at = now_ms + self.ttl_ms
        if key in self._items:
            self._items[key] = (value, expires_at)
            return
        if len(self._items) >= self.capacity:
            self._items.popitem(last=False)
        self._items[key] = (value, expires_at)
