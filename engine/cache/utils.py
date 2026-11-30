"""Caching utilities with TTL, size limits, in-flight dedup, and stats."""
import hashlib
import json
import time
from collections import OrderedDict
from threading import RLock, Event


class LRUCache:
    """Thread-safe LRU cache with TTL and stats."""

    def __init__(self, maxsize=1024, ttl=600, stale=0):
        """`stale` = extra seconds an EXPIRED entry is kept so get_stale() can still serve it
        (stale-while-revalidate / serve-stale-on-error). get() never returns an expired entry."""
        self.maxsize = maxsize
        self.ttl = ttl
        self.stale = stale
        self._cache = OrderedDict()
        self._lock = RLock()
        self.hits = 0
        self.misses = 0
        self.evictions = 0
        self.expirations = 0

    def _now(self):
        return time.time()

    def get(self, key, default=None):
        with self._lock:
            if key not in self._cache:
                self.misses += 1
                return default
            value, timestamp, ttl = self._cache[key]
            age = self._now() - timestamp
            if age > ttl:
                if age > ttl + self.stale:          # past the stale window too: really gone
                    del self._cache[key]
                    self.expirations += 1
                self.misses += 1
                return default
            self._cache.move_to_end(key)
            self.hits += 1
            return value

    def get_stale(self, key):
        """(value, age_seconds, is_fresh) for a live OR recently-expired entry, else None."""
        with self._lock:
            ent = self._cache.get(key)
            if ent is None:
                return None
            value, timestamp, ttl = ent
            age = self._now() - timestamp
            if age > ttl + self.stale:
                del self._cache[key]
                self.expirations += 1
                return None
            return value, age, age <= ttl

    def set(self, key, value, ttl=None):
        effective_ttl = ttl if ttl is not None else self.ttl
        with self._lock:
            self._cache[key] = (value, self._now(), effective_ttl)
            self._cache.move_to_end(key)
            if len(self._cache) > self.maxsize:
                self._cache.popitem(last=False)
                self.evictions += 1

    def __setitem__(self, key, value):
        self.set(key, value)

    def __getitem__(self, key):
        with self._lock:
            if key not in self._cache:
                raise KeyError(key)
            value, timestamp, ttl = self._cache[key]
            if self._now() - timestamp > ttl:
                del self._cache[key]
                self.expirations += 1
                raise KeyError(key)
            self._cache.move_to_end(key)
            self.hits += 1
            return value

    def __contains__(self, key):
        return self.get(key, None) is not None

    def __delitem__(self, key):
        with self._lock:
            if key in self._cache:
                del self._cache[key]

    def pop(self, key, default=None):
        with self._lock:
            if key not in self._cache:
                return default
            value, _, _ = self._cache[key]
            del self._cache[key]
            return value

    def setdefault(self, key, default):
        with self._lock:
            if key in self._cache:
                value, timestamp, ttl = self._cache[key]
                if self._now() - timestamp <= ttl:
                    self._cache.move_to_end(key)
                    self.hits += 1
                    return value
                del self._cache[key]
                self.expirations += 1
            self._cache[key] = (default, self._now(), self.ttl)
            self._cache.move_to_end(key)
            if len(self._cache) > self.maxsize:
                self._cache.popitem(last=False)
                self.evictions += 1
            self.misses += 1
            return default

    def items(self):
        with self._lock:
            now = self._now()
            result = []
            for k, (v, ts, ttl) in list(self._cache.items()):
                if now - ts <= ttl:
                    result.append((k, v))
            return result

    def keys(self):
        return [k for k, _ in self.items()]

    def clear(self):
        with self._lock:
            self._cache.clear()
            self.hits = 0
            self.misses = 0
            self.evictions = 0
            self.expirations = 0

    def __len__(self):
        with self._lock:
            now = self._now()
            return sum(1 for _, (_, ts, ttl) in self._cache.items() if now - ts <= ttl)

    def stats(self):
        with self._lock:
            total = self.hits + self.misses
            hit_rate = (self.hits / total * 100) if total else 0
            return {
                "maxsize": self.maxsize,
                "ttl": self.ttl,
                "size": len(self),
                "hits": self.hits,
                "misses": self.misses,
                "hit_rate": round(hit_rate, 2),
                "evictions": self.evictions,
                "expirations": self.expirations,
            }


class _Call:
    """One running fetch that other threads can wait on and share the answer of."""
    __slots__ = ("done", "value", "ok")

    def __init__(self):
        self.done = Event()
        self.value = None
        self.ok = False


def _default_should_cache(value):
    return value is not None


