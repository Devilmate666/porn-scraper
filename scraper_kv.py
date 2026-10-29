#!/usr/bin/env python3
"""
Cloudflare KV Scraper - Runs in GitHub Actions, writes scraped data to Cloudflare KV.
This replaces the in-memory caching and threading from the original Flask app.
"""

import os
import sys
import time

import requests

# Add local backend to path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# Frontend SOURCES (from index.html) - these are what the frontend expects

try:
    from livecams import fetch_livecams
except Exception:
    fetch_livecams = None
try:
    from livecams import fetch_lemon_filters
except Exception:
    fetch_lemon_filters = None
try:
    from channels import fetch_channels
except Exception:
    fetch_channels = None
try:
    from metadata import fetch_metadata
except Exception:
    fetch_metadata = None


# KV write-limit breaker: the free plan allows 1,000 writes/day for the whole account (scraper + Worker cron + every deploy).
# Once that is used up EVERY write answers HTTP 429. After 3 refused writes in a row we stop writing and stop scraping for nothing.
QUOTA = {"strikes": 0, "hit": False}
_RESERVE = [0]                                                               # seconds the slow jobs must leave for taxonomy / index / metadata


# Cloudflare KV API client
class KVClient:
    def __init__(self, account_id: str, api_token: str, namespace_id: str):
        self.account_id = account_id
        self.api_token = api_token
        self.namespace_id = namespace_id
        self.base_url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/storage/kv/namespaces/{namespace_id}"
        self.headers = {
            "Authorization": f"Bearer {api_token}",
            "Content-Type": "application/json",
        }
        self.session = requests.Session()
        self.session.headers.update(self.headers)
        self.session.timeout = 30

    def _request(self, method: str, url: str, attempts: int = 5, **kw):
        """HTTP with retry/backoff on 429 / 5xx / network errors (Cloudflare's API rate-limits bursts)."""
        last = None
        for attempt in range(attempts):
            try:
                resp = self.session.request(method, url, timeout=30, **kw)
                if resp.status_code not in (429, 500, 502, 503, 504):
                    return resp
                last = RuntimeError(f"HTTP {resp.status_code}")
                wait = float(resp.headers.get("Retry-After") or 0) or (1.5 * (2 ** attempt))
            except requests.RequestException as e:
                last, wait = e, 1.5 * (2 ** attempt)
            if attempt < attempts - 1:
                time.sleep(min(wait, 30))
        raise last or RuntimeError("request failed")


    def write(self, key: str, data: str, expiration: int = 30 * 86400):
        """Write data to KV with a TTL. Returns True on success, False on quota hit."""
        # The KV write quota is per account, not per namespace. We track strikes.
        try:
            # First, attempt to write with small delays between each write
            resp = self._request("PUT", f"{self.base_url}/values/{key}", data=data, headers={"TTL": str(expiration)})
            if resp.status_code == 200:
                return True
            elif resp.status_code == 429:
                QUOTA["strikes"] += 1
                if QUOTA["strikes"] >= 3:
                    print(f"[kv] quota hit after {QUOTA['strikes']} strikes, stopping writes")
                    return False
                return False
            else:
                QUOTA["strikes"] += 1
                if QUOTA["strikes"] >= 3:
                    print(f"[kv] unexpected status {resp.status_code} after {QUOTA['strikes']} strikes, stopping writes")
                    return False
                return False
        except Exception as e:
            QUOTA["strikes"] += 1
            print(f"[kv] write error: {e}")
            if QUOTA["strikes"] >= 3:
                print(f"[kv] quota hit after {QUOTA['strikes']} strikes, stopping writes")
                return False
            return False


