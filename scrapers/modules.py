"""Standardized scrapers for the project."""
import logging
import re
import hashlib
from collections import Counter
from urllib.parse import urljoin, urlparse, quote_plus, parse_qsl
from bs4 import BeautifulSoup
from scrapers.base import BaseScraper
from cache.utils import resolve_cache

logger = logging.getLogger("scraper")

# Shared Regexes for modular scrapers
IMAGE_EXT = re.compile(r"\.(jpe?g|png|gif|webp|svg|bmp|ico|avif|heic)(\?|#|/|$)", re.I)
VIDEO_EXT = re.compile(r"\.(mp4|webm|ogg|ogv|mov|m4v|mkv|m3u8|mpd)(\?|#|/|$)", re.I)
_PLACEHOLDER_HINTS = re.compile(
    r"(placeholder|lazy|loading|blank|transparent|spacer|1x1|no[-_]?image|preload|"
    r"default[-_]?thumb|/static/img/load|/img/load|load-\dx\d|data:image/gif|"
    r"data:image/svg|pixel\.(?:gif|png)|spacer\.(?:gif|png))",
    re.I,
)
SHARED_IMAGE_RE = re.compile(
    r"(?:^|[/_\-])(logo|sprite|banner|share|sharing|"
    r"og[_-]?default|og[_-]?image|twitter[_-]?card|"
    r"default|noimage|no[_-]?image|dummy|"
    r"avatar|flag|icon|favicon|watermark|brand)(?:[/_\-.]|$)",
    re.I,
)
JUNK_TITLES = re.compile(
    r"^(link|links|watch|watch now|play|play now|view|view now|"
    r"download|download now|read more|more|click here|click|"
    r"open|open now|see more|show more|go|next|prev|previous|"
    r"video|photo|image|here|→|»|›|▶|►|•|\-|--)$",
    re.I,
)

class ScraperUtils:
    """Utility methods used across different scrapers."""
    @staticmethod
    def is_image_url(u):
        if not u: return False
        return bool(IMAGE_EXT.search(u.split("?")[0]))

    @staticmethod
    def is_video_url(u):
        if not u: return False
        low = u.lower().split("?")[0]
        if IMAGE_EXT.search(low): return False
        return bool(VIDEO_EXT.search(low))

    @staticmethod
    def looks_like_placeholder(u):
        return bool(u) and bool(_PLACEHOLDER_HINTS.search(u))

    @staticmethod
    def looks_shared(u):
        return bool(u) and bool(SHARED_IMAGE_RE.search(u))

    @staticmethod
    def clean_title(text):
        if not text: return None
        import html
        text = html.unescape(text)
        text = re.sub(r"\s+", " ", text).strip()
        if not text or JUNK_TITLES.match(text) or len(text) <= 2:
            return None
        return text

    @staticmethod
    def find_thumbnail(container, base, host=None):
        def _try(u):
            if not u: return None
            if ScraperUtils.is_video_url(u): return None
            if ScraperUtils.looks_like_placeholder(u) or ScraperUtils.looks_shared(u): return None
            return u

        for v in container.find_all("video"):
            for attr in ("poster", "data-poster", "data-video-poster"):
                hit = _try(urljoin(base, v.get(attr)))
                if hit: return hit

        for img in container.find_all("img"):
            for attr in ("data-src", "data-original", "data-lazy", "data-lazy-src",
                         "data-thumb", "data-thumbnail", "data-image", "data-cover",
                         "data-poster", "data-preview", "data-webp", "data-src-retina"):
                hit = _try(urljoin(base, img.get(attr)))
                if hit: return hit
            hit = _try(urljoin(base, img.get("src")))
            if hit: return hit
        return None

