// ---------------------------------------------------------------------------
// Live TV channels scraped by the Worker itself from ONE source chosen by SOURCE below (xlivetv.com, or klubnichka.live).
// Channel names written in Russian are translated to English (translateRu below): dictionary words + transliteration, no external API.
// The result shape is unchanged (channels.py fetch_channels()): {page, items[], count, category, total_pages, next_page, categories[]}
//   /            every channel on ONE page: <a href="/<slug>"><img src="/images/<slug>.png"> Name</a>
//   /<slug>      one channel page: an <iframe src="/iframes/<slug>.php"> holding the player
// Playback (all in this file): resolveChannelStream() opens the channel page -> its iframe -> finds + verifies the HLS (.m3u8) address; the page plays it
// in-app through /api/live-stream + handleChannelHls() (a Referer-aware HLS proxy). When no playlist can be found the site's own player is embedded instead.
// ---------------------------------------------------------------------------
import { parse, HTMLElement } from "node-html-parser";

/** which site the channel list and the streams come from. xlivetv.com is the original working source; klubnichka.live is kept here so it can be switched back. */
const SOURCE: "xlivetv" | "klubnichka" = "xlivetv";
const SITES = { xlivetv: { base: "https://xlivetv.com/", host: "xlivetv.com" }, klubnichka: { base: "https://klubnichka.live/", host: "klubnichka.live" } };
const BASE = SITES[SOURCE].base;
const HOST = SITES[SOURCE].host;
const NON_CHANNEL = new Set(["images", "iframes", "assets", "css", "js", "static", "cdn-cgi", "favicon.ico", "robots.txt", "sitemap", "sitemap.xml",
  "feed.xml", "contact", "contacts", "terms", "privacy", "dmca", "about", "search", "click",
  "categories", "category", "favorites", "games", "page", "terms-of-use", "privacy-policy", "disclaimer", "tags", "tag"]);
const CAT_RX = /^[a-z0-9][a-z0-9-]{0,60}$/;
const LAZY_ATTRS = ["data-src", "data-original", "data-lazy-src", "data-lazy"];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// The site lists TV channels, "Fap TV" channels and themed streams in one flat list. Three groups keep the category chips of the old page working.
const GROUPS = [
  { slug: "tv", name: "TV Channels" },
  { slug: "fap-tv", name: "Fap TV" },
  { slug: "themed", name: "Themed" },
];
const THEMED = new Set(["big-tits", "big-ass", "big-dick", "milf", "interracial", "russian", "asian", "latina", "lesbian", "blonde", "brunette",
  "pornstars", "anal", "hardcore", "gangbang", "rough", "cuckolds", "blowjob", "pov", "threesome", "fetish"]);
const groupOf = (slug: string) => (SOURCE === "xlivetv" ? "tv" : THEMED.has(slug) ? "themed" : slug.startsWith("fap-tv") ? "fap-tv" : "tv");

// Used only when the site cannot be read (blocked / down): the channels it listed when this was written.
const FALLBACK_XL: [string, string][] = [
  ["brazzers-tv-online", "Brazzers TV Online"], ["babes-tv-hd", "Babes TV HD"], ["eroxxx-hd-tv-online", "Eroxxx HD TV Online"], ["russian-night-tv-online", "Русская Ночь TV Online"],
  ["kinoxxx-tv-online", "KinoXXX TV Online"], ["pink-erotic-tv-online", "Pink Erotic TV Online"], ["meiden-van-holland-tv-online", "Meiden Van Holland TV Online"],
  ["redlight-hd-tv-online", "Redlight HD TV Online"], ["pinko-club-tv", "Pinko Club TV"], ["centoxcento-tv", "CentoXCento TV"], ["penthouse-passion", "Penthouse Passion"],
  ["private-tv-online", "Private TV Online"],
];
const FALLBACK_KL: [string, string][] = [
  ["dorcel-tv", "Dorcel TV"], ["hustler-hd", "Hustler HD"], ["private-tv", "Private TV"], ["brazzers-tv-europe", "Brazzers TV Europe"],
  ["babes-tv", "Babes TV"], ["superone-hd", "SuperOne HD"], ["xxl", "XXL"], ["playboy-tv", "Playboy TV"], ["penthouse-reality-tv", "Penthouse Reality TV"],
  ["penthouse-gold", "Penthouse Gold"], ["erox-hd", "Erox HD"], ["eroxxx-hd", "Eroxxx HD"], ["blue-hustler", "Blue Hustler"], ["shalun-tv", "Шалун ТВ"],
  ["oh-ah-hd", "ОХ-АХ HD"], ["kinoxxx", "KinoXXX"], ["ru-night", "RU Night"], ["barely-legal-tv", "Barely Legal TV"], ["cineman-exexex", "CineMan ExExEx"],
  ["cineman-exexex-two", "CineMan ExExEx TWO"], ["red-lips", "Red Lips"], ["vivid-red-hd", "Vivid Red HD"], ["extasy-hd", "Extasy HD"],
  ["redlight-hd", "Redlight HD"], ["pinko-tv", "PinkO TV"], ["reality-kings-tv", "Reality Kings TV"], ["xy-max", "XY Max"], ["xy-mix", "XY Mix"],
  ["xy-plus", "XY Plus"], ["kino-18-int", "Кино 18+ International"], ["fap-tv-2", "Fap TV 2"], ["fap-tv-3", "Fap TV 3"], ["fap-tv-4", "Fap TV 4"],
  ["fap-tv-anal", "Fap TV Anal"], ["fap-tv-bbw", "Fap TV BBW"], ["fap-tv-compilation", "Fap TV Compilation"], ["fap-tv-lesbian", "Fap TV Lesbian"],
  ["fap-tv-parody", "Fap TV Parody"], ["fap-tv-teens", "Fap TV Teens"], ["big-tits", "Большие сиськи"], ["big-ass", "Большие жопы"],
  ["big-dick", "Большие члены"], ["milf", "Милфы"], ["interracial", "Межрассовое"], ["russian", "Русское порно"], ["asian", "Азиатки"],
  ["latina", "Латинки"], ["lesbian", "Лесби секс"], ["blonde", "Блондинки"], ["brunette", "Брюнетки"], ["pornstars", "Порнозвезды"], ["anal", "Анал"],
  ["hardcore", "Жесткое порно"], ["gangbang", "Групповуха"], ["rough", "Грубый секс"], ["cuckolds", "Куколды"], ["blowjob", "Минет"],
  ["pov", "От первого лица"], ["threesome", "Секс втроем"], ["fetish", "Фетиш"],
];

