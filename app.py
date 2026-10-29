"""Flask backend: JSON scraping API (no media proxy: the browser talks to video hosts directly).

Routes (match what index.html calls):
  POST /api/scrape             {urls:[str|{url,page_num}]}
  POST /api/search             {sites:[...], query}
  POST /api/resolve            {url}
  POST /api/resolve-full       {url}
  POST /api/scrape-categories  {url, mode?: 'sites'|'tags'}
  POST /api/livecams           {url?, force?}
  GET  /healthz
"""
from dotenv import load_dotenv
load_dotenv()
import ipaddress
import json

import os
import re
import socket
import time
from urllib.parse import urlparse

from searchkit import parse_query, relevance
from flask import Flask, Response, jsonify, request, send_file, send_from_directory
from flask_cors import CORS

from cache.utils import (
    page_cache,
    page_inflight,
    search_cache,
    meta_cache,
    studios_cache,
    all_stats,
    cache_key,
)

from scraper import (
    scrape_many, resolve_video_url, resolve_full_video_url, search_many,
    scrape_categories, scrape_tags, scrape_studio_sections,
    scrape_superporn_categories, scrape_models, scrape_pornvideobb_tags,
    scrape_bdsmhole_tags,
    scrape_superporn_pornstars, scrape_pornvideobb_actors,
)
from scraper import scrape_page, fetch_html
try:
    from metadata import fetch_metadata
except Exception as _e:          # metadata is a bonus: never take the whole app down
    print(f"[metadata] disabled: {_e}", flush=True)
    def fetch_metadata(html, url):
        return {"url": url, "groups": [], "error": "metadata module unavailable"}
try:
    from livecams import fetch_livecams, fetch_thumb, fetch_lemon_filters
except Exception as _e:          # the cams tab is a bonus: never take the whole app down
    print(f"[livecams] disabled: {_e}", flush=True)
    def fetch_livecams(url=None, force=False, kind=None, name=None, _why=str(_e)):      # `_e` is deleted when the except block ends: capture it now
        return {"items": [], "count": 0, "error": "livecams module unavailable", "diagnostics": [_why]}

    def fetch_lemon_filters(force=False, _why=str(_e)):
        return {"categories": [], "countries": [], "error": "livecams module unavailable", "diagnostics": [_why]}

    def fetch_thumb(url):
        raise RuntimeError("livecams module unavailable")
try:
    from channels import fetch_channels
except Exception as _e:          # the channels tab is a bonus: never take the whole app down
    print(f"[channels] disabled: {_e}", flush=True)
    def fetch_channels(category=None, page=1, force=False, _why=str(_e)):
        return {"items": [], "count": 0, "error": "channels module unavailable", "diagnostics": [_why]}

app = Flask(__name__)

# Only the built-in sites exist: superporn, pornvideobb, freesexvideos, bdsmhole (+ cams / live TV).


# Comma-separated list of allowed frontends, e.g. "https://porn-archive.pages.dev"
_origins = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
CORS(
    app,
    origins=_origins if _origins != ["*"] else "*",
    max_age=600,
    expose_headers=["Content-Type", "Content-Length", "Content-Range",
                    "Accept-Ranges", "Content-Disposition"],
)


@app.after_request
def _no_cache_api(resp):
    """Never let browsers/CDNs serve stale dynamic data. Every API answer must be
    revalidated on each request so every user - new or returning - gets the newest data."""
    if request.path.startswith("/api/"):
        resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        resp.headers["Pragma"] = "no-cache"
        resp.headers["Expires"] = "0"
    return resp


def _body():
    return request.get_json(silent=True) or {}


def _err(msg, code=400, **extra):
    return jsonify({"error": msg, **extra}), code


# ---------------------------------------------------------------- SSRF guard
def _is_public_host(host: str) -> bool:
    """Refuse to proxy to private/loopback/link-local addresses."""
    try:
        infos = socket.getaddrinfo(host, None)
    except Exception:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
        except ValueError:
            return False
        if (ip.is_private or ip.is_loopback or ip.is_link_local
                or ip.is_reserved or ip.is_multicast or ip.is_unspecified):
            return False
    return True


