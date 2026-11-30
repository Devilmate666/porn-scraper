"""Live TV channels from klubnichka.live (replaces the old xlivetv.com source). Python twin of channels.ts.

klubnichka.live lists EVERY channel on one page; each channel page only embeds a player iframe (/iframes/<slug>.php):
    /            <a href="/<slug>"><img src="/images/<slug>.png" alt="Name"> Name</a>   (TV channels, "Fap TV" channels, themed streams)
    /<slug>      one channel

fetch_channels(category=None, page=1, force=False) -> {items, page, next_page, total_pages, categories, diagnostics}
Same shape the Worker and the page always used. Every item: title (ENGLISH), title_original (the Russian name, when it was translated),
link, slug, thumbnail, thumbnails[], description, categories[{name, slug}], provider.
Russian channel names are translated to English by translate_ru(): known words are translated, anything else is transliterated.
Playback (finding + proxying the HLS stream) is done by the Worker (channels.ts); this module only builds the channel list.
"""
import re
import time
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup

BASE = "https://klubnichka.live/"
HOST = "klubnichka.live"
PROVIDER = "klubnichka"
_NON_CHANNEL = {"images", "iframes", "assets", "css", "js", "static", "cdn-cgi", "favicon.ico", "robots.txt", "sitemap",
                "sitemap.xml", "feed.xml", "contact", "contacts", "terms", "privacy", "dmca", "about", "search", "click"}
_CAT_RX = re.compile(r"^[a-z0-9][a-z0-9\-]{0,60}$")
_LAZY = ("data-src", "data-original", "data-lazy-src", "data-lazy")

GROUPS = [("tv", "TV Channels"), ("fap-tv", "Fap TV"), ("themed", "Themed")]
_THEMED = {"big-tits", "big-ass", "big-dick", "milf", "interracial", "russian", "asian", "latina", "lesbian", "blonde", "brunette",
           "pornstars", "anal", "hardcore", "gangbang", "rough", "cuckolds", "blowjob", "pov", "threesome", "fetish"}

# Used only when the site cannot be read (blocked / down): the channels it listed when this was written.
_FALLBACK = [
    ("dorcel-tv", "Dorcel TV"), ("hustler-hd", "Hustler HD"), ("private-tv", "Private TV"), ("brazzers-tv-europe", "Brazzers TV Europe"),
    ("babes-tv", "Babes TV"), ("superone-hd", "SuperOne HD"), ("xxl", "XXL"), ("playboy-tv", "Playboy TV"), ("penthouse-reality-tv", "Penthouse Reality TV"),
    ("penthouse-gold", "Penthouse Gold"), ("erox-hd", "Erox HD"), ("eroxxx-hd", "Eroxxx HD"), ("blue-hustler", "Blue Hustler"), ("shalun-tv", "Шалун ТВ"),
    ("oh-ah-hd", "ОХ-АХ HD"), ("kinoxxx", "KinoXXX"), ("ru-night", "RU Night"), ("barely-legal-tv", "Barely Legal TV"), ("cineman-exexex", "CineMan ExExEx"),
    ("cineman-exexex-two", "CineMan ExExEx TWO"), ("red-lips", "Red Lips"), ("vivid-red-hd", "Vivid Red HD"), ("extasy-hd", "Extasy HD"),
    ("redlight-hd", "Redlight HD"), ("pinko-tv", "PinkO TV"), ("reality-kings-tv", "Reality Kings TV"), ("xy-max", "XY Max"), ("xy-mix", "XY Mix"),
    ("xy-plus", "XY Plus"), ("kino-18-int", "Кино 18+ International"), ("fap-tv-2", "Fap TV 2"), ("fap-tv-3", "Fap TV 3"), ("fap-tv-4", "Fap TV 4"),
    ("fap-tv-anal", "Fap TV Anal"), ("fap-tv-bbw", "Fap TV BBW"), ("fap-tv-compilation", "Fap TV Compilation"), ("fap-tv-lesbian", "Fap TV Lesbian"),
    ("fap-tv-parody", "Fap TV Parody"), ("fap-tv-teens", "Fap TV Teens"), ("big-tits", "Большие сиськи"), ("big-ass", "Большие жопы"),
    ("big-dick", "Большие члены"), ("milf", "Милфы"), ("interracial", "Межрассовое"), ("russian", "Русское порно"), ("asian", "Азиатки"),
    ("latina", "Латинки"), ("lesbian", "Лесби секс"), ("blonde", "Блондинки"), ("brunette", "Брюнетки"), ("pornstars", "Порнозвезды"), ("anal", "Анал"),
    ("hardcore", "Жесткое порно"), ("gangbang", "Групповуха"), ("rough", "Грубый секс"), ("cuckolds", "Куколды"), ("blowjob", "Минет"),
    ("pov", "От первого лица"), ("threesome", "Секс втроем"), ("fetish", "Фетиш"),
]

_PAGE_CACHE = {}
_PAGE_TTL = 300


