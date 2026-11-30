// ---------------------------------------------------------------------------
// Live scraping inside the Worker: a TypeScript port of the generic scraper in scraper.py
// (scrape_page / _extract_items_from_soup / search_one). Runs on every request, so search and scrolling
// hit the real websites instead of only the pre-scraped KV data.
//
// Kept CPU-light on purpose (Workers have a CPU budget): scripts/styles/comments are stripped with a regex
// before parsing, and card containers are found in ONE pass instead of re-walking the DOM per link.
// ---------------------------------------------------------------------------
import { parse, HTMLElement } from "node-html-parser";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const MAX_HTML = 900_000;

export interface Item {
  title: string;
  thumbnail: string | null;
  video_src: string | null;
  link: string;
  page: string;
  uid: string;
  duration?: string;
  views?: string;
  rating?: string;
  added?: string;
  quality?: string;
  [k: string]: any;
}
export interface PageResult {
  page: string;
  page_title?: string;
  items: Item[];
  count: number;
  next_page: string | null;
  next_is_guess?: boolean;
  page_num: number | null;
  error?: string;
  [k: string]: any;
}

// ------------------------------------------------------------------ constants (from scraper.py)
export const IMAGE_EXT = /\.(jpe?g|png|gif|webp|svg|bmp|ico|avif|heic)(\?|#|\/|$)/i;
export const VIDEO_EXT = /\.(mp4|webm|ogg|ogv|mov|m4v|mkv|m3u8|mpd)(\?|#|\/|$)/i;
export const PLACEHOLDER = /(placeholder|lazy|loading|blank|transparent|spacer|1x1|no[-_]?image|preload|default[-_]?thumb|\/static\/img\/load|\/img\/load|load-\dx\d|data:image\/gif|data:image\/svg|pixel\.(?:gif|png)|spacer\.(?:gif|png))/i;
export const SHARED_IMAGE = /(?:^|[/_\-])(logo|sprite|banner|share|sharing|og[_-]?default|og[_-]?image|twitter[_-]?card|default|noimage|no[_-]?image|dummy|avatar|flag|icon|favicon|watermark|brand)(?:[/_\-.]|$)/i;
export const JUNK_TITLES = /^(link|links|watch|watch now|play|play now|view|view now|download|download now|read more|more|click here|click|open|open now|see more|show more|go|next|prev|previous|video|photo|image|here|→|»|›|▶|►|•|-|--)$/i;
const VIDEO_HINT_ATTRS = ["data-poster", "data-video-poster", "data-video-thumb", "data-video-preview", "data-preview", "data-preview-src", "data-video", "data-video-src", "data-video-id", "data-video-url", "data-src-video", "poster"];
const PHOTO_PATHS = ["/photo/", "/photos/", "/image/", "/images/", "/img/", "/album/", "/albums/", "/gallery/", "/galleries/", "/pic/", "/pics/", "/picture/", "/pictures/", "/image-gallery/", "/photo-gallery/"];
const VIDEO_PATHS = ["/video/", "/videos/", "/watch/", "/play/", "/player/", "/embed/", "/v/", "/clip/", "/clips/", "/movie/", "/movies/", "/stream/", "/tube/", "/p/", "/content_video/", "/content_video_alt/"];
const SKIP_PATHS = ["/login", "/signup", "/register", "/terms", "/privacy", "/contact", "/about", "/faq", "/dmca"];
const NAV_CLASSES = ["navbar", "nav-", "-nav", "menu", "header", "footer", "breadcrumb", "pagination"];
export const DUR_RE = /(?<!\d)(\d{1,2}:\d{2}(?::\d{2})?)(?!\d)/;
export const NUM_RE = /\d[\d.,]*\s*[kKmMbB]?(?![a-zA-Z])/;
export const PCT_RE = /(\d{1,3}(?:\.\d+)?)\s*%/;
const LAZY_ATTRS = ["data-src", "data-original", "data-lazy", "data-lazy-src", "data-thumb", "data-thumbnail", "data-image", "data-cover", "data-poster", "data-preview", "data-webp", "data-src-retina"];

// ------------------------------------------------------------------ small helpers
export const absUrl = (base: string, u?: string | null): string | null => {
  if (!u) return null;
  u = u.trim().replace(/^['"]|['"]$/g, "");
  if (!u) return null;
  try { return new URL(u, base).toString(); } catch { return null; }
};
export const attr = (el: HTMLElement | null | undefined, n: string): string => (el ? el.getAttribute(n) || "" : "");
export const clsOf = (el: HTMLElement): string => (el.getAttribute("class") || "").toLowerCase();
export const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
export const textOf = (el: HTMLElement | null | undefined) => (el ? collapse(el.text || "") : "");
export const noQuery = (u: string) => u.split("?")[0];

export function hash12(s: string): string {
  let h1 = 0xdeadbeef ^ s.length, h2 = 0x41c6ce57 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return ((h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0")).slice(0, 12);
}

export const isVideoUrl = (u?: string | null) => !!u && !IMAGE_EXT.test(u.toLowerCase().split("?")[0]) && VIDEO_EXT.test(u.toLowerCase().split("?")[0]);
const acceptableThumb = (u: string | null) => !!u && !isVideoUrl(u) && !PLACEHOLDER.test(u) && !SHARED_IMAGE.test(u);

export function pickFromSrcset(srcset: string, base: string): string | null {
  if (!srcset) return null;
  let best: string | null = null, bestW = -1;
  for (const part of srcset.split(",")) {
    const bits = part.trim().split(/\s+/);
    if (!bits[0]) continue;
    let w = 0;
    const m = bits[1] && bits[1].match(/^(\d+(?:\.\d+)?)([wx])/);
    if (m) w = Math.round(parseFloat(m[1]) * (m[2] === "x" ? 1000 : 1));
    if (w > bestW) { best = bits[0]; bestW = w; }
  }
  return absUrl(base, best);
}

export function findThumbnail(c: HTMLElement, base: string): string | null {
  const ok = (u: string | null) => (acceptableThumb(u) ? u : null);
  for (const v of c.querySelectorAll("video")) {
    for (const a of ["poster", "data-poster", "data-video-poster"]) { const h = ok(absUrl(base, attr(v, a))); if (h) return h; }
  }
  for (const img of c.querySelectorAll("img")) {
    for (const a of LAZY_ATTRS) { const h = ok(absUrl(base, attr(img, a))); if (h) return h; }
    for (const a of ["data-srcset", "srcset"]) { const h = ok(pickFromSrcset(attr(img, a), base)); if (h) return h; }
    const h = ok(absUrl(base, attr(img, "src")));
    if (h) return h;
  }
  for (const s of c.querySelectorAll("source")) {
    for (const a of ["data-srcset", "srcset"]) { const h = ok(pickFromSrcset(attr(s, a), base)); if (h) return h; }
    const h = ok(absUrl(base, attr(s, "data-src") || attr(s, "src")));
    if (h) return h;
  }
  for (const el of [c, ...c.querySelectorAll("[style]")]) {
    const m = attr(el, "style").match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/);
    if (m) { const h = ok(absUrl(base, m[1])); if (h) return h; }
  }
  for (const el of [c, ...c.querySelectorAll("[data-bg],[data-background],[data-bg-src],[data-cover]")]) {
    for (const a of ["data-bg", "data-background", "data-bg-src", "data-cover"]) { const h = ok(absUrl(base, attr(el, a))); if (h) return h; }
  }
  return null;
}

function findVideoSource(c: HTMLElement, base: string): string | null {
  for (const v of c.querySelectorAll("video")) {
    const src = attr(v, "src") || attr(v, "data-src");
    if (isVideoUrl(src)) return absUrl(base, src);
    for (const s of v.querySelectorAll("source")) {
      const ss = attr(s, "src") || attr(s, "data-src");
      if (isVideoUrl(ss)) return absUrl(base, ss);
    }
  }
  return null;
}

function cleanTitle(t?: string | null): string | null {
  if (!t) return null;
  let s = t.replace(/<\/?[A-Za-z][^<>]{0,200}>/g, " ").replace(/\u00a0/g, " ");
  s = collapse(s);
  if (!s || JUNK_TITLES.test(s) || s.length <= 2) return null;
  return s;
}

export function findTitle(c: HTMLElement): string | null {
  for (const a of ["title", "aria-label", "data-title", "data-name", "data-video-title", "data-original-title", "data-tooltip", "data-label"]) {
    const t = cleanTitle(attr(c, a));
    if (t) return t;
  }
  for (const tag of ["h1", "h2", "h3", "h4", "h5"]) {
    const h = c.querySelector(tag);
    if (h) { const t = cleanTitle(textOf(h)); if (t) return t; }
  }
  const img = c.querySelector("img");
  if (img) {
    const alt = attr(img, "alt").trim();
    if (alt && !PLACEHOLDER.test(alt)) { const t = cleanTitle(alt); if (t) return t; }
  }
  for (const cls of ["title", "name", "video-title", "card-title", "entry-title", "post-title", "item-title"]) {
    const el = c.querySelector(`[class*="${cls}"]`);
    if (el) { const t = cleanTitle(textOf(el)); if (t) return t; }
  }
  for (const el of c.querySelectorAll("span,div,p,strong,b")) {
    const t = cleanTitle(textOf(el));
    if (t && t.length > 3 && t.length < 300) return t;
  }
  return null;
}

export function titleFromUrl(u: string): string | null {
  try {
    let slug = new URL(u).pathname.replace(/\/+$/, "").split("/").pop() || "";
    slug = slug.replace(/\.(html?|php|aspx?)$/i, "").replace(/[-_]+/g, " ").trim();
    return slug ? slug.replace(/\b\w/g, (m) => m.toUpperCase()) : null;
  } catch { return null; }
}

const HINT_SEL = VIDEO_HINT_ATTRS.map((a) => `[${a}]`).join(",");
function cardHasVideoHint(a: HTMLElement): boolean {
  if (a.querySelector("video")) return true;
  if (VIDEO_HINT_ATTRS.some((n) => attr(a, n))) return true;
  return !!a.querySelector(HINT_SEL);
}

function isVideoPreview(a: HTMLElement, baseHost: string, base: string): boolean {
  const href = attr(a, "href").trim();
  if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) return false;
  let u: URL;
  try { u = new URL(href, base); } catch { return false; }
  if (baseHost && !u.host.includes(baseHost)) return false;
  const path = u.pathname || "/";
  const low = path.toLowerCase();
  if (PHOTO_PATHS.some((f) => low.includes(f))) return false;
  if (SKIP_PATHS.some((s) => low.startsWith(s))) return false;
  if (/^\/videos(\/(page\/)?\d+)?\/?$/.test(low)) return false;   // /videos/, /videos/2/ ... are listing pages of the site, not videos
  const cid = (clsOf(a) + " " + attr(a, "id").toLowerCase());
  if (NAV_CLASSES.some((k) => cid.includes(k))) return false;
  if (isLocaleVariantLink(u.toString(), base)) return false;                 // language / country switcher link
  {                                                                           // a flag image, or a lang / flag / country container around the link
    if (FLAG_IMG.test(cid)) return false;
    for (const im of a.querySelectorAll("img")) if (FLAG_IMG.test((attr(im, "src") + " " + attr(im, "data-src") + " " + attr(im, "class") + " " + attr(im, "alt")).split("?")[0])) return false;
    let n = a.parentNode as HTMLElement | null;
    for (let i = 0; i < 4 && n && n.tagName; i++, n = n.parentNode as HTMLElement | null) {
      if (/(^|[\s_-])(lang|langs|language|languages|locale|flags?|countr(?:y|ies)|country-?(?:list|menu|switch\w*))([\s_-]|$)/.test(clsOf(n) + " " + attr(n, "id").toLowerCase())) return false;
    }
  }
  if (cardHasVideoHint(a)) return true;
  return VIDEO_PATHS.some((f) => low.includes(f)) || VIDEO_EXT.test(low);
}

// ------------------------------------------------------------------ paging
export function currentPageNumber(url: string): number {
  let u: URL;
  try { u = new URL(url); } catch { return 1; }
  for (const k of ["page", "p", "paged", "pg"]) {
    const v = u.searchParams.get(k);
    if (v !== null && /^\d+$/.test(v)) return parseInt(v, 10);
  }
  let m = u.pathname.match(/\/page\/(\d+)/);
  if (m) return parseInt(m[1], 10);
  m = u.pathname.match(/\/(\d+)\/?$/);
  if (m) return parseInt(m[1], 10);
  return 1;
}

export function guessNextPage(base: string, pageNum: number): string {
  const nxt = pageNum + 1;
  const u = new URL(base);
  for (const k of ["page", "p", "paged", "pg"]) {
    if (u.searchParams.has(k)) { u.searchParams.set(k, String(nxt)); u.hash = ""; return u.toString(); }
  }
  if (/\/page\/\d+\/?/.test(u.pathname)) { u.pathname = u.pathname.replace(/\/page\/\d+\/?/, `/page/${nxt}/`); u.hash = ""; return u.toString(); }
  if (/\/\d+\/?$/.test(u.pathname)) { u.pathname = u.pathname.replace(/\/\d+\/?$/, `/${nxt}/`); return u.toString(); }
  u.searchParams.set("page", String(nxt));
  return u.toString();
}

export function findNextPageLink(root: HTMLElement, base: string, baseHost: string, anchors: HTMLElement[]): string | null {
  const rel = root.querySelector('link[rel="next"]') || root.querySelector('a[rel="next"]');
  if (rel && attr(rel, "href")) return absUrl(base, attr(rel, "href"));
  const cur = currentPageNumber(base);
  let bestN = Infinity, bestUrl: string | null = null;
  for (const a of anchors) {
    const t = textOf(a);
    if (!/^\d+$/.test(t)) continue;
    const n = parseInt(t, 10);
    if (n <= cur || n >= bestN) continue;
    const full = absUrl(base, attr(a, "href"));
    if (!full) continue;
    try { if (baseHost && !new URL(full).host.includes(baseHost)) continue; } catch { continue; }
    bestN = n; bestUrl = full;
  }
  if (bestUrl) return bestUrl;
  for (const a of anchors) {
    const blob = `${textOf(a)} ${attr(a, "aria-label")} ${attr(a, "rel")} ${clsOf(a)} ${attr(a, "title")}`.toLowerCase();
    if (!/(next|older|→|»|›)/.test(blob)) continue;
    const href = attr(a, "href");
    if (!href || /^(#|javascript:|mailto:)/i.test(href)) continue;
    const full = absUrl(base, href);
    if (!full) continue;
    try { if (baseHost && !new URL(full).host.includes(baseHost)) continue; } catch { continue; }
    return full;
  }
  return null;
}

// ------------------------------------------------------------------ language / country switcher links
// FreeSexVideos (and others) list a language / country switcher: a flag + the country name, each link opening the SAME page under another
// locale (/de/videos/..., ?lang=de). They are navigation, never videos: dropped here and from already cached pages.
const LOCALES = new Set(["en", "es", "de", "fr", "it", "pt", "br", "nl", "ru", "pl", "tr", "ja", "jp", "ko", "kr", "zh", "cn", "sv", "se", "da", "dk", "fi", "no", "cs", "cz", "hu", "ro", "el", "gr", "th", "vi", "id", "ar", "he", "hi", "uk", "ua", "pt-br", "es-mx", "en-gb", "zh-cn", "zh-tw"]);
const LOCALE_PARAMS = ["lang", "language", "locale", "country", "cc", "hl"];
export const FLAG_IMG = /(^|[\/_\-.\s])(flags?|countr(?:y|ies)|languages?|locale)([\/_\-.\s]|$)/i;
/** true when `link` is the same page under another language / country (locale path prefix or lang= / country= query) */
export function isLocaleVariantLink(link: string, page?: string): boolean {
  let u: URL;
  try { u = new URL(link); } catch { return false; }
  for (const p of LOCALE_PARAMS) if (u.searchParams.has(p)) return true;
  const segs = u.pathname.toLowerCase().split("/").filter(Boolean);
  if (segs.length >= 2 && LOCALES.has(segs[0])) {
    let pageFirst = "";
    try { pageFirst = new URL(page || "").pathname.toLowerCase().split("/").filter(Boolean)[0] || ""; } catch { /* no page */ }
    return pageFirst !== segs[0];                         // a page that is itself under /de/ keeps its own /de/ links
  }
  return false;
}
/** a card that is a flag + country name (flag image as thumbnail, or a flag / country / language class) */
export function isFlagCard(it: any): boolean {
  return !!it && typeof it.thumbnail === "string" && FLAG_IMG.test(it.thumbnail.split("?")[0]);
}

// ------------------------------------------------------------------ 4K tag
// also "2160p60", "4K60", "ultra hd" - a digit may follow, a letter may not ("4kids" is not 4K, "24k" is not 4K)
const RE_4K_TAG = /(^|[^a-z0-9])(4k|2160p?|uhd|ultra[\s_-]?hd)([^a-z]|$)/i;
/** link key that ignores http/https, www, case, query, hash and a trailing slash (same rule as the page's fourKKey) */
export const link4kKey = (l: string): string =>
  String(l || "").trim().split("?")[0].split("#")[0].replace(/\/+$/, "").replace(/^https?:\/\/(www\.)?/i, "").toLowerCase();
const pathOf = (link: string): string => { try { return decodeURIComponent(new URL(link).pathname); } catch { return ""; } };
const hostIs = (link: string, domain: string): boolean => { try { const h = new URL(link).hostname.toLowerCase(); return h === domain || h.endsWith("." + domain); } catch { return false; } };
export const isFsvLink = (link: string): boolean => hostIs(link, "freesexvideos.xxx");
/** Websites that NEVER have 4K. Whatever a card badge, a title, a tag or an address says there is noise (a sibling "4K" chip caught by a wide card,
 *  a "4K" word in a title, a site-wide "4K" tag), so it is never evidence. Add a domain here to shut another website out of 4K. */
const NEVER_4K_HOSTS = ["superporn.com"];
export const never4k = (link: string): boolean => !!link && NEVER_4K_HOSTS.some((d) => hostIs(link, d));

/** ONE 4K test for every website. A video is 4K when ANY of these says so: the card's 4K badge (`is_4k`), its quality / resolution,
 *  its tags / categories / genres, a 4K token in its address, or the scraper's list of 4K videos (`known`).
 *  A "4k" that merely sits in the title is not evidence. Evidence only ever ADDS 4K, nothing here can turn a 4K video into 720p. */
export function is4kTagged(it: any, known?: Set<string>): boolean {
  if (!it || typeof it !== "object") return false;
  const link: string = typeof it.link === "string" ? it.link : "";
  if (never4k(link)) return false;                    // Superporn is never 4K, whatever else says so
  if (it.is_4k === true) return true;
  if (known && link && known.has(link4kKey(link))) return true;
  for (const k of ["quality", "resolution", "ql"]) if (typeof it[k] === "string" && RE_4K_TAG.test(it[k])) return true;
  for (const k of ["tags", "categories", "genres"]) {
    const v = it[k];
    if (typeof v === "string") { if (RE_4K_TAG.test(v)) return true; }
    else if (Array.isArray(v)) for (const x of v) if (RE_4K_TAG.test(typeof x === "string" ? x : (x && (x.name || x.label)) || "")) return true;
  }
  return !!link && RE_4K_TAG.test(pathOf(link));
}

/** The quality verdict of one item, decided HERE and nowhere else on the Worker:
 *    4K    any 4K evidence (see is4kTagged)
 *    720p  BDSMHole;  FreeSexVideos ONLY when confirmed not 4K (the scraper's 4K list is complete and fresh = `trusted`, and it is not in it)
 *    480p  SuperPorn / PornVideoBB
 *    none  FreeSexVideos that is not confirmed yet: no quality at all (quality_known=false), so no page can show it as 720p.
 *  Incoming `quality: "720p"` on FreeSexVideos is a guess made by older scrapes (and cached pages): it is never trusted. */
export function withQuality<T extends Record<string, any>>(it: T, known?: Set<string>, trusted = false): T {
  if (!it || typeof it !== "object" || typeof it.link !== "string") return it;
  if (is4kTagged(it, known)) return { ...it, quality: "4K", is_4k: true, quality_known: true };
  const out: any = { ...it, is_4k: false };
  if (hostIs(it.link, "bdsmhole.com")) { out.quality = "720p"; out.quality_known = true; }
  else if (hostIs(it.link, "superporn.com")) { out.quality = "720p"; out.quality_known = true; }
  else if (hostIs(it.link, "pornvideobb.com")) { out.quality = "480p"; out.quality_known = true; }
  else if (isFsvLink(it.link)) {
    if (trusted) { out.quality = "720p"; out.quality_known = true; }
    else { if (/^(720p?|hd)$/i.test(String(out.quality || ""))) delete out.quality; out.quality_known = false; }
  }
  return out as T;
}
/** 4K first, in three groups that each keep their own order: 1) FreeSexVideos 4K  2) 4K of any other website  3) everything else.
 *  FreeSexVideos 4K is ALWAYS on top, whatever position a 4K video of another website had in the list. */
export function prioritize4k<T>(items: T[], known?: Set<string>): T[] {
  if (!Array.isArray(items) || items.length < 2) return items;
  const fsv: T[] = [], other: T[] = [], rest: T[] = [];
  for (const it of items) {
    if (!is4kTagged(it, known)) rest.push(it);
    else if (isFsvLink(typeof (it as any)?.link === "string" ? (it as any).link : "")) fsv.push(it);
    else other.push(it);
  }
  if (!fsv.length && !other.length) return items;
  return fsv.concat(other, rest);
}

// ------------------------------------------------------------------ card metadata
function cardMeta(card: HTMLElement): Partial<Item> {
  const meta: Partial<Item> = {};
  const first = (sels: string[]) => {
    for (const s of sels) { const el = card.querySelector(s); if (el) { const t = textOf(el); if (t) return t; } }
    return "";
  };
  const dur = first([".duracion", ".duration", '[class*="duration"]', '[class*="length"]', "time", '[class*="time"]']);
  let m = dur.match(DUR_RE);
  if (!m) {
    for (const el of card.querySelectorAll("span,div,em,i,b").slice(0, 40)) {
      const t = textOf(el);
      if (t.length <= 14 && DUR_RE.test(t) && !el.querySelector("a")) { m = t.match(DUR_RE); break; }
    }
  }
  if (m) meta.duration = m[1];
  const v = first([".thumb-video-views", ".views", '[class*="views"]', '[class*="view-count"]']);
  const mv = v.match(NUM_RE);
  if (mv) meta.views = mv[0].replace(/\s+/g, "");
  const r = first([".rating", '[class*="rating"]', '[class*="likes"]', '[class*="percent"]']);
  const mr = r.match(PCT_RE);
  if (mr) meta.rating = mr[1] + "%";
  let d = first(['[class*="added"]', '[class*="date"]', '[class*="ago"]']);
  const tm = card.querySelector("time");
  if (tm && (attr(tm, "datetime") || textOf(tm))) d = textOf(tm) || attr(tm, "datetime");
  if (d && d.length <= 30 && !/^(\d{1,2}:\d{2}(?::\d{2})?)$/.test(d)) meta.added = d;
  const q = first([".hd", ".is-hd", '[class*="quality"]', '[class*="resolution"]']);
  if (q && q.length <= 8) meta.quality = q.toUpperCase();
  // a 4K label on the card (short badge text, a "4k" class, or a 4K badge image): not every video has one, so only those that do are tagged
  for (const el of card.querySelectorAll("span,div,em,i,b,strong,small,label,img").slice(0, 60)) {
    const t = textOf(el);
    const hit = (t && t.length <= 8 && /^(4k|uhd|2160p?)$/i.test(t))
      || /(^|[\s_-])(4k|k4|uhd|q4k)([\s_-]|$)/.test(clsOf(el))
      || (el.tagName === "IMG" && /^(4k|uhd)$/i.test((attr(el, "alt") || "").trim()));
    if (hit) { meta.quality = "4K"; meta.is_4k = true; break; }
  }
  // FreeSexVideos: a card WITHOUT a 4K badge is NOT thereby 720p. 720p is decided later, by withQuality(), only when confirmed.
  return meta;
}

// ------------------------------------------------------------------ page parsing
export function prepare(html: string): HTMLElement {
  let h = html.length > MAX_HTML ? html.slice(0, MAX_HTML) : html;
  h = h.replace(/<script\b[\s\S]*?<\/script\s*>/gi, "").replace(/<style\b[\s\S]*?<\/style\s*>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  return parse(h, { blockTextElements: { script: false, style: false, noscript: false, pre: true } });
}

export function extractItems(root: HTMLElement, anchors: HTMLElement[], base: string, maxItems = 80): Item[] {
  const baseHost = new URL(base).host;
  const baseNoSlash = base.replace(/\/+$/, "");
  const picked: { a: HTMLElement; full: string; key: string }[] = [];
  const seen = new Set<string>();
  for (const a of anchors) {
    if (!isVideoPreview(a, baseHost, base)) continue;
    const abs = absUrl(base, attr(a, "href"));
    if (!abs) continue;
    const full = abs.split("#")[0];
    if (full.replace(/\/+$/, "") === baseNoSlash) continue;
    const key = noQuery(full);
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push({ a, full, key });
    if (picked.length >= maxItems) break;
  }

  // card container in one pass: climb <=6 levels from every video link, remember which links each ancestor holds
  const holds = new Map<HTMLElement, Set<string>>();
  for (const p of picked) {
    let node = p.a.parentNode as HTMLElement | null;
    for (let i = 0; i < 6 && node && node.tagName && !["BODY", "HTML"].includes(node.tagName.toUpperCase()); i++) {
      let s = holds.get(node);
      if (!s) { s = new Set(); holds.set(node, s); }
      s.add(p.key);
      node = node.parentNode as HTMLElement | null;
    }
  }
  const cardOf = (a: HTMLElement): HTMLElement => {
    let best = a;
    let node = a.parentNode as HTMLElement | null;
    for (let i = 0; i < 6 && node && node.tagName; i++) {
      const s = holds.get(node);
      if (!s || s.size > 1) break;
      best = node;
      node = node.parentNode as HTMLElement | null;
    }
    return best;
  };

  const items: Item[] = picked.map((p) => {
    const card = cardOf(p.a);
    const item: Item = {
      title: findTitle(p.a) || findTitle(card) || titleFromUrl(p.full) || p.full,
      thumbnail: findThumbnail(p.a, base) || (card !== p.a ? findThumbnail(card, base) : null),
      video_src: findVideoSource(p.a, base),
      link: p.full,
      page: base,
      uid: hash12(p.full),
    };
    try { Object.assign(item, cardMeta(card)); } catch { /* metadata is a bonus */ }
    if (never4k(item.link)) { delete (item as any).is_4k; if (/^(4k|uhd|2160p?)$/i.test(String((item as any).quality || ""))) delete (item as any).quality; }   // a stray "4K" chip caught by the card
    return item;
  });

  // a thumbnail shared by 3+ cards is a placeholder/logo, not a real preview
  const counts = new Map<string, number>();
  for (const it of items) if (it.thumbnail) counts.set(it.thumbnail, (counts.get(it.thumbnail) || 0) + 1);
  for (const it of items) if (it.thumbnail && (counts.get(it.thumbnail) || 0) >= 3) it.thumbnail = null;
  return items;
}

// ---- politeness + resilience for every outgoing fetch --------------------------------------------
// Workers only keep ~6 connections open at once; extra fetches would stall, so queue them ourselves.
// Two lines: the page the person clicked (listing pages, searches, links) goes BEFORE background reads (the card-tag page reads of
// /api/metadata*). Before, one listing page with 12 unread cards put 12 page reads in front of the next listing the person asked for.
let active = 0;
const waiters: (() => void)[] = [];
const lowWaiters: (() => void)[] = [];
async function acquire(low = false) {
  if (active < 6 && (low ? !waiters.length : true)) { active++; return; }
  await new Promise<void>((r) => (low ? lowWaiters : waiters).push(r));       // slot is handed over by release(), `active` stays as is
}
function release() { const w = waiters.shift() || lowWaiters.shift(); if (w) w(); else active--; }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") ||
    /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(h) || h.includes(":");
}

const looksLikeChallenge = (status: number, headers: Headers, body: string) =>
  headers.get("cf-mitigated") === "challenge" ||
  ((status === 403 || status === 503) && /just a moment|cf-chl|attention required|enable javascript and cookies/i.test(body.slice(0, 4000)));

export async function fetchHtml(url: string, timeoutMs = 20000, signal?: AbortSignal, referer?: string, low = false) {
  const u0 = new URL(url);
  if (!/^https?:$/.test(u0.protocol) || isBlockedHost(u0.hostname)) throw new Error("blocked url");
  let lastErr: unknown = null;
  const t0 = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw new Error("aborted");
    await acquire(low);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const onAbort = () => ac.abort();
    signal?.addEventListener("abort", onAbort);
    try {
      const r = await fetch(url, {
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          ...(referer ? { Referer: referer } : {}),
        },
        redirect: "follow",
        signal: ac.signal,
      });
      const text = await r.text();
      if (looksLikeChallenge(r.status, r.headers, text)) throw new Error("blocked by bot challenge");
      if (!r.ok) {
        const err = new Error(`HTTP ${r.status}`);
        if (r.status === 429 || r.status >= 500) { lastErr = err; throw Object.assign(err, { retry: true }); }
        throw err;
      }
      if (new URL(r.url || url).hostname && isBlockedHost(new URL(r.url || url).hostname)) throw new Error("blocked redirect");
      return { html: text, final: r.url || url };
    } catch (e: any) {
      lastErr = e;
      const retryable = e?.retry || /network|fetch failed|connection/i.test(String(e?.message));
      // a retry is for a QUICK failure (a reset connection, a 5xx): when the first try already used a big part of the time allowed, the
      // site is simply slow / hung and a second identical wait (12 s + 12 s) only makes the click wait twice as long for the same error
      if (!retryable || attempt === 1 || signal?.aborted || Date.now() - t0 > timeoutMs * 0.4) throw e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      release();
    }
    await sleep(250 + Math.random() * 450);                // jitter before the single retry
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** true when the URL carries an explicit page marker (?page=N, ?p=N, /page/N/ ...) */
export function hasPageMarker(u: string): boolean {
  try { const x = new URL(u); return ["page", "p", "paged", "pg"].some((k) => x.searchParams.has(k)) || /\/page\/\d+/.test(x.pathname); } catch { return false; }
}
const samePage = (a: string, b: string) => { try { const x = new URL(a), y = new URL(b); x.hash = y.hash = ""; return x.toString().replace(/\/$/, "") === y.toString().replace(/\/$/, ""); } catch { return a === b; } };

export async function scrapePage(url: string, maxItems = 80, pageNum: number | null = null, timeoutMs = 12000, signal?: AbortSignal, low = false): Promise<PageResult> {   // 12 s per attempt: a hung site no longer holds a click for 40 s
  try {
    const { html, final: base } = await fetchHtml(url, timeoutMs, signal, undefined, low);
    // PAST THE END: a site that answers ?page=57 with a redirect to its first page (the page marker is gone) has no page 57. Reading it as a normal
    // page returned the FIRST page again, and its guessed "next" link started the same loop for ever (the list kept loading, nothing new ever came).
    if ((pageNum ?? 0) >= 2 && hasPageMarker(url) && !hasPageMarker(base)) {
      return { page: url, items: [], count: 0, next_page: null, next_is_guess: false, page_num: pageNum, end: true };
    }
    const root = prepare(html);
    const anchors = root.querySelectorAll("a[href]");
    const baseHost = new URL(base).host;
    const items = extractItems(root, anchors, base, maxItems);
    const pn = pageNum ?? currentPageNumber(base);
    let next = findNextPageLink(root, base, baseHost, anchors);
    // a "next" link that points at this very page, or backwards (a "« older" / first-page link), is not a next page
    if (next && (samePage(next, base) || samePage(next, url) || (hasPageMarker(next) && currentPageNumber(next) <= pn))) next = null;
    const explicit = !!next;
    if (!next && items.length) next = guessNextPage(base, pn);
    return {
      page: base,
      page_title: collapse(root.querySelector("title")?.text || "") || base,
      items: prioritize4k(items),                    // 4K-tagged videos first in every listing
      count: items.length,
      next_page: next,
      next_is_guess: !explicit && !!next,
      page_num: pageNum ?? currentPageNumber(base),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { page: url, items: [], count: 0, error: msg, next_page: null, page_num: pageNum, ...((pageNum ?? 0) >= 2 && /^HTTP (404|410)\b/.test(msg) ? { end: true } : {}) };
  }
}

// ------------------------------------------------------------------ search
export interface SearchShape { id: string; url: string }

/** The URL shapes sites use for their own search. Ids are stable (shape memory stores the id, not an index), and
 *  multi-word queries get the dash-slug shapes many sites expect (/search/big-tits/). */
export function buildSearchShapes(site: string, query: string): SearchShape[] {
  let s = site.replace(/\/+$/, "");
  if (!/^https?:/i.test(s)) s = "https://" + s;
  const words = query.trim().split(/\s+/).filter(Boolean);
  const plus = encodeURIComponent(words.join(" ")).replace(/%20/g, "+");
  const dash = words.map((w) => encodeURIComponent(w)).join("-");
  const all: SearchShape[] = [
    { id: "s", url: `${s}/?s=${plus}` },
    { id: "search-q", url: `${s}/search?q=${plus}` },
    { id: "search-path", url: `${s}/search/${plus}` },
    { id: "search-path-slash", url: `${s}/search/${plus}/` },
    { id: "q", url: `${s}/?q=${plus}` },
    { id: "videos-search", url: `${s}/videos/search?q=${plus}` },
    { id: "search-dash-slash", url: `${s}/search/${dash}/` },
    { id: "search-dash", url: `${s}/search/${dash}` },
  ];
  const seen = new Set<string>();
  return all.filter((x) => (seen.has(x.url) ? false : (seen.add(x.url), true)));
}
export const buildSearchUrls = (site: string, query: string): string[] => buildSearchShapes(site, query).map((x) => x.url);

/** Races the URL shapes like search_one(): the earliest shape that returns videos wins.
 *  `preferredId` (the shape that worked last time for this site) is tried alone first: 1 request instead of 6-8. */
export async function searchOne(
  site: string, query: string, maxItems = 40, preferredId: string | null = null
): Promise<{ result: PageResult & { query: string; site: string; search_url: string; source: string }; winner: string | null }> {
  const shapes = buildSearchShapes(site, query);
  const ac = new AbortController();
  const results: (PageResult | null)[] = shapes.map(() => null);
  const run = async (i: number) => {
    const r = await scrapePage(shapes[i].url, maxItems, null, 7000, ac.signal);
    results[i] = r;
    return r;
  };
  const pref = preferredId ? shapes.findIndex((x) => x.id === preferredId) : -1;
  let hit = false;
  if (pref >= 0) hit = !!(await run(pref)).items.length;
  if (!hit) {
    const idx = shapes.map((_, i) => i).filter((i) => results[i] === null);
    await new Promise<void>((resolve) => {
      let pending = idx.length;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const finish = () => { if (!done) { done = true; if (timer) clearTimeout(timer); resolve(); } };
      const check = () => {
        const best = results.findIndex((r) => r && r.items.length);
        if (best >= 0) {
          if (!results.slice(0, best).some((r) => r === null)) return finish();   // every earlier shape already answered
          if (!timer) timer = setTimeout(finish, 600);                            // give the earlier shapes a moment
        }
        if (pending === 0) finish();
      };
      if (!idx.length) return finish();
      for (const i of idx) run(i).then(() => { pending--; check(); });
    });
    ac.abort();                                   // stop the shapes that are still running
  }
  const winner = results.findIndex((r) => r && r.items.length);
  const out = (winner >= 0 ? results[winner] : results.find((r) => r) || results[0]) as PageResult;
  const at = winner >= 0 ? winner : Math.max(0, results.indexOf(out));
  const searchUrl = shapes[at].url;
  const next = out.items.length && !out.next_page ? guessNextPage(searchUrl, out.page_num || 1) : out.next_page;
  return {
    result: { ...out, next_page: next, query, site, search_url: searchUrl, source: out.items.length ? "site-search" : "none" },
    winner: winner >= 0 ? shapes[winner].id : null,
  };
}

/** Same cross-site ranking Flask's /api/search applies. */
export function scoreItem(it: Item, query: string): number {
  let s = 0;
  if (it.thumbnail) s += 10;
  if (it.duration) s += 4;
  if (it.views) s += 2;
  if (it.rating) s += 1;
  if (is4kTagged(it)) s += 20;                       // 4K-tagged videos rank first
  const t = (it.title || "").toLowerCase(), q = query.toLowerCase();
  if (t.startsWith(q)) s += 8;
  else if (t.includes(q)) s += 4;
  return s;
}

export function combineResults(results: any[], query: string) {
  const combined: any[] = [], seen = new Set<string>();
  for (const r of results) {
    const site = r.site || r.page || "";
    for (const it of r.items || []) {
      const k = noQuery(it.link || "");
      if (!k || seen.has(k)) continue;
      seen.add(k);
      combined.push({ ...it, _site: site, _score: scoreItem(it, query) });
    }
  }
  combined.sort((a, b) => b._score - a._score);
  return combined;
}

/** Parse WITHOUT stripping scripts (JSON-LD, inline player config). Used by resolve + metadata. */
export function prepareFull(html: string): HTMLElement {
  const h = html.length > MAX_HTML ? html.slice(0, MAX_HTML) : html;
  return parse(h.replace(/<!--[\s\S]*?-->/g, ""), { blockTextElements: { script: true, style: false, noscript: false, pre: true } });
}
export { UA };