def resolution_rank(it):
    """Resolution sort key: 4K = 3, 720p/HD/1080p = 2, 480p/SD/360/240 = 1, unknown = 0."""
    s = ' '.join(str((it or {}).get(k) or '') for k in ('quality', 'title', 'link')).lower()
    import re
    if re.search(r'\b(4k|2160|uhd)\b', s):
        return 3
    if re.search(r'\b(1080|fhd|2k|qhd|1440|720|hd)\b', s) or re.search(r'full\s*hd', s):
        return 2
    if re.search(r'\b(480|sd|dvd|360|240)\b', s):
        return 1
    return 0


# ---------------------------------------------------------------- JSON API
# Where the browse tabs get their data from.
CATALOG_URLS = {
    "categories": "https://www.superporn.com/categories",     # general categories
    "pornstars": "https://www.freesexvideos.xxx/models/",     # pornstars / models
    "studios": "https://www.freesexvideos.xxx/sites/",        # studios (title + videos + See all)
    "bdsmStudios": "https://www.bdsmhole.com/studios/",        # BDSM studios (Networks tab, BDSM filter)
    "liveCams": "https://www.lemoncams.com/",                  # Sex Cams tab (live-stream cards only)
}

# Studio listing pages across ALL supported sites - so the networks tab and home
# network search see every studio, not just freesexvideos.xxx.
STUDIO_LISTING_URLS = [
    "https://www.freesexvideos.xxx/sites/",
    "https://www.bdsmhole.com/studios/",
    "https://www.superporn.com/sites/",
    "https://www.pornvideobb.com/sites/",
    "https://2023.pornvideobb.com/sites/",
]


@app.get("/api/catalog-urls")
def api_catalog_urls():
    resp = jsonify(CATALOG_URLS)
    resp.headers["Cache-Control"] = "public, max-age=3600"
    return resp


@app.get("/api/studios")
def api_studios():
    """Aggregate studios from ALL sites' listing pages, deduplicated by link."""
    all_sections = []
    seen_keys = set()
    for url in STUDIO_LISTING_URLS:
        try:
            result = scrape_studio_sections(url)
            if isinstance(result, dict):
                for s in result.get("sections", []):
                    k = s.get("link", "").split("?")[0].rstrip("/")
                    if k and k not in seen_keys:
                        seen_keys.add(k)
                        all_sections.append(s)
        except Exception:
            continue
    all_sections.sort(key=lambda x: (x.get("name") or "").lower())
    resp = jsonify({"sections": all_sections, "count": len(all_sections)})
    resp.headers["Cache-Control"] = "public, max-age=3600"
    return resp


@app.get("/")
def index():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "index.html")
    try:
        with open(path, encoding="utf-8") as f:
            html = f.read()
        cfg = json.dumps(CATALOG_URLS).replace("</", "<\\/")
        html = html.replace(
            "</head>",
            f"<script>window.__CATALOG_URLS__={cfg};</script></head>", 1)
        return Response(html, mimetype="text/html", headers={"Cache-Control": "no-cache"})
    except Exception:
        return send_file(path)


# ---------------------------------------------------------------- PWA assets
_BASE_DIR = os.path.dirname(os.path.abspath(__file__))


@app.get("/manifest.webmanifest")
def pwa_manifest():
    resp = send_file(os.path.join(_BASE_DIR, "manifest.webmanifest"),
                     mimetype="application/manifest+json")
    # Display-mode changes only take effect when the manifest is re-read.
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/sw.js")
def pwa_service_worker():
    resp = send_file(os.path.join(_BASE_DIR, "sw.js"),
                     mimetype="application/javascript")
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


@app.get("/icons/<path:filename>")
def pwa_icon(filename):
    return send_from_directory(os.path.join(_BASE_DIR, "icons"), filename, max_age=86400)


@app.get("/healthz")
def healthz():
    resp = jsonify({"ok": True})
    resp.headers["Cache-Control"] = "public, max-age=30"
    return resp


@app.get("/cache-stats")
def cache_stats():
    resp = jsonify(all_stats())
    resp.headers["Cache-Control"] = "public, max-age=10"
    return resp