# ----------------------------------------------------------------------------- Russian -> English channel names
# Same tables as translateRu() in channels.ts (keep the two in step). No external API: known words are translated, the rest is transliterated.
_CYR = re.compile(r"[\u0400-\u04FF]")
_TRANSLIT = {
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "yo", "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
    "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u", "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
    "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya", "і": "i", "ї": "yi", "є": "ye", "ґ": "g",
}
_RU_WORDS = {
    "тв": "TV", "телеканал": "TV Channel", "канал": "Channel", "каналы": "Channels", "кино": "Movies", "фильм": "Movie", "фильмы": "Movies", "сериалы": "Series",
    "ночь": "Night", "ночной": "Night", "ночная": "Night", "ночное": "Night", "ночные": "Night", "день": "Day", "утро": "Morning", "вечер": "Evening",
    "русский": "Russian", "русская": "Russian", "русское": "Russian", "русские": "Russian", "россия": "Russia", "украина": "Ukraine",
    "порно": "Porn", "секс": "Sex", "эротика": "Erotica", "эротический": "Erotic", "эротическое": "Erotic", "эротические": "Erotic", "страсть": "Passion", "любовь": "Love",
    "большие": "Big", "большая": "Big", "большой": "Big", "большое": "Big", "маленькие": "Small", "сиськи": "Tits", "грудь": "Breasts", "жопы": "Ass", "попки": "Butts", "члены": "Dicks",
    "милфы": "MILFs", "милфа": "MILF", "межрассовое": "Interracial", "азиатки": "Asian Girls", "латинки": "Latinas", "лесби": "Lesbian", "лесбиянки": "Lesbians",
    "блондинки": "Blondes", "брюнетки": "Brunettes", "рыжие": "Redheads", "порнозвезды": "Pornstars", "анал": "Anal", "жесткое": "Hardcore", "жесткий": "Hardcore",
    "групповуха": "Group Sex", "групповое": "Group", "грубый": "Rough", "грубое": "Rough", "куколды": "Cuckolds", "минет": "Blowjob", "фетиш": "Fetish",
    "втроем": "Threesome", "оргия": "Orgy", "оргии": "Orgies", "любительское": "Amateur", "любительский": "Amateur", "домашнее": "Homemade", "зрелые": "Mature",
    "красные": "Red", "красный": "Red", "губы": "Lips", "синий": "Blue", "золотой": "Gold", "золото": "Gold", "черный": "Black", "белый": "White", "новое": "New", "новинки": "New Releases",
    "лучшее": "Best", "хит": "Hit", "хиты": "Hits", "музыка": "Music", "мир": "World", "девушки": "Girls", "девочки": "Girls", "парни": "Guys", "мужчины": "Men", "женщины": "Women",
    "пара": "Couple", "пары": "Couples", "реалити": "Reality", "шоу": "Show", "клуб": "Club", "журнал": "Magazine", "ох": "Oh", "ах": "Ah", "ххх": "XXX", "хд": "HD",
    "и": "and", "для": "for", "на": "on", "в": "in", "с": "with", "от": "from", "первого": "First", "лица": "Person", "взрослых": "Adults", "взрослые": "Adults",
}
_RU_PHRASES = {"от первого лица": "POV", "секс втроем": "Threesome", "кино для взрослых": "Adult Movies"}


def _collapse(s):
    return re.sub(r"\s+", " ", s or "").strip()


def _norm(s):
    return s.lower().replace("ё", "е")


def _translit_word(w):
    out = "".join(_TRANSLIT.get(ch.lower(), ch) for ch in w)
    if not out:
        return out
    letters = re.sub(r"[^A-Za-z\u0400-\u04FF]", "", w)
    if len(letters) > 1 and letters == letters.upper():
        return out.upper()                                    # ШАЛУН -> SHALUN
    return out[0].upper() + out[1:] if w[0] != w[0].lower() else out   # Шалун -> Shalun


def _translate_token(tok):
    if not _CYR.search(tok):
        return tok
    m = re.match(r"^([^A-Za-z0-9\u0400-\u04FF]*)(.*?)([^A-Za-z0-9\u0400-\u04FF]*)$", tok, re.S)
    pre, core, post = (m.group(1), m.group(2), m.group(3)) if m else ("", tok, "")
    parts = re.split(r"([-–—_/])", core)                      # "ОХ-АХ" -> "Oh-Ah"
    body = "".join(p if not _CYR.search(p) else _RU_WORDS.get(_norm(p), _translit_word(p)) for p in parts)
    return pre + body + post


def translate_ru(name):
    """Russian channel name -> English. Names that are already English are returned unchanged."""
    t = _collapse(name)
    if not t or not _CYR.search(t):
        return t
    if _norm(t) in _RU_PHRASES:
        return _RU_PHRASES[_norm(t)]
    out = t
    for ru, en in _RU_PHRASES.items():                        # a known phrase inside a longer name
        i = _norm(out).find(ru)
        if i >= 0:
            before = out[i - 1] if i > 0 else " "
            after = out[i + len(ru)] if i + len(ru) < len(out) else " "
            if not _CYR.search(before) and not _CYR.search(after):
                out = out[:i] + en + out[i + len(ru):]
    return _collapse(" ".join(_translate_token(w) for w in out.split(" ")))


# ----------------------------------------------------------------------------- helpers
def _abs(base, u):
    u = (u or "").strip()
    if not u or u.startswith(("#", "javascript:", "mailto:", "tel:", "data:")):
        return None
    return urljoin(base, u).split("#")[0]


def _same_host(url):
    h = (urlparse(url).hostname or "").lower()
    return h == HOST or h.endswith("." + HOST)


def _segments(url):
    return [s for s in urlparse(url).path.split("/") if s]


def _channel_slug(url):
    """'https://klubnichka.live/dorcel-tv' -> 'dorcel-tv' (None for pages that are not channels)."""
    if not url or not _same_host(url):
        return None
    seg = _segments(url)
    if len(seg) == 1 and seg[0].lower() not in _NON_CHANNEL and "." not in seg[0] and _CAT_RX.match(seg[0].lower()):
        return seg[0].lower()
    return None


def _txt(el):
    return _collapse(el.get_text(" ", strip=True)) if el is not None else ""