const FALLBACK = SOURCE === "xlivetv" ? FALLBACK_XL : FALLBACK_KL;

// ------------------------------------------------------------------ Russian -> English channel names
// Works offline inside the Worker (no translation API, nothing to rate-limit): known words are translated, anything else is
// transliterated (BGN/PCGN style) so a brand-new Russian name still reads naturally. Latin text, digits and "18+" pass through untouched.
const CYR = /[\u0400-\u04FF]/;
const TRANSLIT: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p",
  р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
  і: "i", ї: "yi", є: "ye", ґ: "g",
};
// whole words (lower-case, ё written as е); values keep the casing they should have in the title
const RU_WORDS: Record<string, string> = {
  тв: "TV", телеканал: "TV Channel", канал: "Channel", каналы: "Channels", кино: "Movies", фильм: "Movie", фильмы: "Movies", сериалы: "Series",
  ночь: "Night", ночной: "Night", ночная: "Night", ночное: "Night", ночные: "Night", день: "Day", утро: "Morning", вечер: "Evening",
  русский: "Russian", русская: "Russian", русское: "Russian", русские: "Russian", россия: "Russia", украина: "Ukraine",
  порно: "Porn", секс: "Sex", эротика: "Erotica", эротический: "Erotic", эротическое: "Erotic", эротические: "Erotic", страсть: "Passion", любовь: "Love",
  большие: "Big", большая: "Big", большой: "Big", большое: "Big", маленькие: "Small", сиськи: "Tits", грудь: "Breasts", жопы: "Ass", попки: "Butts", члены: "Dicks",
  милфы: "MILFs", милфа: "MILF", межрассовое: "Interracial", азиатки: "Asian Girls", латинки: "Latinas", лесби: "Lesbian", лесбиянки: "Lesbians",
  блондинки: "Blondes", брюнетки: "Brunettes", рыжие: "Redheads", порнозвезды: "Pornstars", анал: "Anal", жесткое: "Hardcore", жесткий: "Hardcore",
  групповуха: "Group Sex", групповое: "Group", грубый: "Rough", грубое: "Rough", куколды: "Cuckolds", минет: "Blowjob", фетиш: "Fetish",
  втроем: "Threesome", оргия: "Orgy", оргии: "Orgies", любительское: "Amateur", любительский: "Amateur", домашнее: "Homemade", зрелые: "Mature",
  красные: "Red", красный: "Red", губы: "Lips", синий: "Blue", золотой: "Gold", золото: "Gold", черный: "Black", белый: "White", новое: "New", новинки: "New Releases",
  лучшее: "Best", хит: "Hit", хиты: "Hits", музыка: "Music", мир: "World", девушки: "Girls", девочки: "Girls", парни: "Guys", мужчины: "Men", женщины: "Women",
  пара: "Couple", пары: "Couples", реалити: "Reality", шоу: "Show", клуб: "Club", журнал: "Magazine", ох: "Oh", ах: "Ah", ххх: "XXX", хд: "HD",
  и: "and", для: "for", на: "on", в: "in", с: "with", от: "from", первого: "First", лица: "Person", взрослых: "Adults", взрослые: "Adults",
};
// phrases that are not word-for-word (lower-case, single spaces, ё written as е)
const RU_PHRASES: Record<string, string> = {
  "от первого лица": "POV",
  "секс втроем": "Threesome",
  "кино для взрослых": "Adult Movies",
};
const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е");
const translitWord = (w: string): string => {
  let out = "";
  for (const ch of w) { const lo = ch.toLowerCase(); out += lo in TRANSLIT ? TRANSLIT[lo] : ch; }
  if (!out) return out;
  const letters = w.replace(/[^A-Za-z\u0400-\u04FF]/g, "");
  if (letters.length > 1 && letters === letters.toUpperCase()) return out.toUpperCase();      // ШАЛУН -> SHALUN
  return w.charAt(0) !== w.charAt(0).toLowerCase() ? out.charAt(0).toUpperCase() + out.slice(1) : out; // Шалун -> Shalun
};
const translateToken = (tok: string): string => {
  if (!CYR.test(tok)) return tok;
  const m = tok.match(/^([^A-Za-z0-9\u0400-\u04FF]*)(.*?)([^A-Za-z0-9\u0400-\u04FF]*)$/);
  const [pre, core, post] = m ? [m[1], m[2], m[3]] : ["", tok, ""];
  const body = core.split(/([-–—_/])/).map((part) => {            // "ОХ-АХ" -> "Oh-Ah"
    if (!CYR.test(part)) return part;
    const hit = RU_WORDS[norm(part)];
    return hit !== undefined ? hit : translitWord(part);
  }).join("");
  return pre + body + post;
};

/** Russian channel name -> English. Names that are already English are returned unchanged. */
export function translateRu(name: string): string {
  const t = collapse(name);
  if (!t || !CYR.test(t)) return t;
  const exact = RU_PHRASES[norm(t)];
  if (exact) return exact;
  let out = t;
  for (const [ru, en] of Object.entries(RU_PHRASES)) {           // a known phrase inside a longer name
    const i = norm(out).indexOf(ru);
    if (i >= 0 && !CYR.test(out.charAt(i - 1) || " ") && !CYR.test(out.charAt(i + ru.length) || " ")) out = out.slice(0, i) + en + out.slice(i + ru.length);
  }
  return collapse(out.split(" ").map(translateToken).join(" "));
}

