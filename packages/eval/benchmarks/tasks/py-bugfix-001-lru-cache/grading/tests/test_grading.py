from lru_cache import TTLLRUCache


def test_basic_put_get_and_ttl_expiry():
    cache = TTLLRUCache(capacity=2, ttl_ms=100)
    cache.put("a", 1, now_ms=0)
    cache.put("b", 2, now_ms=10)
    assert cache.get("a", now_ms=50) == 1
    assert cache.get("b", now_ms=110) is None


def test_updating_existing_key_refreshes_recency():
    cache = TTLLRUCache(capacity=2, ttl_ms=1000)
    cache.put("a", 1, now_ms=0)
    cache.put("b", 2, now_ms=10)
    # Updating "a" must make "a" most-recently-used so "b" is evicted next
    cache.put("a", 10, now_ms=20)
    cache.put("c", 3, now_ms=30)

    assert cache.get("a", now_ms=40) == 10
    assert cache.get("c", now_ms=40) == 3
    assert cache.get("b", now_ms=40) is None


def test_expired_entries_are_purged_before_evicting_live_entries():
    cache = TTLLRUCache(capacity=2, ttl_ms=100)
    cache.put("a", 1, now_ms=0)    # expires at 100
    cache.put("b", 2, now_ms=50)   # expires at 150
    # Touch "a" before expiry so "b" is older in LRU order, then let "a" expire
    assert cache.get("a", now_ms=60) == 1

    # At now_ms=120, "a" is expired while "b" is still live; inserting "c" must purge "a", NOT evict "b"
    cache.put("c", 3, now_ms=120)
    assert cache.get("a", now_ms=120) is None
    assert cache.get("b", now_ms=120) == 2
    assert cache.get("c", now_ms=120) == 3