def _pretty(slug):
    return " ".join(w.upper() if w in ("tv", "hd", "xxx") else w.capitalize() for w in slug.split("-"))


def _group_of(slug):
    return "themed" if slug in _THEMED else "fap-tv" if slug.startswith("fap-tv") else "tv"


def _to_item(slug, title, thumb):
    t = thumb or f"{BASE}images/{slug}.png"
    original = _collapse(title)
    english = translate_ru(original) or _pretty(slug)
    gslug = _group_of(slug)
    gname = dict(GROUPS)[gslug]
    return {"title": english, "title_original": original if original and original != english else None,
            "link": f"{BASE}{slug}", "slug": slug, "thumbnail": t, "thumbnails": [t], "description": None,
            "categories": [{"name": gname, "slug": gslug}], "provider": PROVIDER}


# ----------------------------------------------------------------------------- listing page
def parse_listing(html, base=BASE):
    """Channel list page -> (items, 1). Everything is on one page."""
    soup = BeautifulSoup(html, "lxml")
    for t in soup(["script", "style", "noscript"]):
        t.decompose()
    seen, items = set(), []
    for a in soup.select("a[href]"):
        slug = _channel_slug(_abs(base, a.get("href")))
        if not slug or slug in seen:
            continue
        img = a.find("img")
        if img is None and not _txt(a):
            continue
        # the picture's alt carries the full name; the link text can be shortened ("Кино 18+ Int.")
        title = _collapse((img.get("alt") or "") if img is not None else "") or _txt(a) or _collapse(a.get("title") or "")
        thumb = None
        if img is not None:
            for k in (*_LAZY, "src"):
                u = _abs(base, img.get(k))
                if u:
                    thumb = u
                    break
        seen.add(slug)
        items.append(_to_item(slug, title, thumb))
    return items, 1


# ----------------------------------------------------------------------------- public entry point
def fetch_channels(category=None, page=1, force=False):
    category = (category or "").strip().lower() or None
    if category and not _CAT_RX.match(category):
        return {"items": [], "count": 0, "error": "invalid category", "diagnostics": []}
    try:
        page = max(1, int(page or 1))
    except (TypeError, ValueError):
        page = 1
    if page > 1:                                              # everything is on ONE page: past it is the end of the list
        return {"page": page, "items": [], "count": 0, "next_page": None, "total_pages": 1, "category": category, "end": True, "diagnostics": []}
    hit = _PAGE_CACHE.get(category)
    if hit and not force and time.time() - hit[0] < _PAGE_TTL:
        return hit[1]

    diag, items = [], []
    try:
        from scraper import fetch_html            # the app's HTTP client (headers, DNS fallbacks, timeouts)
        html, final = fetch_html(BASE, timeout=20.0, referer=BASE)
        items, _ = parse_listing(html, final)
        diag.append(f"{BASE}: {len(items)} channels")
    except Exception as e:
        diag.append(f"{BASE}: {type(e).__name__}: {str(e)[:80]}")
    if len(items) < 5:                                        # site unreadable / layout changed: the built-in list keeps the page working
        have = {i["slug"] for i in items}
        items += [_to_item(s, n, None) for s, n in _FALLBACK if s not in have]
        diag.append(f"built-in list used ({len(items)} channels)")
    counts = {}
    for it in items:
        g = _group_of(it["slug"])
        counts[g] = counts.get(g, 0) + 1
    categories = [{"slug": s, "name": n, "count": counts[s]} for s, n in GROUPS if s in counts]
    if category:
        items = [it for it in items if _group_of(it["slug"]) == category]
    try:                                                      # let the thumbnail proxy serve these images with the right Referer
        import livecams as lc
        try:
            lc._ORIGIN_OF.setdefault(PROVIDER, BASE)
        except Exception:
            pass
        lc.register_thumb_urls([u for it in items for u in it["thumbnails"]], PROVIDER)
    except Exception:
        pass
    out = {"page": 1, "items": items, "count": len(items), "category": category, "total_pages": 1, "next_page": None,
           "categories": categories, "diagnostics": diag, "fetched_at": int(time.time())}
    if items:
        _PAGE_CACHE[category] = (time.time(), out)
    return out


# ============================================================================= playback (Python twin of the Worker's channels.ts)
# GET /api/live-stream?u=<channel page>   -> {hls, referer, iframe}   (resolve_channel_stream)
# GET /api/hls?u=<playlist|segment>&r=<player page>                 -> Referer-aware HLS proxy (fetch_hls)
# Used by the Flask backend (local run, packaged exe, tunnel mode). The Cloudflare Worker has its own copy of this logic.
import base64
import hashlib
import hmac
import json as _json
import os
from urllib.parse import quote, unquote

import httpx

_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
_STREAM_MEMO = {}
_BROWSER_MISS = {}                                # slug -> time of a real-browser lookup that found nothing (not repeated for a few minutes)
_STREAM_TTL = 30.0
_B36 = "0123456789abcdefghijklmnopqrstuvwxyz"


def is_channel_host(url):
    return _same_host(url or "")


def _secret():
    return os.environ.get("AUTH_SECRET") or os.environ.get("CLOUDFLARE_ACCOUNT_ID") or "klubnichka"


def ref_sig(ref, secret=None):
    """HMAC of a player-page address: lets /api/hls accept a Referer on ANOTHER domain (a player embedded from elsewhere) only when this backend found it."""
    return hmac.new((secret or _secret()).encode(), ref.encode(), hashlib.sha256).hexdigest()[:32]