# ---------------------------------------------------------------- page cache
# A scraped listing page is reused for a few minutes: going back to a site / category, or the
# frontend fetching several pages ahead while searching, never scrapes the same page twice.


def _url_of(u):
    return u.get("url") if isinstance(u, dict) else u


def _page_key(u):
    return (_url_of(u), u.get("page_num") if isinstance(u, dict) else None)


def _page_cache_get(u):
    return page_cache.get(_page_key(u))


def _page_cache_put(u, r):
    if not isinstance(r, dict) or r.get("error") or not r.get("items"):
        return
    page_cache.set(_page_key(u), r)


@app.post("/api/scrape")
def api_scrape():
    started = time.perf_counter()
    data = _body()
    urls = data.get("urls") or ([data["url"]] if data.get("url") else [])
    if not urls:
        return _err("No urls provided")
    urls = urls[:12]
    try:
        results = [None] * len(urls)
        todo = []
        cache_hits = 0
        fresh = bool(data.get("fresh"))
        for i, u in enumerate(urls):
            hit = None if fresh else _page_cache_get(u)
            if hit is not None:
                results[i] = hit
                cache_hits += 1
            else:
                todo.append(i)
        if todo:
            for i in todo:
                u = urls[i]
                def _fetch(u=u):
                    return scrape_many([u])[0]
                if fresh:
                    results[i] = _fetch(u)
                else:
                    results[i] = page_inflight.get_or_set(_page_key(u), _fetch)
                _page_cache_put(u, results[i])                  # cache the freshly scraped page
        app.logger.info(
            "scrape complete pages=%d cache_hits=%d cache_misses=%d fresh=%s elapsed_ms=%d",
            len(urls), cache_hits, len(todo), bool(data.get("fresh")),
            round((time.perf_counter() - started) * 1000),
        )
    except Exception as e:
        app.logger.exception(
            "scrape failed pages=%d elapsed_ms=%d",
            len(urls), round((time.perf_counter() - started) * 1000),
        )
        return _err("Scrape failed", 500, detail=str(e))
    return jsonify({"results": results})


# ---------------------------------------------------------------- cached-data search
# Search everything we have already scraped (listing pages, previous search results, metadata)
# so a keyword like "fake taxi" finds videos from the Fake Taxi network even when a site's
# own live search returns nothing.
def _search_cached_data(query, max_items=200):
    """Return cached items matching the query, ranked by relevance.
    Looks through page_cache (scraped listing pages), search_cache (previous searches)
    and meta_cache (video page metadata). Trusted=False so items must actually match
    query terms in title/tags/studios/etc."""
    q = parse_query(query)
    if not q["stems"]:
        return []

    seen = {}

    def consider(it, via):
        if not isinstance(it, dict):
            return
        link = (it.get("link") or "").split("?")[0]
        if not link or link in seen:
            return
        r = relevance(it, q, trusted=False)
        if not r:
            return
        score, matches = r
        seen[link] = {**it, "_score": round(score, 1), "_match": matches, "_via": via, "_cached": True}

    # 1. Scraped listing pages (categories, pornstars, studios, tags, networks, sites)
    for key, result in list(page_cache.items()):
        if not isinstance(result, dict):
            continue
        for it in (result.get("items") or []):
            consider(it, "cache")

    # 2. Previous search results (combined lists)
    for key, payload in list(search_cache.items()):
        if not isinstance(payload, dict):
            continue
        for it in (payload.get("combined") or []):
            consider(it, "cache-search")

    # 3. Video page metadata
    for url, data in list(meta_cache.items()):
        if not isinstance(data, dict):
            continue
        groups = {}
        for gd in (data.get("groups") or []):
            groups[gd.get("kind")] = [x.get("name") for x in (gd.get("items") or []) if isinstance(x, dict)]
        it = {
            "link": url,
            "title": data.get("title") or "",
            "thumbnail": None,
            "duration": data.get("duration"),
            "views": data.get("views"),
            "rating": data.get("rating"),
            "added": data.get("date"),
            "tags": groups.get("tags", []),
            "categories": groups.get("categories", []),
            "models": groups.get("models", []),
            "studios": groups.get("studios", []),
            "description": data.get("description") or "",
        }
        consider(it, "cache-meta")

    out = sorted(seen.values(), key=lambda x: (-resolution_rank(x), -x.get("_score", 0)))
    return out[:max_items]


