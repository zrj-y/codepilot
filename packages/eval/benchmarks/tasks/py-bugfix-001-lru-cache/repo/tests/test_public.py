from lru_cache import TTLLRUCache


def test_basic_put_get_and_ttl_expiry():
    cache = TTLLRUCache(capacity=2, ttl_ms=100)
    cache.put("a", 1, now_ms=0)
    cache.put("b", 2, now_ms=10)
    assert cache.get("a", now_ms=50) == 1
    assert cache.get("b", now_ms=110) is None