def ref_allowed(ref, sig, secret=None):
    if not re.match(r"https?://", ref or "", re.I):
        return False
    if is_channel_host(ref):
        return True
    return bool(sig) and hmac.compare_digest(sig, ref_sig(ref, secret))


def _cdn_headers(ref):
    """what a browser sends to a stream CDN from the player page (some CDNs refuse requests that do not look like it)"""
    return {"User-Agent": _UA, "Accept": "*/*", "Accept-Language": "en-US,en;q=0.9", "Referer": ref, "Origin": _origin_of(ref),
            "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "cross-site"}


def _unescape_js(s):
    return (s.replace("\\/", "/").replace("\\u0026", "&").replace("\\u002f", "/").replace("\\u002F", "/").replace("&amp;", "&"))


_ACCEPT_DOC = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8"


def _session():
    """One client per stream lookup: cookies the channel page sets are sent with the player page, like a browser does."""
    return httpx.Client(follow_redirects=True, timeout=httpx.Timeout(12.0, connect=8.0))


def _http_get(url, timeout=15.0, referer=BASE, max_bytes=2_000_000, client=None, navigate=False):
    """Small text GET with browser-like headers -> (text, final_url). Raises RuntimeError("HTTP 403 [server] body") on refusals / bot challenges.
    navigate=True adds what a browser sends when it loads a player into an iframe of the site. referer=None sends none."""
    headers = {"User-Agent": _UA, "Accept": _ACCEPT_DOC if navigate else "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9"}
    if referer:
        headers["Referer"] = referer
    if navigate:
        headers.update({"Upgrade-Insecure-Requests": "1", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin"})
    own = client is None
    c = client or httpx.Client(follow_redirects=True, timeout=httpx.Timeout(timeout, connect=min(10.0, timeout)))
    try:
        r = c.get(url, headers=headers, timeout=timeout)
        if r.status_code >= 400:
            who = " ".join(x for x in (r.headers.get("server"), r.headers.get("cf-mitigated")) if x)
            body = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", re.sub(r"(?is)<(script|style).*?</\1>", " ", r.text or ""))).strip()[:140]
            raise RuntimeError(f"HTTP {r.status_code}" + (f" [{who}]" if who else "") + (f" {body}" if body else ""))
        text = r.text[:max_bytes]
        if len(text) < 20000 and re.search(r"just a moment|cf-chl|attention required", text[:3000], re.I):
            raise RuntimeError("bot challenge")
        return text, str(r.url)
    finally:
        if own:
            c.close()


def _get_player(client, url, parent, page, trace):
    """a player page only answers a request that looks like the site's own iframe load (`parent` = the page embedding it, `page` = the channel page):
    tried in turn, what the site said goes to the trace"""
    last = None
    short = re.sub(r"^https?://[^/]+", "", url)
    tries = [(parent, True, "iframe request + Referer + cookie")]
    if parent != page:
        tries.append((page, True, "iframe request, Referer = channel page"))
    tries += [(None, True, "iframe request, no Referer"), (BASE, False, "plain request, Referer = site")]
    for ref, nav, label in tries:
        try:
            out = _http_get(url, 10.0, ref, client=client, navigate=nav)
            trace(f"player ok {short} ({label})")
            return out
        except Exception as e:
            last = e
            trace(f"player {short} ({label}): {str(e)[:170]}")
    raise last


def _browser_resolve(page_url, trace):
    """Last resort (optional): load the channel in a real headless Chromium and note the first .m3u8 request it makes.
    Needs:  pip install playwright   and   playwright install chromium     (off with CHANNELS_BROWSER=off)"""
    if os.environ.get("CHANNELS_BROWSER", "on").lower() == "off":
        return None
    try:
        from playwright.sync_api import sync_playwright
    except Exception:
        trace("real-browser fallback not installed (pip install playwright; playwright install chromium)")
        return None
    found = {}
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                page = browser.new_context(user_agent=_UA, locale="en-US").new_page()

                def on_request(req):
                    if ".m3u8" in req.url.lower() and "hls" not in found:
                        try:
                            found["referer"] = req.frame.url
                        except Exception:
                            found["referer"] = page_url
                        found["hls"] = req.url

                page.on("request", on_request)
                page.goto(page_url, wait_until="domcontentloaded", timeout=25000)
                for i in range(26):                           # up to ~13 s for the player to ask for its playlist
                    if "hls" in found:
                        break
                    if i == 8:
                        try:
                            page.mouse.click(400, 300)        # some players wait for a click
                        except Exception:
                            pass
                    page.wait_for_timeout(500)
            finally:
                browser.close()
    except Exception as e:
        trace(f"real-browser fallback failed: {str(e)[:100]}")
        return None
    if found.get("hls"):
        trace(f"real browser saw the playlist: {found['hls']}")
        return found
    trace("real browser did not see a playlist")
    return None


def unpack_packer(src):
    """Dean Edwards 'p,a,c,k,e,d' packer: eval(function(p,a,c,k,e,d){...}('payload',radix,count,'w1|w2|...'.split('|'),0,{}))"""
    out = []
    rx = re.compile(r"\}\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)")
    for m in rx.finditer(src or ""):
        try:
            payload = m.group(1).replace("\\'", "'").replace("\\\\", "\\")
            radix = max(2, int(m.group(2)) or 62)
            count = int(m.group(3)) or 0
            words = m.group(4).split("|")

            def base(n, radix=radix):
                head = "" if n < radix else base(n // radix, radix)
                d = n % radix
                return head + (chr(d + 29) if d > 35 else _B36[d])

            table = {}
            for i in range(min(count, len(words)) - 1, -1, -1):
                table[base(i)] = words[i] or base(i)
            out.append(re.sub(r"\b\w+\b", lambda w: table.get(w.group(0), w.group(0)), payload))
        except Exception:
            pass                                              # not a packed script
    return out


def _variants(text):
    """The text itself plus every readable form hidden inside it (packed JS, unescape('%68...'), '\\x68\\x74...' strings)."""
    out = [text]
    out += unpack_packer(text)
    for m in re.finditer(r"""(?:unescape|decodeURIComponent)\(\s*["']([^"']{12,})["']\s*\)""", text):
        try:
            out.append(unquote(m.group(1)))
        except Exception:
            pass
    for m in re.finditer(r"""["']((?:\\x[0-9a-f]{2}){6,})["']""", text, re.I):
        out.append(re.sub(r"\\x([0-9a-f]{2})", lambda h: chr(int(h.group(1), 16)), m.group(1), flags=re.I))
    return out


def find_hls_urls(text, base):
    """Every plausible .m3u8 address in a piece of html / js (plain, escaped, relative, packed, or hidden in atob('...'))."""
    out = []

    def add(u):
        a = _abs(base, re.sub(r"^[\"'`]+|[\"'`]+$", "", (u or "")))
        if not a or not re.search(r"\.m3u8", a, re.I) or a in out:
            return
        if re.search(r"[+\s]|%2b|%20", a, re.I):                       # JS string concatenation such as '/player/'+t+'.m3u8', not a real address
            return
        try:
            if re.search(r"://|%3a%2f%2f|%22", urlparse(a).path, re.I):      # an address glued onto another one
                return
        except Exception:
            return
        out.append(a)

    def scan(src):
        t = _unescape_js(src)
        for m in re.finditer(r"""(?:https?:)?//[^\s"'`<>()\\]+?\.m3u8(?:\?[^\s"'`<>()\\]*)?""", t, re.I):
            add(m.group(0))
        for m in re.finditer(r"""["'`]((?:\.{0,2}/)?[^"'`\s<>]+\.m3u8[^"'`\s<>]*)["'`]""", t, re.I):
            add(m.group(1))

    for v in reversed(_variants(text or "")):                 # decoded forms first, the raw text last
        scan(v)
        for m in re.finditer(r"""atob\(\s*["']([A-Za-z0-9+/=_-]{16,})["']\s*\)""", v):
            try:
                b = m.group(1).replace("-", "+").replace("_", "/")
                scan(base64.b64decode(b + "=" * (-len(b) % 4)).decode("latin-1"))
            except Exception:
                pass                                          # not base64
    return out


_SKIP_CAND = re.compile(r"\.(?:m3u8|png|jpe?g|gif|webp|svg|css|js|ico|woff2?|ttf|mp4|html?)(?:\?|$)|google|yandex|liveinternet|metrika|analytics|doubleclick|cdn-cgi", re.I)


def find_stream_candidates(text, base):
    """Addresses a player is configured with that do NOT end in .m3u8 (file:'...', source:'...', hls = '...'): only used when a probe confirms a playlist."""
    out = []
    for v in _variants(text or ""):
        t = _unescape_js(v)
        for m in re.finditer(r"""["']?(?:file|src|source|hls|stream|streamUrl|stream_url|url|playlist|manifest|video)["']?\s*[:=]\s*["'`]([^"'`\s<>]{6,})["'`]""", t, re.I):
            a = _abs(base, m.group(1))
            if a and re.match(r"https?:", a, re.I) and not _SKIP_CAND.search(a) and a not in out:
                out.append(a)
    return out[:6]


_SKIP_API = re.compile(r"\.(?:m3u8|png|jpe?g|gif|webp|svg|css|js|ico|woff2?|ttf|mp4|ts|html?)(?:\?|$)|google|yandex|liveinternet|metrika|analytics|doubleclick|cdn-cgi|cloudflare", re.I)


def find_api_calls(text, base):
    """Addresses a player asks for with fetch / XHR / $.get / $.ajax (GET only): the signed stream link is often returned by one of them."""
    out = []
    for v in _variants(text or ""):
        t = _unescape_js(v)
        found = [m.group(1) for m in re.finditer(r"""(?:fetch|\.get|\.getJSON|\.load|\.open)\(\s*(?:["'][A-Za-z]+["']\s*,\s*)?["'`]([^"'`\s<>]{4,})["'`]""", t)]
        found += [m.group(1) for m in re.finditer(r"""\burl\s*:\s*["'`]([^"'`\s<>]{4,})["'`]""", t)]
        for u in found:
            a = _abs(base, u)
            if a and re.match(r"https?:", a, re.I) and not _SKIP_API.search(a) and a not in out:
                out.append(a)
    return out[:5]


def _iframe_srcs(html, base):
    out = []
    for m in re.finditer(r"""<iframe[^>]+?src=["']([^"']+)["']""", html, re.I):
        a = _abs(base, _unescape_js(m.group(1)))
        if a and a not in out:
            out.append(a)
    for m in re.finditer(r"""["'(]((?:https?:)?//[^"')\s]*/iframes?/[^"')\s]+\.php[^"')\s]*|/iframes?/[^"')\s]+\.php[^"')\s]*)""", html, re.I):
        a = _abs(base, m.group(1))
        if a and a not in out:
            out.append(a)
    return out


def _redirects_of(html, base):
    out = []
    for m in re.finditer(r"""(?:location(?:\.href)?\s*=|location\.replace\()\s*["']([^"']+)["']""", html, re.I):
        a = _abs(base, m.group(1))
        if a:
            out.append(a)
    for m in re.finditer(r"""<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"']+)["']""", html, re.I):
        a = _abs(base, m.group(1))
        if a:
            out.append(a)
    return out


def _script_srcs(html, base):
    out = []
    for m in re.finditer(r"""<script[^>]+src=["']([^"']+)["']""", html, re.I):
        a = _abs(base, m.group(1))
        if a and not re.search(r"jquery|google|yandex|liveinternet|metrika|analytics|hls(\.min)?\.js|cdn-cgi", a, re.I) and a not in out:
            out.append(a)
    return out


def _origin_of(u):
    try:
        p = urlparse(u)
        return f"{p.scheme}://{p.netloc}" if p.scheme and p.netloc else BASE.rstrip("/")
    except Exception:
        return BASE.rstrip("/")


def probe_hls(url, referer):
    """Does this address answer with an HLS playlist (with the player page as Referer)? Reads a few bytes only."""
    try:
        headers = _cdn_headers(referer)
        with httpx.Client(follow_redirects=True, timeout=httpx.Timeout(7.0, connect=5.0)) as c:
            with c.stream("GET", url, headers=headers) as r:
                if r.status_code >= 400:
                    return False
                head = b""
                for chunk in r.iter_bytes():
                    head += chunk
                    if len(head) >= 64:
                        break
                return head[:64].decode("utf-8", "ignore").lstrip("\ufeff").lstrip().startswith("#EXTM3U")
    except Exception:
        return False


def resolve_channel_stream(page_url, debug=False):
    client = _session()
    try:
        return _resolve(page_url, debug, client)
    finally:
        client.close()


def _resolve(page_url, debug, client):
    """Channel page address -> {hls, referer, iframe, source}. hls = the stream (hls.js plays it through /api/hls),
    iframe = the site's own player page (last-resort embed). Same search order as resolveChannelStream() in channels.ts."""
    slug = _channel_slug(page_url)
    if not slug:
        return {"error": "Not a klubnichka.live channel address"}
    hit = _STREAM_MEMO.get(slug)
    if not debug and hit and time.time() - hit[0] < _STREAM_TTL:
        return hit[1]

    trace = []

    def t(msg):
        if len(trace) < 60:
            trace.append(str(msg)[:200])

    page = f"{BASE}{slug}"
    queue, visited, unverified, generic = [], set(), [], []
    st = {"fetches": 0, "probes": 0, "frame": None}

    def enqueue(url, referer, depth):
        if url not in visited and depth <= 3:
            visited.add(url)
            queue.append((url, referer, depth))

    def done(v):
        out = {**v, "source": PROVIDER, "iframe": v.get("iframe") or st["frame"]}
        if debug:
            out["debug"] = trace
        if not debug and out.get("hls"):
            _STREAM_MEMO[slug] = (time.time(), out)
            if len(_STREAM_MEMO) > 80:
                _STREAM_MEMO.pop(next(iter(_STREAM_MEMO)), None)
        return out

    def try_explicit(urls, referer):
        for u in urls[:4]:
            if st["probes"] >= 6:
                unverified.append((u, referer))
                continue
            st["probes"] += 1
            if probe_hls(u, referer):
                t(f"playlist confirmed: {u}")
                return done({"hls": u, "referer": referer})
            t(f"playlist not readable from the server: {u}")
            unverified.append((u, referer))
        return None

    # 1) the channel page itself (its player iframe); the well-known iframe address is tried even when the page cannot be read
    try:
        st["fetches"] += 1
        html, final = _http_get(page, 10.0, BASE, client=client)
        t(f"channel page {final}: {len(html)} bytes" + (", session cookie set" if len(client.cookies) else ""))
        direct = find_hls_urls(html, final)
        if direct:
            ok = try_explicit(direct, page)
            if ok:
                return ok
        for f in _iframe_srcs(html, final):
            enqueue(f, page, 1)
            if not st["frame"] and is_channel_host(f):
                st["frame"] = f
    except Exception as e:
        t(f"channel page failed: {str(e)[:60]}")
    default_frame = f"{BASE}iframes/{slug}.php"
    enqueue(default_frame, page, 1)
    st["frame"] = st["frame"] or default_frame

    # 2) follow iframes / redirects / the player's own scripts (a few requests at most)
    while queue and st["fetches"] < 12:
        cur_url, cur_ref, depth = queue.pop(0)
        try:
            st["fetches"] += 1
            if is_channel_host(cur_url):
                html, final = _get_player(client, cur_url, cur_ref, page, t)
            else:
                html, final = _http_get(cur_url, 10.0, cur_ref, client=client)
            t(f"player {final}: {len(html)} bytes")
        except Exception as e:
            t(f"player {cur_url} failed: {str(e)[:60]}")
            continue
        found = find_hls_urls(html, final)
        if found:
            ok = try_explicit(found, final)
            if ok:
                return ok
        for g in find_stream_candidates(html, final):
            generic.append((g, final))
        for n in _iframe_srcs(html, final):
            enqueue(n, final, depth + 1)
        for n in _redirects_of(html, final):
            enqueue(n, final, depth + 1)
        for a in find_api_calls(html, final)[:3]:
            if st["fetches"] >= 12:
                break
            try:
                st["fetches"] += 1
                body, afinal = _http_get(a, 8.0, final, client=client)
                f3 = find_hls_urls(body, afinal)
                t(f"api {afinal}: {len(f3)} playlist address(es)")
                if f3:
                    ok = try_explicit(f3, final)
                    if ok:
                        return ok
                for g in find_stream_candidates(body, afinal):
                    generic.append((g, final))
            except Exception:
                pass                                          # next call
        for s in _script_srcs(html, final)[:3]:
            try:
                st["fetches"] += 1
                js, jfinal = _http_get(s, 8.0, final, client=client)
                f2 = find_hls_urls(js, jfinal)
                t(f"script {jfinal}: {len(f2)} playlist address(es)")
                if f2:
                    ok = try_explicit(f2, final)
                    if ok:
                        return ok
                for g in find_stream_candidates(js, jfinal):
                    generic.append((g, final))
                for a in find_api_calls(js, jfinal)[:2]:
                    if st["fetches"] >= 12:
                        break
                    try:
                        st["fetches"] += 1
                        body, afinal = _http_get(a, 8.0, final, client=client)
                        f4 = find_hls_urls(body, afinal)
                        t(f"api {afinal}: {len(f4)} playlist address(es)")
                        if f4:
                            ok = try_explicit(f4, final)
                            if ok:
                                return ok
                        for g in find_stream_candidates(body, afinal):
                            generic.append((g, final))
                    except Exception:
                        pass
            except Exception:
                pass                                          # next script

    # 3) addresses without ".m3u8" in them (stream.php?id=..., /live/xyz): accepted only when they really return a playlist
    for g, ref in generic:
        if st["probes"] >= 8:
            break
        st["probes"] += 1
        if probe_hls(g, ref):
            t(f"playlist confirmed (no .m3u8 in the address): {g}")
            return done({"hls": g, "referer": ref})
    # 3b) the site only answers a real browser: let a headless Chromium (if installed) find the playlist
    b = None
    if time.time() - _BROWSER_MISS.get(slug, 0) > 300:
        b = _browser_resolve(page, t)
        if not b:
            _BROWSER_MISS[slug] = time.time()
    else:
        t("real browser: skipped (found nothing a moment ago)")
    if b:
        if probe_hls(b["hls"], b["referer"]):
            return done({"hls": b["hls"], "referer": b["referer"]})
        unverified.insert(0, (b["hls"], b["referer"]))
    # 4) a playlist address this server could not read (the browser may still be able to): keep it
    if unverified:
        return done({"hls": unverified[0][0], "referer": unverified[0][1]})
    # 5) nothing found: the site's own player page is embedded in-app instead
    if st["frame"]:
        t("no playlist found: embedding the site's player")
        return done({"iframe": st["frame"], "referer": page})
    return done({"error": "This channel's stream could not be found (it may be offline)"})


def rewrite_playlist(text, base, self_url, ref, sig=""):
    """Rewrite every address in a playlist (segments, sub-playlists, keys, init maps) so it comes back through this proxy with the same Referer."""
    def px(u):
        a = _abs(base, u)
        return f"{self_url}?u={quote(a, safe='')}&r={quote(ref, safe='')}{'&s=' + sig if sig else ''}" if a and re.match(r"https?:", a, re.I) else u

    out = []
    for line in text.lstrip("\ufeff").splitlines():
        l = line.strip()
        if not l:
            out.append(line)
        elif l.startswith("#"):
            out.append(re.sub(r'URI="([^"]+)"', lambda m: f'URI="{px(m.group(1))}"', line, flags=re.I))
        else:
            out.append(px(l))
    return "\n".join(out)


def fetch_hls(target, ref, self_url, range_header=None, sig="", method="GET", body=None, ctype=None, cookie=""):
    """HLS proxy: playlists are rewritten, segments are streamed through.
    Returns (status, headers, body): body is bytes (playlist), an iterator of bytes (segment) or a dict {"error": ...} (failure, status >= 400)."""
    ref = ref if re.match(r"https?://", ref or "", re.I) else BASE
    headers = _cdn_headers(ref)
    if range_header:
        headers["Range"] = range_header
    if method == "POST" and ctype:
        headers["Content-Type"] = ctype
    if cookie and is_channel_host(target):
        headers["Cookie"] = cookie[:2000]                       # the site's own API calls need the session of the player page
    client = httpx.Client(follow_redirects=True, timeout=httpx.Timeout(20.0, connect=8.0))
    try:
        req = client.build_request("POST" if method == "POST" else "GET", target, headers=headers, content=body if method == "POST" else None)
        up = client.send(req, stream=True)
    except Exception:
        client.close()
        return 502, {}, {"error": "the stream server did not answer"}
    if up.status_code >= 400:
        up.close()
        client.close()
        return (404 if up.status_code == 404 else 502), {}, {"error": f"stream server answered HTTP {up.status_code}"}

    final = str(up.url)
    ct = (up.headers.get("content-type") or "").lower()
    named = bool(re.search(r"\.m3u8(?:$|\?)", target, re.I)) or "mpegurl" in ct
    pl_headers = {"Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store"}

    def as_playlist(raw):
        text = raw.decode("utf-8", "replace")
        return 200, pl_headers, rewrite_playlist(text, final, self_url, ref, sig).encode("utf-8")

    try:
        it = up.iter_bytes()
        if named or ct == "" or ct.startswith("text/") or "octet-stream" in ct or "json" in ct:
            first = next(it, b"")
            if first.decode("utf-8", "ignore").lstrip("\ufeff").lstrip().startswith("#EXTM3U"):
                buf = bytearray(first)
                for chunk in it:                             # a playlist: read it whole (capped), then rewrite
                    buf += chunk
                    if len(buf) > 3_000_000:
                        break
                up.close()
                client.close()
                return as_playlist(bytes(buf[:3_000_000]))
            if named:
                up.close()
                client.close()
                return 502, {}, {"error": "the stream server did not return a playlist"}

            def body_with_first():
                try:
                    if first:
                        yield first
                    for chunk in it:
                        yield chunk
                finally:
                    up.close()
                    client.close()
            gen = body_with_first()
        else:
            def body_only():
                try:
                    for chunk in it:
                        yield chunk
                finally:
                    up.close()
                    client.close()
            gen = body_only()
    except Exception:
        up.close()
        client.close()
        return 502, {}, {"error": "the stream server did not answer"}

    data_type = bool(re.search(r"json|javascript|xml|css", ct))      # the player page's API answers keep their type; media labelled text/plain does not
    out = {"Content-Type": ct if ct and (not ct.startswith("text/") or data_type) else "video/mp2t",
           "Cache-Control": "no-store" if data_type else "public, max-age=20", "Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff"}
    for k in ("Content-Range", "Accept-Ranges"):
        if up.headers.get(k):
            out[k] = up.headers[k]
    return (206 if up.status_code == 206 else 200), out, gen


def stream_for_client(page_url, origin, debug=False, secret=None):
    """resolve_channel_stream() + what the page needs: a signature for a player on another domain, and `iframe` = the in-app embed of the site's player."""
    out = dict(resolve_channel_stream(page_url, debug=debug))
    if out.get("referer") and not is_channel_host(out["referer"]):
        out["sig"] = ref_sig(out["referer"], secret)
    if origin:
        out["proxy"] = origin                                  # the page pulls the playlist + segments from here
        if out.get("iframe"):
            out["iframe"] = f"{origin}/api/live-embed?u={quote(out['iframe'], safe='')}"
    return out


_EMBED_HOOK = r"""(function(){var C=__CFG__,API=C.api,REF=C.ref,DOC=C.doc;
function route(u){try{var a=new URL(String(u),DOC);if(!/^https?:$/.test(a.protocol)||a.origin===API||a.origin===location.origin)return u;
if(/\.(?:js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(?:$|\?)/i.test(a.pathname))return u;
return API+'/api/hls?u='+encodeURIComponent(a.toString())+'&r='+encodeURIComponent(REF)+(C.ck&&/(^|\.)klubnichka\.live$/i.test(a.hostname)?'&k='+encodeURIComponent(C.ck):'');}catch(e){return u}}
function isM(u){return /\.m3u8(?:$|\?)/i.test(String(u))}
try{var XO=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var a=[].slice.call(arguments);a[1]=route(u);return XO.apply(this,a)};
Object.defineProperty(XMLHttpRequest.prototype,'withCredentials',{get:function(){return false},set:function(){}});}catch(e){}
try{var F=window.fetch;if(F)window.fetch=function(i,o){try{if(typeof i==='string'||i instanceof URL)i=route(i);else if(i&&i.url)i=new Request(route(i.url),i);}catch(e){}
o=Object.assign({},o||{},{credentials:'omit'});return F.call(this,i,o)};}catch(e){}
try{var d=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'src');if(d&&d.set)Object.defineProperty(HTMLMediaElement.prototype,'src',{get:d.get,set:function(v){d.set.call(this,isM(v)?route(v):v)},configurable:true});
var SA=Element.prototype.setAttribute;Element.prototype.setAttribute=function(k,v){if(k==='src'&&/^(VIDEO|SOURCE|AUDIO)$/.test(this.tagName)&&isM(v))v=route(v);return SA.call(this,k,v)};}catch(e){}
try{Object.defineProperty(document,'referrer',{get:function(){return REF}})}catch(e){}
})();"""


def embed_page(u, origin):
    """The site's own player page, re-served so it can play inside the app: its requests go through /api/hls. -> (status, html)"""
    if not is_channel_host(u):
        return 403, "<p>not a klubnichka.live player</p>"
    slug = _channel_slug(u)
    if not slug:
        m = re.search(r"/iframes?/([^/.]+)", urlparse(u).path, re.I)
        slug = m.group(1) if m else ""
    channel_page = f"{BASE}{slug}" if slug else BASE
    client = _session()
    why = ""
    try:
        try:
            _http_get(channel_page, 10.0, BASE, client=client)          # the session cookie the player page expects
        except Exception:
            pass
        try:
            html, final = _get_player(client, u, channel_page, channel_page, lambda m: None)
        except Exception as e:
            why = re.sub(r"[<>&\"]", "", str(e))[:150]
            return 502, ('<body style="margin:0;background:#000;color:#ccc;font:14px/1.5 sans-serif;padding:16px"><p>This channel could not be loaded right now.</p>'
                         f'<p style="opacity:.7;font-size:12px">The player page answered: {why}. If this keeps happening, the site is refusing the server: run the live backend '
                         '(run_live.bat, see LIVE_MODE.md) so the stream is fetched from your own connection.</p></body>')
        cookie = "; ".join(f"{c.name}={c.value}" for c in client.cookies.jar)
    finally:
        client.close()
    html = re.sub(r"<meta[^>]+http-equiv=[\"']?content-security-policy[\"']?[^>]*>", "", html, flags=re.I)
    cfg = _json.dumps({"api": origin, "ref": final, "doc": final, "ck": cookie}).replace("<", "\\u003c")
    inject = f'<base href="{final.replace(chr(34), "&quot;")}"><meta name="referrer" content="origin"><script>{_EMBED_HOOK.replace("__CFG__", cfg)}</script>'
    if re.search(r"<head[^>]*>", html, re.I):
        html = re.sub(r"<head[^>]*>", lambda m: m.group(0) + inject, html, count=1, flags=re.I)
    else:
        html = inject + html
    return 200, html