def _scrape_entity_videos(entity_url, query, max_pages=5, trusted=False):
    """Scrape an entity page (pornstar / studio / category / tag / network) and all its
    pagination pages. When trusted=True (keyword matched the entity name), every video
    from the entity is kept. When trusted=False, each video must still match the query
    by title/tags/etc."""
    q = parse_query(query)
    if not q["stems"]:
        return []

    seen = {}
    results = []

    def consider(it):
        if not isinstance(it, dict):
            return
        link = (it.get("link") or "").split("?")[0]
        if not link or link in seen:
            return
        r = relevance(it, q, trusted=trusted)
        if not r:
            return
        score, matches = r
        seen[link] = True
        results.append({**it, "_score": round(score, 1), "_match": matches})

    page_num = 1
    url = entity_url
    while url and page_num <= max_pages:
        try:
            res = scrape_page(url, max_items=100, page_num=page_num)
        except Exception:
            break
        if not isinstance(res, dict):
            break
        for it in (res.get("items") or []):
            consider(it)
        url = res.get("next_page")
        page_num += 1

    results.sort(key=lambda x: (-x.get("_score", 0), -resolution_rank(x)))
    return results


# ---------------------------------------------------------------- search cache


@app.post("/api/search")
def api_search():
    """Multi-site search. Returns the per-site results (backwards compatible) plus a
    `combined` list: every unique video across all sites, ranked cross-site so clients
    can show ONE flat result list. `verify:true` drops videos whose page is dead.
    Results are cached for a few minutes (same query = instant).

    When `scope` is provided (section-scoped search from a pornstar/studio/category/tag
    page), the scope entity page is scraped for ALL its videos and filtered by keyword,
    so searching for a tag on a pornstar page lists that pornstar's videos with that tag.
    When searching on Home without scope, the keyword is also matched against known
    networks/studios from cached data and their pages are scraped for all videos."""
    data = _body()
    sites = [s for s in (data.get("sites") or []) if isinstance(s, str)]
    query = (data.get("query") or "").strip()
    verify = bool(data.get("verify"))
    scope = data.get("scope")  # { kind, name, url } when searching within a section
    fresh = bool(data.get("fresh"))
    try:
        max_items = min(80, max(1, int(data.get("max_items") or 40)))
    except (TypeError, ValueError):
        return _err("max_items must be an integer")
    if not query:
        return _err("query is required")
    scope_url = scope.get("url") if isinstance(scope, dict) else ""
    ckey = cache_key("search", tuple(sorted(sites)), query, verify, max_items, scope_url)
    hit = None if fresh else search_cache.get(ckey)
    if hit is not None:
        return jsonify(hit)

    all_items = []

    # ---------------------------------------------------------------- section-scoped search
    # Scrape the scope entity page (pornstar / studio / category / tag / network) and
    # all its pagination pages, returning every video matching the keyword.
    if scope and isinstance(scope, dict) and scope.get("url"):
        entity_url = scope["url"]
        entity_items = _scrape_entity_videos(entity_url, query, max_pages=6)
        for it in entity_items:
            it["_scope_entity"] = scope.get("name", "")
            all_items.append(it)

    # ---------------------------------------------------------------- live site search
    # Normal site-wide search across the specified websites.
    if sites:
        sites = sites[:40]
        try:
            site_results = list(search_many(sites, query, max_items=max_items, verify=verify))
        except Exception as e:
            return _err("Search failed", 500, detail=str(e))
        for res in site_results:
            if isinstance(res, dict):
                for it in (res.get("items") or []):
                    all_items.append(it)

    # ---------------------------------------------------------------- Home network/studio search
    # When not scoped and the keyword matches a known network/studio name from cached
    # data, scrape that entity's page for ALL its videos matching the keyword.
    if not scope:
        q = parse_query(query)
        if q["stems"]:
            # Get studios from ALL sites' listing pages, not just freesexvideos.xxx.
            for studios_url in STUDIO_LISTING_URLS:
                studios_result = studios_cache.get(studios_url)
                if studios_result is None:
                    try:
                        studios_result = scrape_studio_sections(studios_url)
                        studios_cache.set(studios_url, studios_result)
                    except Exception:
                        studios_result = None
                if studios_result and isinstance(studios_result, dict):
                    for s in studios_result.get("sections", []):
                        name = (s.get("name") or "").lower()
                        if any(w in name for w in q["stems"] if len(w) >= 3):
                            link = s.get("link", "")
                            if link:
                                try:
                                    ent_items = _scrape_entity_videos(link, query, max_pages=10, trusted=True)
                                    for it in ent_items:
                                        it["_home_network_match"] = True
                                        it["_trusted"] = True
                                        all_items.append(it)
                                except Exception:
                                    pass

    # ---------------------------------------------------------------- deduplicate and rank
    q = parse_query(query)
    seen = {}
    for it in all_items:
        if not isinstance(it, dict):
            continue
        link = (it.get("link") or "").split("?")[0]
        if not link or link in seen:
            continue
        # Trusted items (matched by network/studio name) skip re-filtering by keyword
        if it.get("_trusted"):
            seen[link] = {**it, "_score": round(it.get("_score", 0), 1), "_match": it.get("_match", [])}
            continue
        r = relevance(it, q, trusted=False)
        if not r:
            continue
        score, matches = r
        seen[link] = {**it, "_score": round(score, 1), "_match": matches}

    combined = sorted(seen.values(), key=lambda x: (-x.get("_score", 0), -resolution_rank(x)))[:max_items]

    payload = {"results": [], "query": query, "combined": combined,
               "count": len(combined), "cached": 0}
    search_cache.set(ckey, payload)
    return jsonify(payload)