class InflightCache:
    """Wraps LRUCache with per-key in-flight de-duplication (no stampede) and stale-while-revalidate.

    The previous version waited for the running fetch while HOLDING the shared lock, and the thread
    running that fetch needed the same lock to finish: two requests for the same key (a double click,
    a card prefetch + the click, a retry) froze both forever and, because the lock is shared, every
    other key as well. Waiting now happens OUTSIDE the lock, and waiters share the leader's answer.
    """

    MAX_WAIT = 90.0          # a waiter never hangs longer than this on somebody else's fetch

    def __init__(self, cache):
        self._cache = cache
        self._lock = RLock()
        self._inflight = {}

    # -- core -----------------------------------------------------------------------------------
    def _run(self, key, call, fetch_fn, ttl, should_cache):
        """Run fetch_fn as the leader of `call` and publish the answer to the waiters."""
        try:
            value = fetch_fn()
            call.value, call.ok = value, True
            if (should_cache or _default_should_cache)(value):
                self._cache.set(key, value, ttl=ttl(value) if callable(ttl) else ttl)
            return value
        finally:
            with self._lock:
                if self._inflight.get(key) is call:
                    del self._inflight[key]
            call.done.set()

    def _join_or_lead(self, key):
        """(call, is_leader). Never blocks."""
        with self._lock:
            call = self._inflight.get(key)
            if call is not None:
                return call, False
            call = _Call()
            self._inflight[key] = call
            return call, True

    def get_or_set(self, key, fetch_fn, ttl=None, should_cache=None):
        """Fresh cache hit, else share the running fetch of the same key, else run fetch_fn.
        `should_cache(value)` decides whether the answer is stored (failed scrapes must not be)."""
        for _ in range(3):
            hit = self._cache.get(key)
            if hit is not None:
                return hit
            call, leader = self._join_or_lead(key)
            if leader:
                return self._run(key, call, fetch_fn, ttl, should_cache)
            call.done.wait(self.MAX_WAIT)                   # outside the lock
            if call.done.is_set() and call.ok:
                return call.value                           # the leader's answer, cacheable or not
            # the leader raised (or we timed out): look at the cache again / take over
        return fetch_fn()

    def get_swr(self, key, fetch_fn, ttl=None, should_cache=None, spawn=None):
        """Stale-while-revalidate. Returns (value, state) with state 'hit' | 'stale' | 'miss'.
        An expired-but-kept entry is returned at once while ONE background refresh updates it;
        if that refresh fails the stale copy stays (so a hiccup never blanks the page)."""
        ent = self._cache.get_stale(key) if hasattr(self._cache, "get_stale") else None
        if ent is not None:
            value, _age, fresh = ent
            if fresh:
                return value, "hit"
            call, leader = self._join_or_lead(key)
            if leader:
                def bg():
                    try:
                        self._run(key, call, fetch_fn, ttl, should_cache)
                    except Exception:
                        pass
                if spawn is not None:
                    spawn(bg)
                else:
                    import threading
                    threading.Thread(target=bg, daemon=True).start()
            return value, "stale"
        before = self._cache.get(key)
        return self.get_or_set(key, fetch_fn, ttl=ttl, should_cache=should_cache), ("hit" if before is not None else "miss")

    def stats(self):
        with self._lock:
            inflight_count = len(self._inflight)
        base = self._cache.stats()
        base["inflight"] = inflight_count
        return base


resolve_cache = LRUCache(maxsize=4096, ttl=600)
tags_cache = LRUCache(maxsize=2048, ttl=600)
studios_cache = LRUCache(maxsize=1024, ttl=1800, stale=24 * 3600)
search_cache = LRUCache(maxsize=1024, ttl=300)
tags_ttl_cache = LRUCache(maxsize=2048, ttl=600)
page_cache = LRUCache(maxsize=600, ttl=600, stale=6 * 3600)
# categories / tag lists / models / studio lists (scrape-categories): change rarely, expensive to crawl
catalog_cache = LRUCache(maxsize=800, ttl=1800, stale=24 * 3600)
meta_cache = LRUCache(maxsize=3000, ttl=6 * 3600, stale=24 * 3600)
session_cookies_cache = LRUCache(maxsize=128, ttl=300)
doh_cache = LRUCache(maxsize=512, ttl=300)
default_image_cache = LRUCache(maxsize=256, ttl=300)

resolve_inflight = InflightCache(resolve_cache)
page_inflight = InflightCache(page_cache)
tags_inflight = InflightCache(tags_cache)
search_inflight = InflightCache(search_cache)
studios_inflight = InflightCache(studios_cache)
meta_inflight = InflightCache(meta_cache)
catalog_inflight = InflightCache(catalog_cache)


def cache_key(*parts):
    return "\x00".join(str(p) for p in parts)


def json_etag(obj):
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.md5(raw).hexdigest()


def all_stats():
    return {
        "resolve": resolve_cache.stats(),
        "tags": tags_cache.stats(),
        "studios": studios_cache.stats(),
        "search": search_cache.stats(),
        "tags_ttl": tags_ttl_cache.stats(),
        "page": page_cache.stats(),
        "meta": meta_cache.stats(),
        "catalog": catalog_cache.stats(),
        "session_cookies": session_cookies_cache.stats(),
        "doh": doh_cache.stats(),
        "default_image": default_image_cache.stats(),
        "resolve_inflight": resolve_inflight.stats(),
        "page_inflight": page_inflight.stats(),
        "tags_inflight": tags_inflight.stats(),
        "search_inflight": search_inflight.stats(),
        "studios_inflight": studios_inflight.stats(),
        "meta_inflight": meta_inflight.stats(),
        "catalog_inflight": catalog_inflight.stats(),
    }
