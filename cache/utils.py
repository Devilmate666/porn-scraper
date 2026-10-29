"""Caching utilities with TTL, size limits, in-flight dedup, and stats."""
import hashlib
import json
import time
from collections import OrderedDict
from threading import RLock, Event


class LRUCache:
    """Thread-safe LRU cache with TTL and stats."""

    def __init__(self, maxsize=1024, ttl=600):
        self.maxsize = maxsize
        self.ttl = ttl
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
            if self._now() - timestamp > ttl:
                del self._cache[key]
                self.expirations += 1
                self.misses += 1
                return default
            self._cache.move_to_end(key)
            self.hits += 1
            return value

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


class InflightCache:
    """Wraps LRUCache with per-key in-flight deduplication to prevent stampede."""

    def __init__(self, cache):
        self._cache = cache
        self._lock = RLock()
        self._inflight = {}

    def get_or_set(self, key, fetch_fn, ttl=None):
        hit = self._cache.get(key)
        if hit is not None:
            return hit

        with self._lock:
            hit = self._cache.get(key)
            if hit is not None:
                return hit
            event = self._inflight.get(key)
            if event is not None:
                event.wait()
                hit = self._cache.get(key)
                if hit is not None:
                    return hit
                event = Event()
                self._inflight[key] = event
            else:
                event = Event()
                self._inflight[key] = event

        try:
            value = fetch_fn()
            if value is not None:
                self._cache.set(key, value, ttl=ttl)
            return value
        finally:
            with self._lock:
                self._inflight.pop(key, None)
            event.set()

    def stats(self):
        with self._lock:
            inflight_count = len(self._inflight)
        base = self._cache.stats()
        base["inflight"] = inflight_count
        return base


resolve_cache = LRUCache(maxsize=4096, ttl=600)
tags_cache = LRUCache(maxsize=2048, ttl=600)
studios_cache = LRUCache(maxsize=1024, ttl=600)
search_cache = LRUCache(maxsize=1024, ttl=300)
tags_ttl_cache = LRUCache(maxsize=2048, ttl=600)
page_cache = LRUCache(maxsize=600, ttl=600)
meta_cache = LRUCache(maxsize=400, ttl=900)
session_cookies_cache = LRUCache(maxsize=128, ttl=300)
doh_cache = LRUCache(maxsize=512, ttl=300)
default_image_cache = LRUCache(maxsize=256, ttl=300)

resolve_inflight = InflightCache(resolve_cache)
page_inflight = InflightCache(page_cache)
tags_inflight = InflightCache(tags_cache)
search_inflight = InflightCache(search_cache)
studios_inflight = InflightCache(studios_cache)
meta_inflight = InflightCache(meta_cache)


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
        "session_cookies": session_cookies_cache.stats(),
        "doh": doh_cache.stats(),
        "default_image": default_image_cache.stats(),
        "resolve_inflight": resolve_inflight.stats(),
        "page_inflight": page_inflight.stats(),
        "tags_inflight": tags_inflight.stats(),
        "search_inflight": search_inflight.stats(),
        "studios_inflight": studios_inflight.stats(),
        "meta_inflight": meta_inflight.stats(),
    }