// ------------------------------------------------------------------ helpers
const abs = (base: string, u?: string | null): string | null => {
  const v = (u || "").trim();
  if (!v || /^(#|javascript:|mailto:|tel:|data:)/i.test(v)) return null;
  try { return new URL(v, base).toString().split("#")[0]; } catch { return null; }
};
export const isChannelHost = (u: string) => { try { const h = new URL(u).hostname.toLowerCase(); return h === HOST || h.endsWith("." + HOST); } catch { return false; } };
const segments = (u: string) => { try { return new URL(u).pathname.split("/").filter(Boolean); } catch { return []; } };
const collapse = (s: string) => (s || "").replace(/\s+/g, " ").trim();
const txt = (el: HTMLElement | null | undefined) => (el ? collapse(el.text) : "");
const pretty = (slug: string) => slug.split("-").map((w) => (["tv", "hd", "xxx"].includes(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
const channelUrl = (slug: string) => `${BASE}${slug}${SOURCE === "xlivetv" ? "/" : ""}`;
const logoUrl = (slug: string) => (SOURCE === "xlivetv" ? `${BASE}assets/images/${slug.replace(/-online$/, "")}-logo.png` : `${BASE}images/${slug}.png`);

export function channelSlug(u: string | null): string | null {
  if (!u || !isChannelHost(u)) return null;
  const seg = segments(u);
  return seg.length === 1 && !NON_CHANNEL.has(seg[0].toLowerCase()) && !seg[0].includes(".") && CAT_RX.test(seg[0].toLowerCase()) ? seg[0].toLowerCase() : null;
}

const toItem = (slug: string, title: string, thumb: string | null) => {
  const t = thumb || logoUrl(slug);
  const original = collapse(title);
  const english = translateRu(original) || pretty(slug);
  return {
    title: english, title_original: original && original !== english ? original : null,     // the page shows the English name; the Russian one stays searchable
    link: channelUrl(slug), slug, thumbnail: t, thumbnails: [t], description: null,
    categories: [GROUPS.find((g) => g.slug === groupOf(slug))!].map((g) => ({ name: g.name, slug: g.slug })), provider: SOURCE,
  };
};

// ------------------------------------------------------------------ listing page
export function parseListing(html: string, base = BASE): { items: any[]; maxPage: number } {
  const root = parse(html);
  root.querySelectorAll("script, style, noscript").forEach((e) => e.remove());
  const seen = new Set<string>();
  const items: any[] = [];
  for (const a of root.querySelectorAll("a[href]")) {
    const link = abs(base, a.getAttribute("href"));
    const slug = channelSlug(link);
    if (!slug || seen.has(slug)) continue;
    const img = a.querySelector("img");
    if (!img && !txt(a)) continue;
    // the picture's alt carries the full name; the link text can be shortened ("Кино 18+ Int.")
    const title = collapse((img && (img.getAttribute("alt") || "")) || "") || txt(a) || collapse(a.getAttribute("title") || "");
    let thumb: string | null = null;
    if (img) {
      for (const k of [...LAZY_ATTRS, "src"]) { const u = abs(base, img.getAttribute(k)); if (u) { thumb = u; break; } }
    }
    seen.add(slug);
    items.push(toItem(slug, title, thumb));
  }
  let maxPage = 1;
  for (const a of root.querySelectorAll("a[href]")) {                         // xlivetv paginates: /page/2/ ... /page/N/
    const m = (a.getAttribute("href") || "").match(/\/page\/(\d+)\/?(?:$|[?#])/);
    if (m) maxPage = Math.max(maxPage, Math.min(Number(m[1]) || 1, 12));
  }
  return { items, maxPage };
}

// ------------------------------------------------------------------ network
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

type FetchOpts = { cookie?: string; navigate?: boolean };
const ACCEPT_DOC = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8";

async function getHtml(url: string, timeoutMs = 15000, referer: string | null = BASE, fresh = false, o: FetchOpts = {}): Promise<{ html: string; final: string; cookie: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: {
        "User-Agent": UA, Accept: o.navigate ? ACCEPT_DOC : "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9",
        ...(referer ? { Referer: referer } : {}), ...(o.cookie ? { Cookie: o.cookie } : {}),
        // what a browser sends when it loads a player page into an iframe of the site
        ...(o.navigate ? { "Upgrade-Insecure-Requests": "1", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin" } : {}),
      },
      redirect: "follow", signal: ac.signal, ...(fresh ? {} : { cf: { cacheTtl: 300, cacheEverything: true } }),   // signed / expiring player pages are never edge-cached
    } as RequestInit);
    if (!r.ok) {
      const body = ((await r.text().catch(() => "")) || "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
      const who = [r.headers.get("server"), r.headers.get("cf-mitigated")].filter(Boolean).join(" ");
      throw new HttpError(r.status, `HTTP ${r.status}${who ? ` [${who}]` : ""}${body ? ` ${body}` : ""}`);
    }
    const sc: string[] = typeof (r.headers as any).getSetCookie === "function" ? (r.headers as any).getSetCookie() : [];
    const cookie = sc.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
    const html = await r.text();
    if (/just a moment|cf-chl|attention required/i.test(html.slice(0, 3000)) && html.length < 20000) throw new HttpError(403, "bot challenge");
    return { html, final: r.url || url, cookie };
  } finally { clearTimeout(timer); }
}

/** the player page (/iframes/<slug>.php) only answers a request that looks like the site's own iframe load: tried in turn, what the site said is kept in the trace */
const mergeCookies = (a: string, b: string): string => {
  const m = new Map<string, string>();
  for (const part of `${a}; ${b}`.split(";")) { const i = part.indexOf("="); if (i > 0) m.set(part.slice(0, i).trim(), part.slice(i + 1).trim()); }
  return [...m].map(([k, v]) => `${k}=${v}`).join("; ");
};

/** `parent` = the page that embeds this one (the Referer a browser sends for a nested iframe); `page` = the channel page */
async function getPlayerHtml(url: string, parent: string, page: string, cookie: string, t: (s: string) => void): Promise<{ html: string; final: string; cookie: string }> {
  const tries: [string | null, FetchOpts, string][] = [
    [parent, { cookie, navigate: true }, "iframe request + Referer + cookie"],
    ...(parent !== page ? [[page, { cookie, navigate: true }, "iframe request, Referer = channel page"] as [string | null, FetchOpts, string]] : []),
    [null, { cookie, navigate: true }, "iframe request, no Referer"],
    [BASE, { cookie }, "plain request, Referer = site"],
  ];
  const short = url.replace(/^https?:\/\/[^/]+/, "");
  let last: any;
  for (const [ref, o, label] of tries) {
    try { const r = await getHtml(url, 10000, ref, true, o); t(`player ok ${short} (${label})`); return { ...r, cookie: mergeCookies(cookie, r.cookie) }; } catch (e: any) { last = e; t(`player ${short} (${label}): ${String(e?.message || e).slice(0, 170)}`); }
  }
  throw last;
}

/** page of live TV channels; same JSON as before: everything is on ONE page, so there is never a next page */
export async function fetchChannelsNative(category: string | null, page: number): Promise<any> {
  const cat = (category || "").trim().toLowerCase() || null;
  if (cat && !CAT_RX.test(cat)) return { items: [], count: 0, error: "invalid category", diagnostics: [] };
  const pg = Math.max(1, Math.floor(page) || 1);
  if (pg > 1) return { page: pg, items: [], count: 0, next_page: null, total_pages: 1, category: cat, end: true, diagnostics: [] };
  const diag: string[] = [];
  let items: any[] = [];
  try {
    const first = await getHtml(BASE);
    const parsed = parseListing(first.html, first.final);
    items = parsed.items;
    diag.push(`${BASE}: ${items.length} channels, ${parsed.maxPage} page(s)`);
    if (parsed.maxPage > 1) {                                                // the remaining listing pages, in parallel
      const have = new Set(items.map((i) => i.slug));
      const rest = await Promise.all(Array.from({ length: parsed.maxPage - 1 }, (_, i) => getHtml(`${BASE}page/${i + 2}/`).then((r) => parseListing(r.html, r.final).items).catch((e: any) => { diag.push(`page ${i + 2}: ${String(e?.message || e).slice(0, 60)}`); return [] as any[]; })));
      for (const list of rest) for (const it of list) if (!have.has(it.slug)) { have.add(it.slug); items.push(it); }
      diag.push(`${items.length} channels in total`);
    }
  } catch (e: any) { diag.push(`${BASE}: ${String(e?.message || e).slice(0, 80)}`); }
  if (items.length < 5) {                                    // site unreadable / layout changed: the built-in list keeps the page working
    const have = new Set(items.map((i) => i.slug));
    for (const [slug, title] of FALLBACK) if (!have.has(slug)) items.push(toItem(slug, title, null));
    diag.push(`built-in list used (${items.length} channels)`);
  }
  const counts = new Map<string, number>();
  for (const it of items) { const g = groupOf(it.slug); counts.set(g, (counts.get(g) || 0) + 1); }
  const categories = GROUPS.filter((g) => counts.has(g.slug)).map((g) => ({ slug: g.slug, name: g.name, count: counts.get(g.slug) }));
  if (cat) items = items.filter((it) => groupOf(it.slug) === cat);
  return { page: 1, items, count: items.length, category: cat, total_pages: 1, next_page: null, categories, diagnostics: diag, fetched_at: Math.floor(Date.now() / 1000) };
}

// ------------------------------------------------------------------ playback: channel page -> player iframe -> HLS address
// Everything for klubnichka.live channels lives in this file: finding the stream (resolveChannelStream), the HLS proxy that plays it
// (handleChannelHls) and the JSON answer for the page (handleChannelStream). Nothing here depends on the old xlivetv code in live.ts.
const unescapeJs = (s: string) => s.replace(/\\\//g, "/").replace(/\\u0026/gi, "&").replace(/\\u002f/gi, "/").replace(/&amp;/g, "&");
/** HMAC of a player-page address: lets /api/hls accept a Referer on ANOTHER domain (a player embedded from elsewhere) only when this Worker itself found it. */
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export async function refSig(ref: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret || "klubnichka"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(ref))).slice(0, 32);
}
export async function refAllowed(ref: string, sig: string | null, secret: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(ref)) return false;
  if (isChannelHost(ref)) return true;
  return !!sig && sig === (await refSig(ref, secret));
}
const originOf = (u: string) => { try { return new URL(u).origin; } catch { return BASE.replace(/\/$/, ""); } };

/** Dean Edwards "p,a,c,k,e,d" packer: eval(function(p,a,c,k,e,d){...}('payload',radix,count,'w1|w2|...'.split('|'),0,{})) */
export function unpackPacker(src: string): string[] {
  const out: string[] = [];
  const rx = /}\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/g;
  for (const m of src.matchAll(rx)) {
    try {
      const payload = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
      const radix = Math.max(2, Number(m[2]) || 62);
      const count = Number(m[3]) || 0;
      const words = m[4].split("|");
      const base = (n: number): string => (n < radix ? "" : base(Math.floor(n / radix))) + (n % radix > 35 ? String.fromCharCode((n % radix) + 29) : (n % radix).toString(36));
      const dict: Record<string, string> = {};
      for (let i = Math.min(count, words.length) - 1; i >= 0; i--) dict[base(i)] = words[i] || base(i);
      out.push(payload.replace(/\b\w+\b/g, (w) => (w in dict ? dict[w] : w)));
    } catch { /* not a packed script */ }
  }
  return out;
}

/** the text itself plus every readable form hidden inside it (packed JS, unescape("%68..."), "\x68\x74..." strings) */
function variants(text: string): string[] {
  const out = [text];
  for (const u of unpackPacker(text)) out.push(u);
  for (const m of text.matchAll(/(?:unescape|decodeURIComponent)\(\s*["']([^"']{12,})["']\s*\)/g)) { try { out.push(decodeURIComponent(m[1])); } catch { /* not encoded */ } }
  for (const m of text.matchAll(/["']((?:\\x[0-9a-f]{2}){6,})["']/gi)) out.push(m[1].replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))));
  return out;
}

/** every plausible .m3u8 address in a piece of html / js (plain, escaped, relative, packed, or hidden in atob("...")) */
export function findHlsUrls(text: string, base: string): string[] {
  const out: string[] = [];
  const add = (u?: string | null) => {
    const a = abs(base, (u || "").replace(/^["'`]+|["'`]+$/g, ""));
    if (!a || !/\.m3u8/i.test(a) || out.includes(a)) return;
    if (/[+\s]|%2b|%20/i.test(a) || /\/player\/?\+/.test(a)) return;                                   // JS string concatenation such as '/player/'+t+'.m3u8', not a real address
    try { if (/:\/\/|%3a%2f%2f|%22/i.test(new URL(a).pathname)) return; } catch { return; }      // an address glued onto another one (encoded / quoted text)
    out.push(a);
  };
  const scan = (src: string) => {
    const t = unescapeJs(src);
    for (const m of t.matchAll(/(?:https?:)?\/\/[^\s"'`<>()\\]+?\.m3u8(?:\?[^\s"'`<>()\\]*)?/gi)) add(m[0]);
    for (const m of t.matchAll(/["'`]((?:\.{0,2}\/)?[^"'`\s<>]+\.m3u8[^"'`\s<>]*)["'`]/gi)) add(m[1]);
  };
  for (const v of variants(text).reverse()) {                 // decoded forms first, the raw text last
    scan(v);
    for (const m of v.matchAll(/atob\(\s*["']([A-Za-z0-9+/=_-]{16,})["']\s*\)/g)) {
      try { scan(atob(m[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { /* not base64 */ }
    }
  }
  return out;
}

/** addresses a player is configured with that do NOT end in .m3u8 (file:"...", source:'...', hls = "..." ...): only used when a probe confirms a playlist */
export function findStreamCandidates(text: string, base: string): string[] {
  const out: string[] = [];
  const skip = /\.(?:m3u8|png|jpe?g|gif|webp|svg|css|js|ico|woff2?|ttf|mp4|html?)(?:\?|$)|google|yandex|liveinternet|metrika|analytics|doubleclick|cdn-cgi/i;
  for (const v of variants(text)) {
    const t = unescapeJs(v);
    for (const m of t.matchAll(/["']?(?:file|src|source|hls|stream|streamUrl|stream_url|url|playlist|manifest|video)["']?\s*[:=]\s*["'`]([^"'`\s<>]{6,})["'`]/gi)) {
      const a = abs(base, m[1]);
      if (a && /^https?:/i.test(a) && !skip.test(a) && !out.includes(a)) out.push(a);
    }
  }
  return out.slice(0, 6);
}

const iframeSrcs = (html: string, base: string): string[] => {
  const out: string[] = [];
  for (const m of html.matchAll(/<iframe[^>]+?src=["']([^"']+)["']/gi)) { const a = abs(base, unescapeJs(m[1])); if (a && !out.includes(a)) out.push(a); }
  for (const m of html.matchAll(/["'(]((?:https?:)?\/\/[^"')\s]*\/iframes?\/[^"')\s]+\.php[^"')\s]*|\/iframes?\/[^"')\s]+\.php[^"')\s]*)/gi)) { const a = abs(base, m[1]); if (a && !out.includes(a)) out.push(a); }
  return out;
};
const redirectsOf = (html: string, base: string): string[] => {
  const out: string[] = [];
  for (const m of html.matchAll(/(?:location(?:\.href)?\s*=|location\.replace\()\s*["']([^"']+)["']/gi)) { const a = abs(base, m[1]); if (a) out.push(a); }
  for (const m of html.matchAll(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"']+)["']/gi)) { const a = abs(base, m[1]); if (a) out.push(a); }
  return out;
};
const scriptSrcs = (html: string, base: string): string[] => {
  const out: string[] = [];
  for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
    const a = abs(base, m[1]);
    if (a && !/jquery|google|yandex|liveinternet|metrika|analytics|hls(\.min)?\.js|cdn-cgi/i.test(a) && !out.includes(a)) out.push(a);
  }
  return out;
};

/** addresses a player asks for with fetch / XHR / $.get / $.ajax (GET only): the signed stream link is often returned by one of them */
export function findApiCalls(text: string, base: string): string[] {
  const out: string[] = [];
  const skip = /\.(?:m3u8|png|jpe?g|gif|webp|svg|css|js|ico|woff2?|ttf|mp4|ts|html?)(?:\?|$)|google|yandex|liveinternet|metrika|analytics|doubleclick|cdn-cgi|cloudflare/i;
  const add = (u?: string) => { const a = abs(base, u || ""); if (a && /^https?:/i.test(a) && !skip.test(a) && !out.includes(a)) out.push(a); };
  for (const v of variants(text)) {
    const t = unescapeJs(v);
    for (const m of t.matchAll(/(?:fetch|\.get|\.getJSON|\.load|\.open)\(\s*(?:["'][A-Za-z]+["']\s*,\s*)?["'`]([^"'`\s<>]{4,})["'`]/g)) add(m[1]);
    for (const m of t.matchAll(/\burl\s*:\s*["'`]([^"'`\s<>]{4,})["'`]/g)) add(m[1]);
  }
  return out.slice(0, 5);
}

/** what a browser sends to a stream CDN from the player page (some CDNs refuse requests that do not look like it) */
const cdnHeaders = (ref: string): Record<string, string> => ({
  "User-Agent": UA, Accept: "*/*", "Accept-Language": "en-US,en;q=0.9", Referer: ref, Origin: originOf(ref),
  "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "cross-site",
});

/** does this address answer with an HLS playlist (for the Worker, with the player page as Referer)? Reads a few bytes only. */
async function probeHls(u: string, referer: string, t: (s: string) => void = () => {}): Promise<boolean> {
  const site = BASE.replace(/\/$/, "");
  // header sets tried in order: the full browser look, Referer only, the site root as Referer, and nothing but a User-Agent
  const variants: [string, Record<string, string>][] = [
    ["browser-like", cdnHeaders(referer)],
    ["referer only", { "User-Agent": UA, Accept: "*/*", Referer: referer }],
    ["site root referer+origin", { "User-Agent": UA, Accept: "*/*", Referer: BASE, Origin: site }],
    ["no referer", { "User-Agent": UA, Accept: "*/*" }],
  ];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let notReady = 0;                                     // a freshly signed link is often 404 for a few seconds: wait and ask again (at most twice)
  for (let vi = 0; vi < variants.length; vi++) {
    const [name, h] = variants[vi];
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 6000);
    try {
      const r = await fetch(u, { headers: h, redirect: "follow", signal: ac.signal });
      const server = [r.headers.get("server"), r.headers.get("cf-ray") ? "cf-ray" : "", r.headers.get("x-cache")].filter(Boolean).join("/");
      if (!r.ok || !r.body) {
        let snip = "";
        try { snip = (await r.text()).replace(/\s+/g, " ").slice(0, 100); } catch { /* ignore */ }
        t(`probe [${name}] HTTP ${r.status} ${server} ${snip}`);
        if (r.status === 404 && notReady < 2) { notReady++; await sleep(1500); vi--; }
        continue;
      }
      const reader = r.body.getReader();
      const first = await reader.read();
      try { await reader.cancel(); } catch { /* ignore */ }
      const head = new TextDecoder().decode((first.value || new Uint8Array()).slice(0, 64)).replace(/^\uFEFF/, "").trimStart();
      if (head.startsWith("#EXTM3U")) { t(`probe [${name}] OK`); return true; }
      t(`probe [${name}] HTTP ${r.status} but not a playlist: ${head.replace(/\s+/g, " ").slice(0, 60)}`);
    } catch (e: any) { t(`probe [${name}] failed: ${String(e?.message || e).slice(0, 60)}`); } finally { clearTimeout(timer); }
  }
  return false;
}

export type ChannelStream = { direct?: boolean; page?: string; hls?: string; referer?: string; sig?: string; proxy?: string; via?: string; iframe?: string; error?: string; source?: string; debug?: string[] };
const streamMemo = new Map<string, { t: number; v: ChannelStream }>();

/** channel page address -> {hls, referer, iframe}: hls = the stream (played by hls.js through /api/hls), iframe = the site's own player page (last-resort embed) */
export async function resolveChannelStream(pageUrl: string, debug = false, noProbe = false): Promise<ChannelStream> {
  const slug = channelSlug(pageUrl);
  if (!slug) return { error: `Not a ${HOST} channel address` };
  const hit = streamMemo.get(slug);
  if (!debug && hit && Date.now() - hit.t < 30_000) return hit.v;

  const trace: string[] = [];
  const t = (s: string) => { if (trace.length < 60) trace.push(s.slice(0, 200)); };
  const page = channelUrl(slug);
  const queue: { url: string; referer: string; depth: number }[] = [];
  const visited = new Set<string>();
  const unverified: { url: string; referer: string }[] = [];
  const generic: { url: string; referer: string }[] = [];
  let fetches = 0, probes = 0, playerFrame: string | undefined, cookie = "";
  const enqueue = (url: string, referer: string, depth: number) => { if (!visited.has(url) && depth <= 3) { visited.add(url); queue.push({ url, referer, depth }); } };
  const done = (v: ChannelStream): ChannelStream => {
    const out: ChannelStream = { ...v, source: SOURCE, iframe: v.iframe || playerFrame, page };
    if (debug) out.debug = trace;
    if (!debug && out.hls) remember(slug, out);
    return out;
  };
  /** explicit .m3u8 addresses found in a document: the first one that really answers with a playlist wins */
  const tryExplicit = async (urls: string[], referer: string): Promise<ChannelStream | null> => {
    for (const u of urls.slice(0, 4)) {
      if (noProbe || probes >= 3) { unverified.push({ url: u, referer }); continue; }          // noProbe (debug only): hand the link back untouched
      probes++;
      if (await probeHls(u, referer, t)) { t(`playlist confirmed: ${u}`); return done({ hls: u, referer }); }
      t(`playlist not readable from the Worker: ${u}`);
      unverified.push({ url: u, referer });
    }
    return null;
  };

  // 1) the channel page itself (its player iframe); the well-known iframe address is tried even when the page cannot be read
  try {
    fetches++;
    const { html, final, cookie: ck } = await getHtml(page, 10000, BASE, true);
    cookie = ck;
    t(`channel page ${final}: ${html.length} bytes${ck ? ", session cookie set" : ""}`);
    const direct = findHlsUrls(html, final);
    if (direct.length) { const ok = await tryExplicit(direct, page); if (ok) return ok; }
    for (const f of iframeSrcs(html, final)) { enqueue(f, page, 1); if (!playerFrame && isChannelHost(f)) playerFrame = f; }
  } catch (e: any) { t(`channel page failed: ${String(e?.message || e).slice(0, 60)}`); }
  if (SOURCE === "klubnichka") {                           // klubnichka's well-known wrapper page; xlivetv has none (its channel page is searched as it is)
    enqueue(`${BASE}iframes/${slug}.php`, page, 1);
    playerFrame = playerFrame || `${BASE}iframes/${slug}.php`;
  }

  // 2) follow iframes / redirects / the player's own scripts (a few requests at most)
  while (queue.length && fetches < 12) {
    const cur = queue.shift()!;
    let html = "", final = cur.url;
    try {
      fetches++;
      if (isChannelHost(cur.url)) {
        const r = await getPlayerHtml(cur.url, cur.referer, page, cookie, t);
        ({ html, final } = r); cookie = r.cookie;
      } else ({ html, final } = await getHtml(cur.url, 10000, cur.referer, true));
      t(`player ${final}: ${html.length} bytes`);
    } catch (e: any) { t(`player ${cur.url} failed: ${String(e?.message || e).slice(0, 60)}`); continue; }
    const found = findHlsUrls(html, final);
    if (found.length) { const ok = await tryExplicit(found, final); if (ok) return ok; }
    for (const g of findStreamCandidates(html, final)) generic.push({ url: g, referer: final });
    for (const n of iframeSrcs(html, final)) enqueue(n, final, cur.depth + 1);
    for (const n of redirectsOf(html, final)) enqueue(n, final, cur.depth + 1);
    for (const a of findApiCalls(html, final).slice(0, 3)) {
      if (fetches >= 12) break;
      try {
        fetches++;
        const r = await getHtml(a, 8000, final, true, { cookie: isChannelHost(a) ? cookie : "" });
        const f3 = findHlsUrls(r.html, r.final);
        t(`api ${r.final}: ${f3.length} playlist address(es)`);
        if (f3.length) { const ok = await tryExplicit(f3, final); if (ok) return ok; }
        for (const g of findStreamCandidates(r.html, r.final)) generic.push({ url: g, referer: final });
      } catch { /* next call */ }
    }
    for (const s of scriptSrcs(html, final).slice(0, 3)) {
      try {
        fetches++;
        const js = await getHtml(s, 8000, final, true, { cookie: isChannelHost(s) ? cookie : "" });
        const f2 = findHlsUrls(js.html, js.final);
        t(`script ${js.final}: ${f2.length} playlist address(es)`);
        if (f2.length) { const ok = await tryExplicit(f2, final); if (ok) return ok; }
        for (const g of findStreamCandidates(js.html, js.final)) generic.push({ url: g, referer: final });
        for (const a of findApiCalls(js.html, js.final).slice(0, 2)) {
          if (fetches >= 12) break;
          try {
            fetches++;
            const r = await getHtml(a, 8000, final, true, { cookie: isChannelHost(a) ? cookie : "" });
            const f4 = findHlsUrls(r.html, r.final);
            t(`api ${r.final}: ${f4.length} playlist address(es)`);
            if (f4.length) { const ok = await tryExplicit(f4, final); if (ok) return ok; }
            for (const g of findStreamCandidates(r.html, r.final)) generic.push({ url: g, referer: final });
          } catch { /* next call */ }
        }
      } catch { /* next script */ }
    }
  }
  // 3) addresses without ".m3u8" in them (stream.php?id=..., /live/xyz): accepted only when they really return a playlist
  for (const g of generic) {
    if (noProbe || unverified.length) break;                          // a real playlist address was found (the CDN just refuses the Worker): guessing other addresses only wastes subrequests
    if (probes >= 5) break;
    probes++;
    if (await probeHls(g.url, g.referer, t)) { t(`playlist confirmed (no .m3u8 in the address): ${g.url}`); return done({ hls: g.url, referer: g.referer }); }
  }
  // 4) a playlist address that the Worker itself could not read (the browser may still be able to): keep it, the page tries it directly and through the Worker
  if (unverified.length) return done({ hls: unverified[0].url, referer: unverified[0].referer, direct: true });          // direct = the Worker could not read it: the browser should try it first
  // 5) nothing found: the site's own player page is embedded in-app instead
  if (playerFrame) { t("no playlist found: embedding the site's player"); return done({ iframe: playerFrame, referer: page }); }
  return done({ error: "This channel's stream could not be found (it may be offline)" });
}
function remember(slug: string, v: ChannelStream): ChannelStream {
  streamMemo.set(slug, { t: Date.now(), v });
  if (streamMemo.size > 80) streamMemo.delete(streamMemo.keys().next().value as string);
  return v;
}

/** Ask the live backend (Flask on a machine whose IP the stream CDN accepts: your PC through the tunnel, or a server) to resolve the stream.
 *  The CDN may refuse Cloudflare's addresses; the backend answers with its own address in `proxy` and the app then pulls the stream from it directly. */
export async function backendStream(backend: string, search: string): Promise<ChannelStream | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 28000);
  try {
    const r = await fetch(`${backend}/api/live-stream${search}`, { signal: ac.signal, headers: { "X-Forwarded-Proto": "https" } });
    if (!r.ok) return null;
    const j = (await r.json()) as ChannelStream;
    if (!j || (!j.hls && !j.iframe)) return null;
    if (j.proxy && !/^https:\/\//i.test(j.proxy)) delete j.proxy;          // an http backend cannot be used from an https page
    return { ...j, via: "backend" };
  } catch { return null; } finally { clearTimeout(timer); }
}

/** GET /api/live-stream?u=<channel page> for klubnichka.live channels ({hls, referer, iframe}); add &debug=1 to see every step the Worker took */
export async function handleChannelStream(u: string, headers: Record<string, string>, debug = false, secret = "", origin = "", noProbe = false): Promise<Response> {
  let out: ChannelStream;
  try { out = await resolveChannelStream(u, debug, noProbe && debug); } catch (e: any) { out = { error: String(e?.message || e).slice(0, 120) }; }
  out = { ...out };
  // a player hosted on another domain: its Referer is only accepted by /api/hls with this signature
  if (out.referer && !isChannelHost(out.referer)) out.sig = await refSig(out.referer, secret);
  // the site's own player cannot be framed by other sites ("refused to connect"): it is re-served through this Worker instead
  if (out.iframe && origin) out.iframe = `${origin}/api/live-embed?u=${encodeURIComponent(out.iframe)}`;
  return new Response(JSON.stringify(out), {
    status: 200,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// ------------------------------------------------------------------ HLS proxy: /api/hls?u=<playlist or segment>&r=<player page>
/** rewrite every address in a playlist (segments, sub-playlists, keys, init maps) so it comes back through this proxy with the same Referer */
export function rewritePlaylist(text: string, base: string, self: string, ref: string, sig = ""): string {
  const px = (u: string) => { const a = abs(base, u); return a && /^https?:/i.test(a) ? `${self}?u=${encodeURIComponent(a)}&r=${encodeURIComponent(ref)}${sig ? `&s=${sig}` : ""}` : u; };
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => {
    const l = line.trim();
    if (!l) return line;
    if (l.startsWith("#")) return line.replace(/URI="([^"]+)"/gi, (_m, u) => `URI="${px(u)}"`);
    return px(l);
  }).join("\n");
}

export async function handleChannelHls(request: Request, url: URL, headers: Record<string, string>, blocked: (host: string) => boolean, secret = ""): Promise<Response> {
  const fail = (status: number, msg: string) => new Response(JSON.stringify({ error: msg }), { status, headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
  let target: URL;
  try { target = new URL(url.searchParams.get("u") || ""); } catch { return fail(400, "bad stream address"); }
  if (!/^https?:$/.test(target.protocol) || blocked(target.hostname) || target.hostname === url.hostname) return fail(403, "blocked address");
  const rParam = url.searchParams.get("r") || "";
  if (!(await refAllowed(rParam, url.searchParams.get("s"), secret))) return fail(403, "stream not allowed");
  const ref = new URL(rParam).toString();

  const h: Record<string, string> = cdnHeaders(ref);
  const ck = url.searchParams.get("k") || "";
  if (ck && isChannelHost(target.toString())) h.Cookie = ck.slice(0, 2000);          // the site's own API calls need the session of the player page
  const range = request.headers.get("Range");
  if (range) h.Range = range;
  const post = request.method === "POST";                       // the in-app player page may POST to the site's own API
  if (post) { const c = request.headers.get("Content-Type"); if (c) h["Content-Type"] = c; }
  let up: Response;
  try { up = await fetch(target.toString(), { method: post ? "POST" : "GET", body: post ? await request.arrayBuffer() : undefined, headers: h, redirect: "follow" }); } catch { return fail(502, "the stream server did not answer"); }
  try { if (blocked(new URL(up.url || target.toString()).hostname)) return fail(403, "blocked address"); } catch { /* keep */ }
  if (!up.ok && up.status !== 206) return fail(up.status === 404 ? 404 : 502, `stream server answered HTTP ${up.status}`);

  const final = up.url || target.toString();
  const self = `${url.origin}${url.pathname}`;
  const ct = (up.headers.get("Content-Type") || "").toLowerCase();
  const playlistHeaders = { ...headers, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" };
  const sigParam = url.searchParams.get("s") || "";
  const asPlaylist = (txt: string) => new Response(rewritePlaylist(txt, final, self, ref, sigParam), { status: 200, headers: playlistHeaders });

  const named = /\.m3u8(?:$|\?)/i.test(target.pathname + target.search) || /mpegurl/.test(ct);
  if (named) {
    const txt = await up.text();
    return txt.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U") ? asPlaylist(txt.slice(0, 3_000_000)) : fail(502, "the stream server did not return a playlist");
  }
  let body: ReadableStream<Uint8Array> | null = up.body;
  // an address without .m3u8 can still be a playlist (stream.php?id=...): look at the first bytes before deciding
  if (body && (ct === "" || ct.startsWith("text/") || ct.includes("octet-stream") || ct.includes("json"))) {
    const reader = body.getReader();
    const first = await reader.read();
    const head = first.value || new Uint8Array();
    if (new TextDecoder().decode(head.slice(0, 16)).replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
      const chunks: Uint8Array[] = [head];
      let size = head.length;
      for (;;) { const n = await reader.read(); if (n.done || !n.value) break; chunks.push(n.value); size += n.value.length; if (size > 3_000_000) break; }
      const all = new Uint8Array(size > 3_000_000 ? 3_000_000 : size);
      let off = 0; for (const c of chunks) { const room = all.length - off; if (room <= 0) break; all.set(c.slice(0, room), off); off += Math.min(c.length, room); }
      return asPlaylist(new TextDecoder().decode(all));
    }
    body = new ReadableStream<Uint8Array>({
      start(c) { if (head.length) c.enqueue(head); if (first.done) c.close(); },
      async pull(c) { if (first.done) return; const n = await reader.read(); if (n.done) c.close(); else c.enqueue(n.value); },
      cancel(reason) { return reader.cancel(reason); },
    });
  }
  // media segments keep their type (some CDNs label them text/plain); the player page's API answers (json / js / xml) keep theirs, but can never run as a page
  const dataType = /json|javascript|xml|css/.test(ct);
  const out: Record<string, string> = { ...headers, "Content-Type": ct && (!ct.startsWith("text/") || dataType) ? ct : "video/mp2t", "Cache-Control": dataType ? "no-store" : "public, max-age=20", "Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff" };
  for (const k of ["Content-Range", "Accept-Ranges"]) { const v = up.headers.get(k); if (v) out[k] = v; }
  return new Response(body, { status: up.status === 206 ? 206 : 200, headers: out });
}

// ------------------------------------------------------------------ in-app player page: /api/live-embed?u=<klubnichka.live player page>
/** Script injected first into the site's player page: every network call the player makes (XHR / fetch / video.src) goes through /api/hls
 *  with the site's Referer, so the stream CDN sees a normal request, and a signed / expiring address is minted and used by the same Worker. */
function embedHook(api: string, ref: string, doc: string, ck = ""): string {
  const cfg = JSON.stringify({ api, ref, doc, ck }).replace(/</g, "\\u003c");
  return `(function(){var C=${cfg},API=C.api,REF=C.ref,DOC=C.doc;
function route(u){try{var a=new URL(String(u),DOC);if(!/^https?:$/.test(a.protocol)||a.origin===API||a.origin===location.origin)return u;
if(/\\.(?:js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(?:$|\\?)/i.test(a.pathname))return u;
return API+'/api/hls?u='+encodeURIComponent(a.toString())+'&r='+encodeURIComponent(REF)+(C.ck&&/(^|\\.)${HOST.replace(/\./g, "\\.")}$/i.test(a.hostname)?'&k='+encodeURIComponent(C.ck):'');}catch(e){return u}}
function isM(u){return /\\.m3u8(?:$|\\?)/i.test(String(u))}
try{var XO=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var a=[].slice.call(arguments);a[1]=route(u);return XO.apply(this,a)};
Object.defineProperty(XMLHttpRequest.prototype,'withCredentials',{get:function(){return false},set:function(){}});}catch(e){}
try{var F=window.fetch;if(F)window.fetch=function(i,o){try{if(typeof i==='string'||i instanceof URL)i=route(i);else if(i&&i.url)i=new Request(route(i.url),i);}catch(e){}
o=Object.assign({},o||{},{credentials:'omit'});return F.call(this,i,o)};}catch(e){}
try{var d=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'src');if(d&&d.set)Object.defineProperty(HTMLMediaElement.prototype,'src',{get:d.get,set:function(v){d.set.call(this,isM(v)?route(v):v)},configurable:true});
var SA=Element.prototype.setAttribute;Element.prototype.setAttribute=function(k,v){if(k==='src'&&/^(VIDEO|SOURCE|AUDIO)$/.test(this.tagName)&&isM(v))v=route(v);return SA.call(this,k,v)};}catch(e){}
try{Object.defineProperty(document,'referrer',{get:function(){return REF}})}catch(e){}
})();`;
}

export async function handleChannelEmbed(u: string, headers: Record<string, string>, origin: string, parentPage = ""): Promise<Response> {
  const page = (body: string, status = 200) => new Response(body, { status, headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "origin" } });
  let target: URL;
  try { target = new URL(u); } catch { return page("<p>bad player address</p>", 400); }
  if (!isChannelHost(target.toString())) return page(`<p>not a ${HOST} player</p>`, 403);
  // `parentPage` = the wrapper page that held this frame (iframes/<slug>.php): the site only serves playerjs.php to a request whose Referer is that page
  const parent = isChannelHost(parentPage) ? parentPage : "";
  const slug = channelSlug(target.toString()) || (target.pathname.match(/\/iframes?\/([^/.]+)/i)?.[1] ?? "") || (parent ? (new URL(parent).pathname.match(/\/iframes?\/([^/.]+)/i)?.[1] ?? "") : "");
  const channelPage = slug ? channelUrl(slug) : BASE;
  let r: { html: string; final: string; cookie: string } | null = null;
  let why = "";
  let cookie = "";
  try { cookie = (await getHtml(channelPage, 10000, BASE, true)).cookie; } catch { /* the player is tried anyway */ }
  try { r = await getPlayerHtml(target.toString(), parent || channelPage, channelPage, cookie, (m) => { why = m; }); cookie = r.cookie; } catch (e: any) { why = String(e?.message || e).slice(0, 150); }
  if (!r) {
    const esc = why.replace(/[<>&"]/g, "");
    return page(`<body style="margin:0;background:#000;color:#ccc;font:14px/1.5 sans-serif;padding:16px"><p>This channel could not be loaded right now.</p><p style="opacity:.7;font-size:12px">The player page answered: ${esc}. If this keeps happening, the site is refusing the server's address: run the live backend (run_live.bat, see LIVE_MODE.md) so the stream is fetched from your own connection.</p></body>`, 502);
  }
  let html = r.html.replace(/<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, "");
  // the site's wrapper page (iframes/<slug>.php) only holds ANOTHER iframe (player/playerjs.php) and that one refuses to be framed by other sites:
  // every nested iframe that points at the site's own player is re-served through this Worker too
  html = html.replace(/(<iframe[^>]*?\ssrc=)(["'])([^"']+)\2/gi, (m, pre, q, src) => {
    const a = abs(r!.final, unescapeJs(src));
    return a && isChannelHost(a) ? `${pre}${q}${origin}/api/live-embed?u=${encodeURIComponent(a)}&p=${encodeURIComponent(r!.final)}${q}` : m;
  });
  const inject = `<base href="${r.final.replace(/"/g, "&quot;")}"><meta name="referrer" content="origin"><script>${embedHook(origin, r.final, r.final, cookie)}</script>`;
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + inject) : inject + html;
  return page(html);
}