class OkRuScraper(BaseScraper):
    """Scraper for ok.ru videos."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.app_key = "CBAFJIICABABABABA"
        self.session_key = "-s-280i1-fBE732Y5lav2k7Z3hcFfpi.2-Yl2272eEcH13hc"

    def resolve_video_url(self, html, detail_url):
        vid_re = re.compile(r"generate_mp4\s*\(\s*['\"][^'\"]+['\"]\s*,\s*['\"][^'\"]+['\"]\s*,\s*['\"]?(\d{8,})['\"]?", re.I)
        m = vid_re.search(html or "")
        if not m:
            m = re.search(r"generate_mp4\s*\([^)]*?(\d{10,})[^)]*\)", html or "", re.I)
        if not m:
            return []

        vid = m.group(1)
        tags = ("url_ultrahd", "url_quadhd", "url_fullhd", "url_high", "url_medium", "url_low", "url_mobile", "url_tiny")
        api = (
            "https://api.ok.ru/fb.do"
            f"?application_key={self.app_key}"
            f"&fields={quote_plus(','.join([f'video.{t}' for t in tags]))}"
            f"&method=video.get&session_key={self.session_key}&vids={vid}"
        )

        try:
            # BaseScraper.fetch returns (html, final_url)
            res = self.fetch(api, referer=detail_url or "https://www.bdsmhole.com/")
            html_res = res[0]
            found = []
            for tag in tags:
                for mm in re.finditer(rf"<{tag}>\s*(https?://[^<\s]+)\s*</{tag}>", html_res, re.I):
                    u = mm.group(1).replace("&amp;", "&").strip()
                    if u and not ScraperUtils.is_image_url(u):
                        found.append({"src": u, "type": "mp4"})
                if found: break
            return [found[0]] if found else []
        except Exception as e:
            logger.error(f"OkRu API error: {e}")
            return []

class SuperpornScraper(BaseScraper):
    """Scraper for superporn.com."""
    def scrape_categories(self, url, max_items=200, page_num=None):
        soup, base = self.get_soup(url)
        host = urlparse(base).netloc
        out, seen = [], set()
        _COUNT_TAIL = re.compile(r"([\d][\d,\.]*)\s*(?:videos?|vids?|clips?)\s*$", re.I)

        for a in soup.find_all("a", href=True):
            txt = a.get_text(" ", strip=True)
            m = _COUNT_TAIL.search(txt)
            if not m: continue
            link = urljoin(base, a["href"].split("#")[0])
            if urlparse(link).netloc != host: continue
            key = link.split("?")[0].rstrip("/")
            if key in seen: continue
            img = a.find("img")
            name = ScraperUtils.clean_title(txt[:m.start()].strip()) or \
                   ScraperUtils.clean_title(img.get("alt") if img else None) or \
                   ScraperUtils.clean_title(urlparse(link).path.split("/")[-1])
            if not name: continue
            seen.add(key)
            out.append({
                "name": name, "link": link,
                "thumbnail": ScraperUtils.find_thumbnail(a, base),
                "video_count": int(m.group(1).replace(",", "")) if m.group(1).isdigit() else None,
                "uid": hashlib.md5(link.encode("utf-8")).hexdigest()[:12],
            })
        return {"page": base, "categories": out[:max_items], "count": len(out[:max_items])}

    def scrape_pornstars(self, url, max_items=200, page_num=None):
        soup, base = self.get_soup(url)
        host = urlparse(base).netloc
        out, seen = [], set()
        _SP_STAR_PATH = re.compile(r"^/pornstar/([^/?#]+)/?$", re.I)
        _COUNT_TAIL = re.compile(r"([\d][\d,\.]*)\s*(?:videos?|vids?|clips?)\s*$", re.I)

        for a in soup.find_all("a", href=True):
            link = urljoin(base, a["href"].split("#")[0])
            if urlparse(link).netloc != host or not _SP_STAR_PATH.match(urlparse(link).path or ""):
                continue
            key = link.split("?")[0].rstrip("/")
            if key in seen: continue
            txt = a.get_text(" ", strip=True)
            m = _COUNT_TAIL.search(txt)
            img = a.find("img")
            name = ScraperUtils.clean_title((txt[:m.start()] if m else txt).strip()) or \
                   ScraperUtils.clean_title(img.get("alt") if img else None) or \
                   ScraperUtils.clean_title(urlparse(link).path.split("/")[-1])
            if not name: continue
            seen.add(key)
            out.append({
                "name": name, "link": link,
                "thumbnail": ScraperUtils.find_thumbnail(a, base),
                "video_count": int(m.group(1).replace(",", "")) if m and m.group(1).isdigit() else None,
                "uid": hashlib.md5(link.encode("utf-8")).hexdigest()[:12],
            })
        return {"page": base, "models": out[:max_items], "count": len(out[:max_items])}

class GeneralScraper(BaseScraper):
    """Generic scraper for shared logic."""
    def scrape_page(self, url, max_items=80, page_num=None):
        soup, base = self.get_soup(url)
        base_host = urlparse(base).netloc
        items = []
        seen_links = set()

        for a in soup.find_all("a", href=True):
            href = a.get("href", "").strip()
            if not href or href.startswith(("#", "javascript:")): continue
            full = urljoin(base, href).split("#")[0]
            key = full.split("?")[0]
            if key in seen_links: continue
            seen_links.add(key)
            thumb = ScraperUtils.find_thumbnail(a, base, host=base_host)
            items.append({
                "title": ScraperUtils.clean_title(a.get_text(strip=True)),
                "thumbnail": thumb,
                "link": full,
                "page": base,
                "uid": hashlib.md5(full.encode("utf-8")).hexdigest()[:12],
            })
            if len(items) >= max_items: break
        return {"page": base, "items": items, "count": len(items)}

    def resolve_video(self, detail_url):
        # Migrating the logic from resolve_video_url in scraper.py
        soup, base = self.get_soup(detail_url)
        # ... (full implementation would go here)
        return {"detail_url": detail_url, "video": None}