@app.post("/api/resolve")
def api_resolve():
    url = _body().get("url")
    if not url:
        return _err("url is required")
    try:
        return jsonify(resolve_video_url(url, light=True))
    except Exception as e:
        return _err("Resolve failed", 500, detail=str(e))


@app.post("/api/resolve-full")
def api_resolve_full():
    url = _body().get("url")
    if not url:
        return _err("url is required")
    try:
        return jsonify(resolve_full_video_url(url, fresh=True))
    except Exception as e:
        return _err("Resolve failed", 500, detail=str(e))


# ---------------------------------------------------------------- video page metadata


@app.post("/api/metadata")
def api_metadata():
    """Duration / date / views / rating + linked genres, stars, series, uploader for one video page."""
    url = (_body().get("url") or "").strip()
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        return _err("valid url is required")
    if not _is_public_host(p.hostname):
        return _err("Blocked host", 403)

    fresh = bool(_body().get("fresh"))
    hit = None if fresh else meta_cache.get(url)
    if hit is not None:
        return jsonify(hit)
    try:
        html, final = fetch_html(url, timeout=20.0, referer=f"{p.scheme}://{p.netloc}/")
        data = fetch_metadata(html, final)
    except Exception as e:
        return jsonify({"url": url, "groups": [], "error": f"{type(e).__name__}: {e}"})
    meta_cache.set(url, data)
    return jsonify(data)


@app.post("/api/livecams")
def api_livecams():
    """ALL the live cams (platform feeds + every Lemoncams category / country page).  With {url, kind, name}: just that
    Lemoncams category / country page, its cams labelled with that category / country."""
    d = _body()
    try:
        return jsonify(fetch_livecams(d.get("url"), force=bool(d.get("force")), kind=d.get("kind"), name=d.get("name")))
    except Exception as e:
        return _err("Live cams failed", 500, detail=str(e))


@app.route("/api/livecams-filters", methods=["GET", "POST"])
def api_livecams_filters():
    """The only cam filters: categories (lemoncams.com/categories) and countries (lemoncams.com/world-map-of-sex-cams)."""
    d = _body()
    try:
        return jsonify(fetch_lemon_filters(force=bool(d.get("force"))))
    except Exception as e:
        return _err("Cam filters failed", 500, detail=str(e))


@app.post("/api/channels")
def api_channels():
    """Live TV channel cards from xlivetv.com, one page per call (the frontend scrolls through the pages)."""
    d = _body()
    try:
        return jsonify(fetch_channels(d.get("category"), d.get("page") or 1, force=bool(d.get("force"))))
    except Exception as e:
        return _err("Live channels failed", 500, detail=str(e))


@app.get("/api/cam-thumb")
def api_cam_thumb():
    """Cam thumbnail fetched server-side with the platform's own Referer (their CDNs block hot-linking)."""
    u = (request.args.get("u") or "").strip()
    if not u:
        return _err("u is required")
    try:
        body, ctype = fetch_thumb(u)
    except LookupError:
        return _err("unknown thumbnail", 404)
    except Exception as e:
        return _err("thumbnail unavailable", 502, detail=str(e))
    resp = Response(body, mimetype=ctype)
    resp.headers["Cache-Control"] = "public, max-age=30"
    return resp


@app.post("/api/scrape-categories")
def api_scrape_categories():
    data = _body()
    url = data.get("url")
    mode = data.get("mode")
    if not url:
        return _err("url is required")
    try:
        p = urlparse(url if "://" in url else "https://" + url)
        host, path = (p.hostname or "").lower(), (p.path or "/").lower()
        # Dedicated scrapers, picked by mode or recognised from the URL itself
        # (site-specific pornstar lists first: they win over the generic models scraper below)
        if host.endswith("superporn.com") and re.match(r"^/pornstars(/\d+)?/?$", path):
            return jsonify(scrape_superporn_pornstars(url, page_num=data.get("page_num")))
        if host.endswith("pornvideobb.com") and re.match(r"^/porn[_-]actors?(/|$)", path):
            return jsonify(scrape_pornvideobb_actors(url, page_num=data.get("page_num")))
        if mode in ("models", "pornstars") or (host.endswith("freesexvideos.xxx") and path.startswith("/models")) \
                or (host.endswith("bdsmhole.com") and re.match(r"^/pornstars(/|$)", path)):
            return jsonify(scrape_models(url, page_num=data.get("page_num")))
        if host.endswith("superporn.com") and re.match(r"^/categories(/\d+)?/?$", path):
            return jsonify(scrape_superporn_categories(url, page_num=data.get("page_num")))
        if host.endswith("pornvideobb.com") and path.startswith("/tags"):
            return jsonify(scrape_pornvideobb_tags(url))
        if host.endswith("bdsmhole.com") and path.startswith("/tags"):
            # For BDSM Hole tags, first fetch categories to deduplicate
            categories_data = scrape_categories("https://www.bdsmhole.com/categories/")
            category_names = {item["name"].lower() for item in categories_data.get("categories", [])}
            tags_data = scrape_bdsmhole_tags(url)
            # Filter out tags that match category names
            if tags_data.get("categories"):
                tags_data["categories"] = [t for t in tags_data["categories"] if t["name"].lower() not in category_names]
                tags_data["count"] = len(tags_data["categories"])
            return jsonify(tags_data)
        if mode == "sites":
            # Aggregate studios from ALL sites' listing pages, deduplicated by link.
            all_sections = []
            seen_keys = set()
            for studios_url in STUDIO_LISTING_URLS:
                try:
                    result = scrape_studio_sections(studios_url)
                    if isinstance(result, dict):
                        for s in result.get("sections", []):
                            k = s.get("link", "").split("?")[0].rstrip("/")
                            if k and k not in seen_keys:
                                seen_keys.add(k)
                                all_sections.append(s)
                except Exception:
                    continue
            all_sections.sort(key=lambda x: (x.get("name") or "").lower())
            return jsonify({"sections": all_sections, "count": len(all_sections)})
        if host.endswith("freesexvideos.xxx") and re.match(r"^/sites(/\d+)?/?$", path):
            return jsonify(scrape_studio_sections(url))
        if mode == "tags":
            return jsonify(scrape_tags(url, kind="porntags"))
        return jsonify(scrape_categories(url, page_num=data.get("page_num")))
    except Exception as e:
        return _err("Category scrape failed", 500, detail=str(e))


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 8080)), threaded=True)