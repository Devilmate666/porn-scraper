import { Env } from "./types";
import { scrapePage, searchOne, isBlockedHost, prioritize4k, withQuality, link4kKey, isLocaleVariantLink, isFlagCard } from "./scrape";
import { parseQuery, queryKey, loadIndex, loadTaxonomy, searchIndex, matchTaxonomy, learnShapes, rankCombined, memoKV, hostOfUrl, suggestFacet, suggestKeywords, suggestChannels, suggestTags, suggestPages, indexByLink, tagPool, parseScope, parseGroup, taxForGroup, recordsForGroup, scopeRecords, type Query, type TaxEntry } from "./search";
import { scrapeListing } from "./listings";
import { resolveVideo, resolveFull, collectFromHtml } from "./resolve";
import { fetchMetadata } from "./metadata";
import { enrichResults } from "./delivery";
import { fetchLiveCams, fetchLemoncamsFilters } from "./cams";
import { fetchChannelsNative, isChannelHost, handleChannelStream, handleChannelEmbed, backendStream } from "./channels";
import { handleLiveStream, handleHls, handleDownload } from "./live";
import { handleAuth, isAuthPath, authMaintenance } from "./auth";
import { handleAdmin, isAdminPath, isAdminRequest } from "./admin";
import { recordVisit, visitsMaintenance } from "./visits";
import { signupBlocked, signupRecord, signupMaintenance } from "./signup";
import { directoryStep, directoryTick, directoryStatus, learnListing } from "./directory";

// ---------------------------------------------------------------------------------------------------------
// API Worker - built so the site keeps working even when GitHub, a cam platform or your PC is down.
//
// Answer order for every endpoint:   live backend (BACKEND_URL)  ->  Worker scrapes the site itself
//                                    ->  KV (scraper data, ANY age)  ->  last-known-good copy at the edge  ->  error
//
// Reliability features
//   * stale-while-revalidate: old KV data is served instantly while a refresh runs in the background
//   * last-known-good (LKG): every good answer is also kept ~3 days at the edge for when all sources fail
//   * cams refresh themselves: Cloudflare cron trigger + background refresh (no GitHub needed)
//   * watchdog: the cron starts the GitHub scraper workflow when cams/wanted-queue are stale
//   * negative caching (45 s) so a blocked site isn't hammered, in-flight de-duplication, per-IP rate limit
//   * SSRF protection: user-supplied URLs must belong to known sources (see ALLOWED_HOSTS)
//   * misses are queued (`wanted:queue`) so the next scraper run fetches exactly what visitors asked for
//
// KV keys (must match scraper_kv.py):
//   scrape:{url}   search:{site}:{query}   categories:{url}:{mode}:{page}   livecams:{url|default}
//   resolve:{url} / resolve-full:{url}      (live TV channels are NOT in KV any more: the Worker reads klubnichka.live itself)
//   meta-shard:{sha1(url)[0]} -> {items:{url:meta}}   cam-thumb-origins   scrape-status (CACHE ns)
// ---------------------------------------------------------------------------------------------------------

const EDGE_TTL = 300;
const LIVE_EDGE_TTL = 60;                 // KV edge-cache for fast-changing keys (cams / channels)
const NOT_CACHED = "Not in cache - run scraper";
const WANTED_KEY = "wanted:queue";
const WANTED_MAX = 200;
const WANTED_PER_DAY = 120;
const CAMS_KEY = "livecams:default";
const CAMS_STALE = 15 * 60;               // a visitor hitting cams older than this triggers a background refresh
const CAMS_CRON_STALE = 12 * 60;           // the 10-minute cron refreshes anything older than this (so every tick refreshes)
const CAMS_CARRY = 3 * 3600;              // a platform that fails keeps ITS OWN previous cams for at most this long
const KV_LONG = 30 * 86400;               // Worker-written KV entries live 30 days
const LKG_TTL = 3 * 86400;
const NEG_TTL = 45;
// A card-tag read (video page) that failed is remembered for only a few seconds. With the general 45 s the page's own retries (a few seconds apart)
// were ANSWERED FROM THAT FAILURE MEMORY without ever touching the site, so one hiccup left a card without tags for good. A short window still stops a
// burst of identical requests from hammering a site that is down, and the page's retry schedule is longer than it.
const META_NEG_TTL = 3;
// live backend (BACKEND_URL) circuit breaker: after a failure it is skipped for a while, so a dead tunnel / PC that is switched off costs ONE slow
// request instead of making every list, feed and search wait up to 20-28 s before the Worker's own data is used
let backendDownUntil = 0;
let backendTimeouts = 0;                      // consecutive live reads that ran into OUR time limit (one slow search is not a dead PC; two in a row are treated as one)
const NATIVE_DEADLINE_MS = 22_000;            // longest a foreground upstream read (native()) may keep a request waiting
const META_KV_PER_REQUEST = 8;                 // single-key `meta:<url>` KV reads one request may make (see metaLookup)
const metaMiss = new Map<string, number>();    // video url -> when it was last found NOT stored (per isolate)
const BACKEND_PAUSE_MS = 45_000;
// FreeSexVideos playback caches (per Worker isolate; losing them only costs one extra page fetch / redirect)
const fsvPageCache = new Map<string, { exp: number; items: { src: string; height: number; cookie: string }[] }>();
const fsvMintCache = new Map<string, { exp: number; loc: string }>();
const FSV_PAGE_TTL = 10 * 60_000;
const FSV_MINT_TTL = 4 * 60_000;

const LIVE_TTL: Record<string, number> = {
  "/api/scrape": 600, "/api/search": 300, "/api/resolve": 300, "/api/resolve-full": 300,
  "/api/metadata": 3600, "/api/livecams": 60, "/api/channels": 120, "/api/scrape-categories": 900, "/api/livecams-filters": 60,
};
// How long the Worker waits for the live backend (the PC behind BACKEND_URL) before it uses its own scraper. These were 25-28 s: a slow or half-dead
// tunnel made every list / star / tag wait that long BEFORE the Worker's own read even started. The Worker reads a listing page in <= 12 s itself.
const LIVE_TIMEOUT: Record<string, number> = {
  "/api/scrape": 12000, "/api/search": 15000, "/api/resolve": 15000, "/api/resolve-full": 20000,
  "/api/metadata": 8000, "/api/livecams": 15000, "/api/channels": 15000, "/api/scrape-categories": 12000, "/api/livecams-filters": 30000,
};
// the ONLY sites the Worker will scrape: the 4 video sites, the cam site and live TV (more only via ALLOWED_HOSTS)
const BUILTIN_HOSTS = ["superporn.com", "pornvideobb.com", "freesexvideos.xxx", "bdsmhole.com", "lemoncams.com", "klubnichka.live", "xlivetv.com"];
// image CDNs that need the platform's own Referer (used when the scraper's origin map is missing/stale)
const THUMB_REFERERS: [RegExp, string][] = [
  [/doppiocdn|strpst|stripcdn|stripchat/i, "https://stripchat.com/"],
  [/mmcdn|highwebmedia|chaturbate/i, "https://chaturbate.com/"],
  [/xcdnpro|cam4/i, "https://www.cam4.com/"],
  [/camsoda/i, "https://www.camsoda.com/"],
  [/lemoncams/i, "https://www.lemoncams.com/"],
  [/klubnichka/i, "https://klubnichka.live/"],
  [/xlivetv/i, "https://xlivetv.com/"],
];

// ------------------------------------------------------------------------------------------------ in-isolate cache (L1)
/** WHY THIS EXISTS: every cached answer below (listing pages, star / tag lists, stale-while-revalidate copies, last-known-good copies,
 *  the 45 s negative cache, the rate limiter) lives in the Cache API (`caches.default`). Cloudflare does NOT run the Cache API on
 *  `*.workers.dev` addresses: `put` is silently ignored and `match` never finds anything. The page talks to a workers.dev address
 *  (API_BASE), so in production every request that was not in KV scraped the real website again, and a deep star / tag page (never in KV)
 *  always waited for the upstream site. This small per-isolate memory cache sits IN FRONT of the Cache API, so the same logic works on
 *  workers.dev too (and a custom domain gets both layers). Entries are kept as JSON TEXT (a hit is parsed into a fresh object, so a caller can
 *  never change a cached answer by accident). Bounded in size; the oldest entries leave first. */
const L1_MAX_CHARS = 24_000_000, L1_MAX_ENTRIES = 700, L1_MAX_ONE = 5_000_000;
const l1 = new Map<string, { exp: number; stored: number; text: string }>();
let l1Chars = 0;
function l1Drop(k: string) { const e = l1.get(k); if (e) { l1Chars -= e.text.length; l1.delete(k); } }
function l1Read(k: string): { text: string; stored: number } | null {
  const e = l1.get(k);
  if (!e) return null;
  if (e.exp <= Date.now()) { l1Drop(k); return null; }
  l1.delete(k); l1.set(k, e);                                        // most recently used goes to the back
  return e;
}
function l1Write(k: string, text: string, seconds: number, stored = Date.now()) {
  l1Drop(k);
  if (text.length > L1_MAX_ONE) return;
  l1.set(k, { exp: Date.now() + seconds * 1000, stored, text });
  l1Chars += text.length;
  while (l1Chars > L1_MAX_CHARS || l1.size > L1_MAX_ENTRIES) { const first = l1.keys().next().value as string | undefined; if (first === undefined) break; l1Drop(first); }
}
/** per-IP counter for the rate limiter (memory only: the Cache API copy never worked on workers.dev) */
const rlCounts = new Map<string, number>();
function rlHit(ip: string, limit: number): boolean {
  const minute = Math.floor(Date.now() / 60000);
  if (rlCounts.size > 2000) for (const k of [...rlCounts.keys()]) if (!k.endsWith("/" + minute)) rlCounts.delete(k);
  const key = ip + "/" + minute, n = rlCounts.get(key) || 0;
  if (n >= limit) return true;
  rlCounts.set(key, n + 1);
  return false;
}

// ------------------------------------------------------------------------------------------------ 4K priority
/** Mark FreeSexVideos videos from the scraper's 4K list as 4K, then put every 4K-tagged video first in each listing page. Cached / live /
 *  Flask answers pass through here too, so the order is the same whichever source answered. Never throws: on any problem the data is left as it is. */
/** FreeSexVideos' 4K list (KV `fsv-4k`): it holds thousands of links. It used to be read + parsed + turned into a Set on EVERY listing and
 *  search answer; now that happens once per KV refresh (memoKV keeps the parsed object, the Set is rebuilt only when that object changes). */
let fsv4kLastText = "";                                  // last good /api/fsv-4k text of this isolate (answered when KV hiccups)
let fourKSet: { src: unknown; known: Set<string> | undefined } | null = null;
async function load4kList(env: Env): Promise<{ known: Set<string> | undefined; trusted: boolean }> {
  const d: any = await memoKV<any>(env.SCRAPE_DATA, "fsv-4k", 10 * 60_000);
  if (!fourKSet || fourKSet.src !== d) {
    const keys: string[] = Array.isArray(d?.entries) ? d.entries.map((e: any) => link4kKey(typeof e === "string" ? e : e?.link || "")).filter(Boolean) : [];
    fourKSet = { src: d, known: keys.length ? new Set<string>(keys) : undefined };
  }
  const known = fourKSet.known;
  // `trusted` = the scraper read the WHOLE 4K list recently: only then does "not in it" mean 720p
  return { known, trusted: !!(known && d && d.complete === true && nowSec() - Number(d.ts || 0) < 6 * 3600) };
}
async function with4kFirst(env: Env, results: any[], qualityFilter = ""): Promise<any[]> {
  try {
    const { known, trusted } = await load4kList(env);
    const qf = (qualityFilter || "").toLowerCase().trim();
    const drop4k = qf === "720p" || qf === "720" || qf === "480p" || qf === "480";   // a 720p / 480p request must never receive a 4K video

    return results.map((r: any) => {
      if (!r || !Array.isArray(r.items)) return r;
      // language / country switcher links (flag + country name) are not videos: also removed from pages cached before this fix
      let items = r.items.filter((it: any) => !(it && it.link && (isLocaleVariantLink(it.link, r.page) || isFlagCard(it))));
      items = items.map((it: any) => withQuality(it, known, trusted));       // the ONE verdict: 4K | 720p | 480p | not confirmed
      if (drop4k) items = items.filter((it: any) => !(it && it.quality === "4K"));
      if (items.length === r.items.length && items.length < 2) return { ...r, items };
      return { ...r, items: prioritize4k(items), count: items.length };
    });
  } catch { return results; }
}
/** Same for an already-built Response (the live backend's answer): only a JSON body with `results` is touched. */
async function with4kFirstResponse(env: Env, res: Response, qualityFilter = ""): Promise<Response> {
  try {
    const data: any = await res.clone().json();
    if (!data || !Array.isArray(data.results)) return res;
    const h = new Headers(res.headers); h.delete("Content-Length");
    return new Response(JSON.stringify({ ...data, results: await with4kFirst(env, data.results, qualityFilter) }), { status: res.status, headers: h });
  } catch { return res; }
}

/** Search answers (/api/search) get the SAME 4K verdict + order as listings (Flask does it in its own search): every video gets quality / is_4k from the scraper's
 *  4K list, and `combined` (the ranked list the page shows) starts with the 4K videos, then the rest in its relevance order. Never throws: on any problem the answer is left as it is. */
async function with4kSearchResponse(env: Env, res: Response): Promise<Response> {
  try {
    if (!res.ok || !/json/i.test(res.headers.get("Content-Type") || "")) return res;
    const data: any = await res.clone().json();
    if (!data || !Array.isArray(data.combined)) return res;
    const { known, trusted } = await load4kList(env);
    const tag = (it: any) => withQuality(it, known, trusted);
    const combined = prioritize4k(data.combined.map(tag), known);
    const results = Array.isArray(data.results) ? data.results.map((r: any) => (r && Array.isArray(r.items) ? { ...r, items: r.items.map(tag) } : r)) : data.results;
    const h = new Headers(res.headers); h.delete("Content-Length");
    return new Response(JSON.stringify({ ...data, combined, ...(results !== undefined ? { results } : {}) }), { status: res.status, headers: h });
  } catch { return res; }
}

// ------------------------------------------------------------------------------------------------ helpers
/** key that signs the player-page addresses /api/hls may use as Referer (any stable secret of this Worker will do) */
const liveSecret = (env: Env) => env.AUTH_SECRET || env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT_ID || "klubnichka";
function corsHeaders(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Expose-Headers": "X-Source, X-Cache-Age",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin",
  };
}
async function kvGet<T = any>(kv: KVNamespace, key: string, cacheTtl = EDGE_TTL): Promise<T | null> {
  try { return (await kv.get(key, { type: "json", cacheTtl })) as T | null; } catch { return null; }   // a KV hiccup must not be a 500
}
/** raw JSON text from KV: big payloads (cams ~500 KB) are passed through without a parse + stringify round trip */
async function kvText(kv: KVNamespace, key: string, cacheTtl = EDGE_TTL): Promise<string | null> {
  try { return await kv.get(key, { type: "text", cacheTtl }); } catch { return null; }
}
/** `_ts` sits at the end of live payloads, so the age is read from the tail of the text (no parse) */
const tsOfText = (t: string): number | null => { let last: RegExpExecArray | null = null; for (const m of t.slice(-1000).matchAll(/"_ts":\s*(\d+)/g)) last = m; return last ? Number(last[1]) : null; };
const hasItemsText = (t: string) => /"items":\s*\[\s*\{/.test(t);
function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
}
const err = (message: string, status = 400, headers: Record<string, string> = {}) => json({ error: message }, status, headers);
async function sha1Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const nowSec = () => Math.floor(Date.now() / 1000);
const ageOf = (d: any): number | null => (d && typeof d._ts === "number" ? Math.max(0, nowSec() - d._ts) : null);

function isGoodPayload(d: any): boolean {
  if (!d || typeof d !== "object") return false;
  const has = !!(d.items?.length || d.combined?.length || d.categories?.length || d.sections?.length || d.video || d.groups?.length);
  if (d.error && !has) return false;
  if (Array.isArray(d.results) && d.results.length) {
    const anyData = d.results.some((r: any) => r && ((r.items || []).length || (r.categories || []).length || r.end === true));   // a definite "this page does not exist" is a real answer
    if (!anyData && !has) return false;
  }
  return true;
}

// registrable domain (good enough for the hosts we deal with)
const SLD = new Set(["co", "com", "org", "net", "gov", "ac"]);
function registrable(host: string): string {
  const p = host.toLowerCase().replace(/\.$/, "").split(".");
  if (p.length <= 2) return p.join(".");
  const tail = p.slice(-2);
  return SLD.has(tail[0]) && tail[1].length === 2 ? p.slice(-3).join(".") : tail.join(".");
}
let allowMemo: { t: number; set: Set<string> } | null = null;
async function getAllowed(env: Env): Promise<Set<string>> {
  if (allowMemo && Date.now() - allowMemo.t < 5 * 60_000) return allowMemo.set;
  const set = new Set<string>(BUILTIN_HOSTS);
  for (const h of (env.ALLOWED_HOSTS || "").split(",")) if (h.trim()) set.add(registrable(h.trim().replace(/^https?:\/\//, "").split("/")[0]));
  const grab = (v: any) => {
    if (typeof v === "string" && /^https?:\/\//i.test(v)) { try { set.add(registrable(new URL(v).hostname)); } catch { /* skip */ } }
    else if (Array.isArray(v)) v.forEach(grab);
    else if (v && typeof v === "object") Object.values(v).forEach(grab);
  };
  grab(await kvGet(env.SCRAPE_DATA, "catalog:urls"));
  allowMemo = { t: Date.now(), set };
  return set;
}
async function urlAllowed(env: Env, u: string): Promise<boolean> {
  try {
    const p = new URL(u.includes("://") ? u : "https://" + u);
    if (!/^https?:$/.test(p.protocol) || isBlockedHost(p.hostname)) return false;
    if (env.ALLOW_ANY === "1") return true;
    return (await getAllowed(env)).has(registrable(p.hostname));
  } catch { return false; }
}

// in-isolate de-duplication of identical in-flight work
const inflight = new Map<string, Promise<any>>();
function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = inflight.get(key);
  if (hit) return hit;
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// ------------------------------------------------------------------------------- cams: the self-refresher
/** Fetch cams from the platforms and store them in KV (30-day TTL). Safe to call from many places at once. */
async function refreshCams(env: Env, force = false): Promise<any | null> {
  return once("refresh-cams", async () => {
    let cur: any = null;
    try { cur = await env.SCRAPE_DATA.get(CAMS_KEY, { type: "json" }); } catch { /* treat as empty */ }
    const age = ageOf(cur);
    if (!force && cur?.items?.length && age !== null && age < 240) return cur;          // refreshed a moment ago
    const fresh = await fetchLiveCams({ wm: env.CHATURBATE_WM, providers: env.CAM_PROVIDERS, proxy: env.LEMONCAMS_PROXY }).catch(() => null);
    if (!fresh || !fresh.items?.length) return null;
    // A platform that failed this time keeps ITS previous cams - but only cams that were really seen in the last
    // CAMS_CARRY seconds (each cam has its own `_seen`, which a carry-over does not renew), so a platform that stays
    // down fades out after 3 h instead of being served forever.
    if (cur?.items?.length) {
      // the GitHub scraper reads the Lemoncams category / country pages; this refresh must not throw that away:
      // copy each cam's categories + country over, and keep recently-seen cams that this fetch did not return
      const key = (c: any) => `${String(c.provider || "").toLowerCase()}|${String(c.username || "").toLowerCase()}`;
      const old = new Map<string, any>(cur.items.map((c: any) => [key(c), c] as [string, any]));
      for (const c of fresh.items) {
        const o = old.get(key(c));
        if (!o) continue;
        if ((o.categories || []).length) c.categories = [...new Set([...(c.categories || []), ...o.categories])];
        if (!c.country && o.country) { c.country = o.country; c.country_code = o.country_code ?? c.country_code; c.flag_emoji = o.flag_emoji ?? c.flag_emoji; }
      }
      const have = new Set(fresh.items.map(key));
      const got = new Set(fresh.items.map((c: any) => c.provider));
      const cutoff = nowSec() - CAMS_CARRY;
      const extra = cur.items.filter((c: any) => c.provider && typeof c._seen === "number" && c._seen >= cutoff
        && (!got.has(c.provider) || ((c.categories || []).length && !have.has(key(c)))));
      if (extra.length) {
        fresh.items = fresh.items.concat(extra).slice(0, 3000);
        fresh.count = fresh.items.length;
        fresh.carried_over = [...new Set(extra.map((c: any) => c.provider_name || c.provider))];
      }
    }
    const ts = fresh._ts ?? nowSec(); delete fresh._ts; fresh._ts = ts;                      // keep `_ts` the LAST key (age is read from the tail of the text)
    try { await env.SCRAPE_DATA.put(CAMS_KEY, JSON.stringify(fresh), { expirationTtl: KV_LONG }); } catch { /* serve it anyway */ }
    return fresh;
  });
}

/** Start the GitHub scraper workflow (needs GITHUB_TOKEN + GITHUB_REPO). Locked so it can't be spammed. */
async function dispatchGithub(env: Env, why: string): Promise<boolean> {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return false;
  try {
    if (await env.CACHE.get("lock:dispatch")) return false;
    await env.CACHE.put("lock:dispatch", why, { expirationTtl: 20 * 60 });
    const wf = env.GITHUB_WORKFLOW || "scrape-live.yml";
    const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${wf}/dispatches`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "archive-worker", "Content-Type": "application/json" },
      body: JSON.stringify({ ref: env.GITHUB_REF || "main", inputs: { only: "live" } }),
    });
    return r.status === 204;
  } catch { return false; }
}

async function freshness(env: Env) {
  const cams = await kvGet<any>(env.SCRAPE_DATA, CAMS_KEY, 60);
  const status = await kvGet<any>(env.CACHE, "scrape-status", 60);
  const wanted = await kvGet<any>(env.CACHE, WANTED_KEY, 60);
  return {
    livecams: { items: cams?.items?.length || 0, age_s: ageOf(cams) },
    channels: { source: "xlivetv.com", native: true },          // read live by the Worker (cached ~10 min at the edge)
    wanted_queue: wanted?.items?.length || 0,
    last_scrape: status || null,
  };
}

/** Cron: keep cams fresh on our own, and start GitHub when it is behind. */
async function maintenance(env: Env): Promise<void> {
  const cams = await kvGet<any>(env.SCRAPE_DATA, CAMS_KEY, 60);
  const camAge = ageOf(cams);
  if (!cams?.items?.length || camAge === null || camAge > CAMS_CRON_STALE) await refreshCams(env);
  const f = await freshness(env);
  const camsStillStale = !f.livecams.items || f.livecams.age_s === null || f.livecams.age_s > 2 * CAMS_STALE;
  await directoryStep(env, 8).catch(() => undefined);          // keeps the section directory (Home search suggestions) complete and fresh
  if (camsStillStale) await dispatchGithub(env, "cams-stale");
  else if (f.wanted_queue > 0) await dispatchGithub(env, "wanted-queue");
}

// ----------------------------------------------------------------------------------------------- the Worker
const worker = {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(maintenance(env).catch(() => undefined));
    ctx.waitUntil(authMaintenance(env));
    ctx.waitUntil(signupMaintenance(env));
    ctx.waitUntil(visitsMaintenance(env));
  },

  async fetchInner(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const headers = corsHeaders(request.headers.get("Origin"));
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    // direct live streams, the HLS proxy behind them, and direct file downloads (live.ts)
    // live TV channels (klubnichka.live) are resolved and proxied entirely by channels.ts; the rest still goes through live.ts
    if (url.pathname === "/api/live-stream" && request.method === "GET") {
      const target = url.searchParams.get("u") || "";
      if (isChannelHost(target)) {
        // 1) the live backend first (its IP is not Cloudflare's, so the stream CDN accepts it); 2) the Worker itself. &debug=1 shows what was tried
        const be = (env.BACKEND_URL || "").replace(/\/$/, "");
        const viaBe = be && (env.MODE || "live").toLowerCase() !== "kv" ? await backendStream(be, url.search) : null;
        const jsonOut = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
        if (viaBe && viaBe.hls) return jsonOut(viaBe);
        const nat = await handleChannelStream(target, headers, url.searchParams.has("debug"), liveSecret(env), url.origin, url.searchParams.has("noprobe"));
        if (viaBe && viaBe.iframe) { try { if (!((await nat.clone().json()) as any).hls) return jsonOut(viaBe); } catch { /* keep the Worker's answer */ } }
        return nat;
      }
      return handleLiveStream(url, headers, liveSecret(env));
    }
    if (url.pathname === "/api/hls" && (request.method === "GET" || request.method === "POST")) return handleHls(request, url, headers, liveSecret(env));
    // the site's own player page, re-served so it can play inside the app (its requests go through /api/hls)
    if (url.pathname === "/api/live-embed" && request.method === "GET") return handleChannelEmbed(url.searchParams.get("u") || "", headers, url.origin, url.searchParams.get("p") || "");
    if (url.pathname === "/api/dl" && request.method === "GET") return handleDownload(request, url, headers);

    // visitor counter: the page pings this once per browser session (counted in D1, shown in the admin panel)
    if (url.pathname === "/api/hit") {
      if (request.method === "POST") ctx.waitUntil(recordVisit(env, request));
      return new Response(null, { status: 204, headers: { ...headers, "Cache-Control": "no-store" } });
    }

    // admin panel API (admin account only, enforced in admin.ts)
    if (isAdminPath(url.pathname)) {
      let b: any = {};
      try { b = request.method === "POST" ? JSON.parse((await request.text()) || "{}") : {}; } catch { /* bad json = empty body */ }
      try {
        return await handleAdmin(env, request, url.pathname, b, (data, status = 200, extra = {}) =>
          json(data, status, { ...headers, "Cache-Control": "no-store", ...extra }));
      } catch (e) {
        console.log("admin error", String(e).slice(0, 300));
        return err("Server error", 500, { ...headers, "Cache-Control": "no-store" });
      }
    }

    // accounts + data sync (D1). Never cached, never touches the scrapers.
    if (isAuthPath(url.pathname)) {
      let b: any = {};
      try { b = request.method === "POST" ? JSON.parse((await request.text()) || "{}") : {}; } catch { /* bad json = empty body */ }
      try {
        const isReg = url.pathname === "/api/auth/register";
        // an admin (valid admin session on the request) may create any number of accounts: no limit, nothing recorded
        const byAdmin = isReg && await isAdminRequest(env, request);
        if (isReg && !byAdmin) {                       // everybody else: one account per network (signup.ts)
          const why = await signupBlocked(env, request, b);
          if (why) return json({ error: why }, 403, { ...headers, "Cache-Control": "no-store" });
        }
        const res = await handleAuth(env, request, url.pathname, b, (data, status = 200, extra = {}) =>
          json(data, status, { ...headers, "Cache-Control": "no-store", ...extra }));
        if (isReg && !byAdmin && res.status < 300) ctx.waitUntil(signupRecord(env, request, b));
        return res;
      } catch (e) {
        const msg = String(e).slice(0, 300);
        console.log("auth error", msg);
        // surface the real error to the caller instead of a generic "Server error" - it is what the Worker logs print too
        return err(msg || "Server error", 500, { ...headers, "Cache-Control": "no-store" });
      }
    }

    const isPost = request.method === "POST";
    const isGet = request.method === "GET";
    const bodyText = isPost ? await request.text() : "";
    const body = async <T>(): Promise<T> => { try { return JSON.parse(bodyText || "{}") as T; } catch { return {} as T; } };
    /** stored metadata of one video (parsed shard cached per isolate, then the single key) - never fetches the page */
    // A listing page asks for up to 80 videos. A video that is not in the shard used to cost ONE extra KV read each (80 reads per page: slow, and
    // it eats the subrequest limit that the rest of the request needs). Now: a miss is remembered for 5 min, and one request makes at most
    // META_KV_PER_REQUEST single-key reads (the rest are treated as "not stored yet" and take the live / pending path like any other miss).
    let metaKvLeft = META_KV_PER_REQUEST;
    const metaLookup = async (u: string): Promise<any | null> => {
      const shard = (await sha1Hex(u))[0];
      const bundle = await memoKV<{ items?: Record<string, any> }>(env.SCRAPE_DATA, `meta-shard:${shard}`, 5 * 60_000);
      let hit = bundle?.items?.[u];
      if (!hit) {
        const missAt = metaMiss.get(u);
        if (missAt && Date.now() - missAt < 5 * 60_000) return null;
        if (metaKvLeft <= 0) return null;
        metaKvLeft--;
        hit = await kvGet<any>(env.SCRAPE_DATA, `meta:${u}`);
        if (!hit) { if (metaMiss.size > 5000) metaMiss.clear(); metaMiss.set(u, Date.now()); }
      }
      if (!hit) return null;
      const { _ts, ...meta } = hit; return meta;
    };

    const backend = (env.BACKEND_URL || "").replace(/\/$/, "");
    const liveFirst = !!backend && (env.MODE || "live").toLowerCase() !== "kv";
    const nativeOn = (env.LIVE_SCRAPE || "on").toLowerCase() !== "off";
    const nativeFirst = nativeOn && (env.MODE || "live").toLowerCase() !== "kv";
    const ttl = LIVE_TTL[url.pathname] ?? 120;
    const forced = (() => { try { const j = JSON.parse(bodyText || "{}"); return !!(j.force || j.fresh); } catch { return false; } })();
    const routeKey = `${url.pathname}/${await sha1Hex(bodyText + "|" + url.search)}`;

    const edgeCache = (caches as any).default as Cache;
    const ek = (k: string) => new Request(`https://edge-cache.invalid/${k}`);
    // memory copy first (works on workers.dev, see "in-isolate cache"), then the Cache API (only does something on a custom domain)
    const edgeGetJson = async (k: string): Promise<any | null> => {
      const m = l1Read(k);
      if (m) { try { return JSON.parse(m.text); } catch { l1Drop(k); } }
      try {
        const h = await edgeCache.match(ek(k));
        if (!h) return null;
        const text = await h.text();
        l1Write(k, text, 60, Number(h.headers.get("X-Stored")) || Date.now());
        return JSON.parse(text);
      } catch { return null; }
    };
    const edgePutText = (k: string, text: string, seconds: number) => {
      l1Write(k, text, seconds);
      ctx.waitUntil(edgeCache.put(ek(k), new Response(text, { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${seconds}`, "X-Stored": String(Date.now()) } })).catch(() => undefined));
    };
    const edgePutJson = (k: string, data: unknown, seconds: number) => {
      let text = ""; try { text = JSON.stringify(data); } catch { return; }
      edgePutText(k, text, seconds);
    };
    /** like edgeGetJson, plus how old the stored copy is in seconds (Infinity for copies stored before the stamp existed) */
    const edgeGetAged = async (k: string): Promise<{ data: any; age: number } | null> => {
      try {
        const m = l1Read(k);
        if (m) return { data: JSON.parse(m.text), age: Math.max(0, (Date.now() - m.stored) / 1000) };
        const h = await edgeCache.match(ek(k));
        if (!h) return null;
        const t = Number(h.headers.get("X-Stored"));
        const text = await h.text();
        l1Write(k, text, 600, t || Date.now());
        return { data: JSON.parse(text), age: t ? Math.max(0, (Date.now() - t) / 1000) : Infinity };
      } catch { return null; }
    };
    /** short-lived answer + a long-lived last-known-good copy */
    const remember = (k: string, data: unknown, seconds: number) => {
      let text = ""; try { text = JSON.stringify(data); } catch { return; }            // one stringify for both copies
      edgePutText(k, text, seconds); edgePutText("lkg/" + k, text, LKG_TTL);
    };

    const withCors = (r: Response): Response => {
      const o = new Response(r.body, r);
      for (const [k, v] of Object.entries(headers)) o.headers.set(k, v);
      o.headers.delete("Cache-Control");
      return o;
    };
    const send = (data: unknown, source: string, age?: number | null) => {
      const o = json(data, 200, headers);
      o.headers.set("X-Source", source);
      if (age !== null && age !== undefined) o.headers.set("X-Cache-Age", String(age));
      return o;
    };

    // ---- live backend (Flask) -------------------------------------------------------------------
    const viaBackend = async (): Promise<Response | null> => {
      if (!backend || Date.now() < backendDownUntil) return null;
      // Never serve API responses from the edge cache: every user must get the newest data.
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), LIVE_TIMEOUT[url.pathname] ?? 20000);
      try {
        const r = await fetch(backend + url.pathname + url.search, { method: request.method, headers: { "Content-Type": "application/json" }, body: isPost ? bodyText : undefined, signal: ac.signal });
        if (!r.ok) { if (r.status >= 500) backendDownUntil = Date.now() + BACKEND_PAUSE_MS; return null; }
        const text = await r.text();
        let parsed: any; try { parsed = JSON.parse(text); } catch { return null; }
        if (!isGoodPayload(parsed)) return null;
        backendDownUntil = 0; backendTimeouts = 0;
        // keep a last-known-good copy for when the origin is down, but do NOT edge-cache live answers
        edgePutJson("lkg/" + routeKey, parsed, LKG_TTL);
        const out = withCors(new Response(text, { headers: { "Content-Type": "application/json" } }));
        out.headers.set("X-Source", "live");
        return out;
      } catch {
        // our own time limit (a slow section / search on a healthy PC): the answer falls back to the Worker's reads, and only the SECOND timeout in a row pauses the
        // live backend. Before, one slow search made every following list wait on the Worker's slower reads for 45 s. A connection error (tunnel down) pauses at once.
        if (ac.signal.aborted) { if (++backendTimeouts >= 2) { backendDownUntil = Date.now() + BACKEND_PAUSE_MS; backendTimeouts = 0; } }
        else backendDownUntil = Date.now() + BACKEND_PAUSE_MS;
        return null;
      } finally { clearTimeout(timer); }
    };
    const tryLive = async () => (liveFirst ? viaBackend() : null);
    const missLive = async () => (liveFirst ? null : viaBackend());

    // ---- misses are queued for the scraper ------------------------------------------------------
    // ONE read + ONE write of the queue for any number of misses (a /api/metadata-batch with 30 pending videos used to do 30 reads and up to 30
    // writes of the same key: wasted subrequests and KV writes, and it made that request slower the more cards were missing).
    const wantBuf: { t: string; [k: string]: any }[] = [];
    let wantScheduled = false;
    const wantFlush = async () => {
      wantScheduled = false;
      const items = wantBuf.splice(0);
      if (!items.length) return;
      try {
        const q = (await env.CACHE.get(WANTED_KEY, { type: "json" })) as { day?: string; n?: number; items?: any[] } | null;
        const today = new Date().toISOString().slice(0, 10);
        const cur = { day: today, n: q && q.day === today ? q.n || 0 : 0, items: q?.items || [] };
        const have = new Set(cur.items.map((x) => JSON.stringify(x)));
        let added = 0;
        for (const item of items) {
          const id = JSON.stringify(item);
          if (have.has(id) || cur.n >= WANTED_PER_DAY) continue;
          have.add(id); cur.items.push(item); cur.n += 1; added++;
        }
        if (!added) return;
        if (cur.items.length > WANTED_MAX) cur.items.splice(0, cur.items.length - WANTED_MAX);
        await env.CACHE.put(WANTED_KEY, JSON.stringify(cur), { expirationTtl: 3 * 86400 });
      } catch { /* best effort */ }
    };
    const want = (item: { t: string; [k: string]: any }) => {
      wantBuf.push(item);
      if (!wantScheduled) { wantScheduled = true; ctx.waitUntil(Promise.resolve().then(wantFlush)); }   // runs after the handler's synchronous work: every miss of this request is in the buffer by then
    };

    // ---- native scraping (the Worker fetches the sites itself) ------------------------------------
    // counts UPSTREAM scrapes only (cache hits never reach it). 150 / min was low enough that a fast scroll through a long list (one page per site
    // plus the card-tag reads) could hit it; a limited request then got no answer at all, which looked like a hang.
    const rateLimited = async (): Promise<boolean> => {
      const limit = Math.max(10, Number(env.RATE_PER_MIN) || 400);
      return rlHit(request.headers.get("CF-Connecting-IP") || "anon", limit);
    };
    /** edge cache -> (negative cache / rate limit) -> scrape once -> keep result; on failure fall back to the last-known-good copy.
        freshOnly skips every cache/stale path: a retry must scrape, or report failure, never replay a dead link. */
    /** opts.swr: once the short copy has expired, answer AT ONCE from the newest copy we have (the last-known-good copy if it is at most
        SWR_MAX_AGE old, else opts.warm = the pre-scraped KV copy) and refresh behind the answer, so a click never waits for the upstream site.
        Only listing pages / catalogs opt in: searches, cams and channels keep waiting for fresh data. */
    const SWR_MAX_AGE = 6 * 3600;
    const native = async (k: string, seconds: number, run: () => Promise<any>, good: (d: any) => boolean, freshOnly = false,
                          opts: { swr?: boolean; warm?: () => Promise<any | null>; negTtl?: number } = {}): Promise<any | null> => {
      const negTtl = opts.negTtl ?? NEG_TTL;
      if (!freshOnly && !forced) {
        const c = await edgeGetJson(k); if (c) return c;
        if (opts.swr) {
          const old = await edgeGetAged("lkg/" + k);
          let stale: any = old && old.age <= SWR_MAX_AGE ? old.data : null;
          if (!stale && opts.warm) { const w = await opts.warm().catch(() => null); if (w && !w.error && good(w)) stale = w; }
          if (stale && !stale.error && good(stale)) {
            ctx.waitUntil((async () => {
              if (await edgeGetJson("rev/" + k)) return;                       // a refresh for this page is already running somewhere
              edgePutJson("rev/" + k, { r: 1 }, 25);
              if ((await edgeGetJson("neg/" + k)) || (await rateLimited())) return;
              const d = await once(k, () => run().catch(() => null));
              if (d && !d.error && good(d)) remember(k, d, seconds); else edgePutJson("neg/" + k, { f: 1 }, negTtl);
            })().catch(() => undefined));
            return stale;
          }
        }
      }
      // a forced retry of a metadata read (opts.negTtl set) skips the failure memory: it was asked for precisely because the last answer was bad
      if (!freshOnly && ((!(forced && opts.negTtl !== undefined) && (await edgeGetJson("neg/" + k))) || (await rateLimited()))) return edgeGetJson("lkg/" + k);
      // hard stop: every read below has its own timeout, but one that never settles must not hold this request (and everybody waiting on the same key) for good
      const d = await Promise.race([once(k, () => run().catch(() => null)), new Promise<null>((r) => setTimeout(() => r(null), NATIVE_DEADLINE_MS))]);
      if (d && !d.error && good(d)) { remember(k, d, seconds); return d; }
      if (!freshOnly) edgePutJson("neg/" + k, { f: 1 }, negTtl);
      return freshOnly ? null : edgeGetJson("lkg/" + k);
    };
    /** live TV channels: klubnichka.live is the only source. The "-kl" key keeps this apart from any old xlivetv copy still sitting in the edge cache. */
    const channelsNative = (cat: string, page: number) =>
      native(`channels-xl/${cat}/${page}`, 600, () => fetchChannelsNative(cat === "all" ? null : cat, page), (d) => !!d.items?.length || !!d.end);
    const channelsBundle = async (): Promise<{ pages: Record<string, any> } | null> => {
      const d = await channelsNative("all", 1).catch(() => null);
      return d?.items?.length ? { pages: { "1": d } } : null;
    };
    // The page reads FreeSexVideos' whole 4K search list (dozens of pages, 8 at a time) in the background to tell 4K from 720p. Those reads go in the
    // LOW line of the upstream queue (scrape.ts), so they never sit in front of the video list the person just opened.
    const BG_PAGE = /freesexvideos\.xxx\/search\/4k(\/|\?|$)/i;
    const pageKeyOf = async (u: string, pageNum: number | null) => `page/${await sha1Hex(u + "|" + (pageNum ?? ""))}`;
    const nativePage = async (u: string, pageNum: number | null, freshOnly = false) => {
      if (!(await urlAllowed(env, u))) return null;
      const k = await pageKeyOf(u, pageNum);
      return native(k, 600, async () => {
        const d = await scrapePage(u, 80, pageNum, 12000, undefined, BG_PAGE.test(u));
        // page 2+ that the site says does not exist (404 / 410 / redirected to its first page) or that holds no video: the list ENDS here.
        // Remembered for 5 min so the answer below is a definite "end", not "not cached" (which the page retries - the endless "loading more").
        if (!d.items?.length && (pageNum ?? 1) >= 2 && (d.end || !d.error)) edgePutJson("end/" + k, { e: 1 }, 300);
        else if (!d.items?.length && d.end) edgePutJson("end/" + k, { e: 1 }, 300);
        return d;
      }, (d) => !!d.items?.length, freshOnly,
        { swr: true, warm: () => kvGet<any>(env.SCRAPE_DATA, `scrape:${u}`) });
    };
    /** the site's OWN search page (shape remembered per site by id: 1 request instead of 6-8 next time) */
const nativeSearchSite = async (site: string, query: string, freshOnly = false) => {
  if (!(await urlAllowed(env, site))) return null;
  const shapeKey = `shape/${await sha1Hex(site)}`;
  return native(`search/${await sha1Hex(site + "|" + query)}`, 300, async () => {
    const pref = await edgeGetJson(shapeKey);
    const { result, winner } = await searchOne(site, query, 40, typeof pref?.id === "string" ? pref.id : null);
    if (winner !== null) edgePutJson(shapeKey, { id: winner }, 7 * 86400);
    return result;
  }, (d) => !!d.items?.length, freshOnly);
};

    /** TAXONOMY: when the keyword is (or contains) a category / tag / star / studio name of this site, open that page's
     *  feed - this is what makes "milf", "ebony", a star's name or a studio find videos whose TITLE never says it.
     *  Order: pre-scraped feed in KV (free) -> live page (1 subrequest). Unknown keywords try the site's learnt URL shape. */
    const nativeTaxonomy = async (site: string, q: Query, tax: TaxEntry[], budget: { guesses: number }): Promise<any[]> => {
      const host = hostOfUrl(site);
      if (!host || !tax.length || !(await urlAllowed(env, site))) return [];
      const picks: { url: string; name: string; kind: string }[] =
        matchTaxonomy(tax, host, q, 2).map((m) => ({ url: m.entry.u, name: m.entry.n, kind: m.entry.k }));
      const exact = matchTaxonomy(tax, host, q, 1)[0]?.score >= 3;
      if (!exact && q.slug && budget.guesses > 0) {
        const sh = learnShapes(tax, host).find((x) => x.kind === "category" || x.kind === "tag");
        if (sh) {
          const url = `${sh.origin}${sh.prefix}${q.slug}${sh.slash ? "/" : ""}`;
          if (!picks.some((p) => p.url === url) && !(await edgeGetJson(`neg-guess/${await sha1Hex(url)}`))) { picks.push({ url, name: q.raw, kind: `${sh.kind}?` }); budget.guesses--; }
        }
      }
      const out: any[] = [];
      for (const p of picks.slice(0, 3)) {
        const guessed = p.kind.endsWith("?");
        let page: any = guessed ? null : await kvGet<any>(env.SCRAPE_DATA, `scrape:${p.url}`);
        if (!page?.items?.length) page = await nativePage(p.url, null).catch(() => null);
        // a guessed URL that redirected to the home page / a search page is not the taxonomy page: ignore it
        const real = !guessed || (page?.items?.length >= 4 && (() => { try { return new URL(page.page).pathname.toLowerCase().includes(q.slug.split("-")[0]); } catch { return false; } })());
        if (!page?.items?.length || !real) { if (guessed) edgePutJson(`neg-guess/${await sha1Hex(p.url)}`, { f: 1 }, 6 * 3600); continue; }
        const label = p.name;
        const items = page.items.map((it: any) => ({ ...it, _via: label, tags: it.tags?.length ? it.tags : p.kind.startsWith("tag") ? [label] : it.tags }));
        out.push({ ...page, items, count: items.length, site, query: q.raw, source: "taxonomy", via: label, taxonomy_kind: p.kind.replace("?", ""), search_url: p.url });
      }
      return out;
    };

    const nativeSearch = async (sites: string[], query: string, q: Query, indexHits: any[], freshOnly = false): Promise<Response | null> => {
      const tax = await loadTaxonomy(env.SCRAPE_DATA);
      const budget = { guesses: 4 };
      const per = await Promise.all(sites.slice(0, 8).map(async (x) => {
        const [site, taxo] = await Promise.all([nativeSearchSite(x, query, freshOnly).catch(() => null), nativeTaxonomy(x, q, tax, budget).catch(() => [])]);
        return [site, ...taxo].filter(Boolean) as any[];
      }));
      const rs = per.flat();
      if (!rs.length) return null;
      return respondSearch(rs, query, q, indexHits, "native");
    };
    /** one answer shape for every source: per-site results + ONE ranked list over title, tags, genres, stars, studios */
    const respondSearch = (rs: any[], query: string, q: Query, indexHits: any[], source: string): Response | null => {
      const combined = rankCombined(rs, q, indexHits);
      if (!combined.length) return null;
      const count = (f: (r: any) => boolean) => rs.filter(f).reduce((n, r) => n + (r.items?.length || 0), 0);
      return send({
        results: rs, query, combined, count: combined.length,
        sources: { site: count((r) => r.source !== "taxonomy"), taxonomy: count((r) => r.source === "taxonomy"), index: indexHits.length },
      }, source);
    };
    const nativeGuarded = async (u: string, k: string, seconds: number, run: () => Promise<any>, good: (d: any) => boolean, freshOnly = false,
                                 opts: { swr?: boolean; warm?: () => Promise<any | null>; negTtl?: number } = {}) =>
      (await urlAllowed(env, u)) ? native(k, seconds, run, good, freshOnly, opts) : null;

    /** stored metadata, else (live scraping on) read from the video page - shared + edge-cached by `native`, so each video is fetched once.
     *  Gives up after `ms`: the page that asked then finishes just that card later, the read itself keeps going and lands in the cache. */
    // `live` = how many live page reads this request may still start ({ left }), or a plain true / false.
    // BUG FIXED: the allowance used to be taken by the CALLER for every url, before the lookup - so the first cards of a list spent it even when their
    // metadata was already stored, and the cards that really needed a read were told "no live reads left" (answered null -> tags arrive seconds later).
    // It is now spent only here, by a card whose metadata is NOT stored.
    const metaOrLive = async (u: string, ms: number, live: boolean | { left: number; skipped?: string[] } = true): Promise<any | null> => {
      const stored = await metaLookup(u);
      if (stored || !nativeOn) return stored;
      if (typeof live === "boolean" ? !live : live.left-- <= 0) { if (typeof live !== "boolean") (live.skipped ||= []).push(u); return null; }   // skipped = never started (read allowance spent), not "slow": the page asks for it again in its next batch
      const read = nativeGuarded(u, `meta|${await sha1Hex(u)}`, 3600, () => fetchMetadata(u), (d: any) => !!(d.title || d.duration || (d.groups || []).length), false, { negTtl: META_NEG_TTL }).catch(() => null);
      // BUG FIXED: the answer below stops waiting after `ms`, but nothing kept the read itself alive: when the response was sent the runtime could cancel it,
      // so every read that missed `ms` was thrown away and the next request started it again from zero. waitUntil lets it finish and land in the cache.
      ctx.waitUntil(read.then(() => undefined));
      return await Promise.race([read, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
    };

    /** last resort for single-payload routes */
    const lkgOr = async (fallback: unknown) => {
      const stale = await edgeGetJson("lkg/" + routeKey);
      return stale ? send(stale, "stale-edge") : json(fallback, 200, headers);
    };

    try {
      switch (url.pathname) {
        case "/healthz":
          if (isGet) return json({ ok: true, live_backend: !!backend, mode: liveFirst ? "live-first" : "kv-first", native: nativeOn, ...(await freshness(env)) }, 200, headers);
          break;
        case "/api/status":
          if (isGet) return json(await freshness(env), 200, headers);
          break;

        case "/api/suggest": {
          // search-box dropdown: genres / tags / stars / studios / channels from EVERYTHING cached (taxonomy + search index + the klubnichka.live channel list).
          // ?r=1: a NEW random sample every call, spread over the websites. Typed: the best-fitting values. No scraping, KV only.
          if (!isGet) break;
          const text = (url.searchParams.get("q") || "").slice(0, 60);
          const fresh = url.searchParams.has("r");
          const cc = fresh ? "no-store" : "public, max-age=300";
          const sc = parseScope(url.searchParams.get("scope"));
          const grp = parseGroup(url.searchParams.get("group"));  // the General / BDSM chip: Home suggests only what belongs to it (no chip = everything)
          if (sc) {                                                // inside one section: only that section's tags / stars / studios
            const own = scopeRecords(await loadIndex(env.SCRAPE_DATA), sc);
            const scopedVideos = suggestKeywords(own, text, 10, fresh);
            return json({ q: text, scoped: sc.name, videos: scopedVideos, pornstars: [], networks: [], channels: [] }, 200, { ...headers, "Cache-Control": scopedVideos.length ? cc : "no-store" });   // an empty answer (KV hiccup) is not cached for minutes
          }
          // the live-TV list comes from another website: it may add channels but must NEVER hold back (or break) the suggestions, so it gets ~1 s
          const chanWait = grp === "bdsm" ? Promise.resolve(null) : Promise.race([channelsBundle().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1000))]);
          const [tax, idx, bundle] = await Promise.all([
            loadTaxonomy(env.SCRAPE_DATA),
            loadIndex(env.SCRAPE_DATA),
            chanWait,
          ]);
          ctx.waitUntil(directoryTick(env));                       // an empty / outdated directory fills itself in the background (never delays this answer)
          const taxG = taxForGroup(tax, grp), idxG = recordsForGroup(idx, grp);
          const answer = {
            q: text,
            group: grp || "all",
            videos: suggestTags(tagPool(taxG, idxG), text, 6, fresh),
            pornstars: suggestFacet(taxG, idxG, "model", text, 5, fresh),
            networks: suggestFacet(taxG, idxG, "studio", text, 5, fresh),
            categories: suggestPages(taxG, "category", text, 6, fresh),     // category pages of every website (one row per name, all its page urls)
            tagPages: suggestPages(taxG, "tag", text, 6, fresh),            // tag / genre pages of every website
            channels: grp === "bdsm" ? [] : suggestChannels(bundle, text, 5, fresh),   // live TV channels are General
          };
          const hasAny = answer.videos.length + answer.pornstars.length + answer.networks.length + answer.categories.length + answer.tagPages.length + answer.channels.length > 0;
          return json(answer, 200, { ...headers, "Cache-Control": hasAny ? cc : "no-store" });   // an empty answer (KV hiccup) is not cached for minutes
        }

        case "/api/directory": {
          // the section directory behind the Home search box: GET = status, ?warm=1 = read the next listing pages now (only while it is incomplete)
          if (!isGet) break;
          if (url.searchParams.has("warm")) ctx.waitUntil(directoryStep(env, 8).catch(() => undefined));
          else ctx.waitUntil(directoryTick(env));
          if (url.searchParams.has("full")) {
            // the whole directory in one answer: the page keeps it on the device and suggests / looks names up from it with no further request
            const tax = await loadTaxonomy(env.SCRAPE_DATA);
            const code: Record<string, string> = { category: "c", tag: "t", model: "m", studio: "s" };
            const e = tax.filter((x) => x && x.n && x.u && code[x.k]).slice(0, 20000).map((x) => [x.n, x.u, code[x.k], typeof x.c === "number" ? x.c : -1]);
            return json({ v: 1, ts: Date.now(), n: e.length, e }, 200, { ...headers, "Cache-Control": e.length ? "public, max-age=120" : "no-store" });
          }
          return json(await directoryStatus(env), 200, { ...headers, "Cache-Control": "no-store" });
        }

        case "/api/catalog-urls":
          if (isGet) {
            const d = await kvGet(env.SCRAPE_DATA, "catalog:urls");
            if (d) edgePutJson("lkg/catalog", d, LKG_TTL);
            return json(d || (await edgeGetJson("lkg/catalog")) || {}, 200, headers);
          }
          break;
        case "/api/fsv-4k":
          // FreeSexVideos' 4K video list (written by the scraper): lets the page tell 4K from 720p without opening each video
          if (isGet) {
            const out = { ...headers, "Content-Type": "application/json", "Cache-Control": "public, max-age=600" };
            const t = await kvText(env.SCRAPE_DATA, "fsv-4k", 600);              // the stored text goes out as it is: no parse + stringify of thousands of links per request
            if (t) { fsv4kLastText = t; return new Response(t, { status: 200, headers: out }); }
            const lkgObj = fsv4kLastText ? null : await edgeGetJson("lkg/fsv4k");
            const lkg4k = fsv4kLastText || (lkgObj ? JSON.stringify(lkgObj) : "");
            if (!lkg4k) return new Response(JSON.stringify({ entries: [], complete: false }), { status: 200, headers: { ...out, "Cache-Control": "no-store" } });   // nothing known: not cached for 10 min
            return new Response(lkg4k, { status: 200, headers: out });
          }
          break;
        case "/api/scrape": {
          if (!isPost) break;
          const b = await body<{ urls?: any[]; url?: string; fresh?: boolean; quality?: string }>();
          const raw = b.urls || (b.url ? [b.url] : []);
          const reqs = raw.map((u: any) => (typeof u === "string" ? { url: u, page_num: null } : { url: u?.url, page_num: u?.page_num ?? null })).filter((u: any) => u.url).slice(0, 12);
          if (!reqs.length) return err("No urls provided", 400, headers);
          const scrapeFresh = !!b.fresh;
          let qualityFilter = b.quality || url.searchParams.get("quality") || "";
          if (url.searchParams.get("4k") === "true") qualityFilter = "4K";

          const live = scrapeFresh ? null : await tryLive();
          if (live) return await with4kFirstResponse(env, live, qualityFilter);

          const nativeResults: (any | null)[] = nativeFirst ? await Promise.all(reqs.map((r) => nativePage(r.url, r.page_num, scrapeFresh).catch(() => null))) : reqs.map(() => null);
          const hits = await Promise.all(reqs.map((r, i) => (nativeResults[i] ? nativeResults[i] : (scrapeFresh ? null : kvGet(env.SCRAPE_DATA, `scrape:${r.url}`)))));
          if (!nativeFirst && nativeOn && hits.some((h) => !h || (h as any).error)) {
            const again = await Promise.all(reqs.map((r, i) => (hits[i] && !(hits[i] as any).error ? hits[i] : nativePage(r.url, r.page_num, scrapeFresh).catch(() => null))));
            again.forEach((a, i) => { if (a) hits[i] = a; });
          }
          if (hits.some((h) => !h || (h as any).error)) { const l = await missLive(); if (l) return await with4kFirstResponse(env, l, qualityFilter); }
          const ended = await Promise.all(hits.map(async (h: any, i) => (!h || h.error) && (reqs[i].page_num ?? 1) >= 2 && !!(await edgeGetJson("end/" + await pageKeyOf(reqs[i].url, reqs[i].page_num)).catch(() => null))));
          const results = await with4kFirst(env, hits.map((h: any, i) => {
            if (h && !h.error) return { ...h, page_num: reqs[i].page_num ?? h.page_num };
            if (ended[i]) return { page: reqs[i].url, items: [], count: 0, next_page: null, next_is_guess: false, page_num: reqs[i].page_num, end: true };   // the section has no such page: a definite end, never "not cached"
            if (!h) want({ t: "scrape", url: reqs[i].url, page_num: reqs[i].page_num });
            const first = (reqs[i].page_num ?? 1) <= 1;
            return h || { page: reqs[i].url, items: [], count: 0, next_page: null, page_num: reqs[i].page_num ?? 1, not_cached: true, ...(first ? { error: NOT_CACHED } : {}) };
          }), qualityFilter);
          if ((b as any).enrich) {          // finished cards: tags + clean names, from stored metadata or a short live read
            try { const live = { left: 12 }; return json({ results: await enrichResults(results, (u) => metaOrLive(u, 600, live)) }, 200, headers); } catch { /* plain listing */ }   // at most 12 live page reads per listing (subrequest limit); 350 ms / 6 reads (last commit) left most cards of a fresh page without tags
          }
          return json({ results }, 200, headers);
        }

        case "/api/metadata-batch": {      // up to 40 videos' stored metadata in one request: {results:{url:page|null}, pending:[...]}
          if (!isPost) break;
          const b = await body<{ urls?: string[]; budget?: number }>();
          const urls = [...new Set((b.urls || []).filter((u) => typeof u === "string" && u.trim()).map((u) => u.trim()))].slice(0, 40);
          if (!urls.length) return err("urls are required", 400, headers);
          const waitMs = Math.round(Math.max(0.5, Math.min(Number(b.budget) || 2.5, 8)) * 1000);   // the page sends its budget (2.5 s for cards on screen, 4 s for the rest); it was ignored before (Flask already honours it)
          const live: { left: number; skipped?: string[] } = { left: Math.max(4, Math.min(Number(env.META_LIVE_PER_REQUEST) || 12, 40)) };   // live page reads one request may start (subrequest limit: ~12 is safe on the free plan)
          const found = await Promise.all(urls.map((u) => metaOrLive(u, waitMs, live).catch(() => null)));
          const results: Record<string, any> = {}; const pending: string[] = [];
          urls.forEach((u, i) => { results[u] = found[i]; if (!found[i]) { pending.push(u); want({ t: "meta", url: u }); } });
          // deferred = the part of `pending` that was never started because this request's read allowance ran out. The page puts those straight into its
          // NEXT batch (a fresh allowance) instead of one slow single request each: a 24-card batch used to leave half of its cards on the slow path.
          return json({ results, pending, deferred: live.skipped || [] }, 200, headers);
        }

        case "/api/search": {
          if (!isPost) break;
          const b = await body<{ sites?: string[]; query?: string; scope?: any; fresh?: boolean; probe?: boolean; from?: { url?: string; num?: number } }>();
          const sites = (b.sites || []).filter(Boolean);
          const query = queryKey(b.query || "");
          const scope = parseScope(b.scope);
          const searchFresh = !!b.fresh;
          if (!query) return err("query is required", 400, headers);
          if (!scope && !sites.length) return err("sites and query are required", 400, headers);
          const q = parseQuery(query);

          // SCOPED: a keyword searched inside one section (pornstar / studio / network / category / tag / website). Answered from KV only:
          // the section's indexed videos (every website that has it) + its own cached listing pages. Never the sites' general search.
          if (scope) {
            try {
              const t0 = Date.now();
              const from = b.from && typeof b.from.url === "string" && /^https?:\/\//i.test(b.from.url) ? { url: b.from.url.slice(0, 500), num: Math.max(1, Number(b.from.num) || 1) } : null;
              const records = await loadIndex(env.SCRAPE_DATA);
              const hits = from ? [] : searchIndex(scopeRecords(records, scope), q, 300);   // the index answers first: instant, full metadata
              if (b.probe) {                                                              // instant answer for the page: the index only, no listing pages are read (the normal request does that)
                const combined = rankCombined([], q, hits);
                return send({ results: [], query, combined, count: combined.length, scoped: scope.name, probe: true, index_size: records.length }, "scope-probe");
              }
              const meta = indexByLink(records);
              const pageItems: any[] = [];
              let next = from ? from.url : scope.url, num = from ? from.num : 1, pages = 0;
              const MAX_PAGES = 16, BUDGET_MS = 5000;                                       // one answer reads a bounded part of the section; scope_next continues it
              while (next && pages < MAX_PAGES && Date.now() - t0 < BUDGET_MS) {
                let page: any = await kvGet<any>(env.SCRAPE_DATA, `scrape:${next}`);
                if (!page?.items?.length && nativeOn) page = await nativePage(next, from || pages ? num : null).catch(() => null);
                pages++;
                if (!page?.items?.length) { next = ""; break; }                              // nothing there: the section ends here (never ask for the same page again)
                for (const it of page.items) {
                  const rec = meta.get(String(it.link || "").split("?")[0]);                  // give the card the tags / stars / studios the index knows
                  pageItems.push({ ...it, _scopePage: true, page: it.page || page.page || scope.url,
                    tags: it.tags?.length ? it.tags : rec?.tg || [], categories: it.categories?.length ? it.categories : rec?.ct || [],
                    models: it.models?.length ? it.models : rec?.md || [], studios: it.studios?.length ? it.studios : rec?.st || [] });
                }
                num = (page.page_num || num) + 1;
                const following = page.next_page || "";
                next = following && following !== next ? following : "";
              }
              // ACCURATE: a listing video counts only when its title / tags / categories / stars / studios really match the keyword (no blanket trust)
              const combined = rankCombined([], q, [...hits, ...pageItems]);
              // listing videos with NO metadata at all and no keyword in the title cannot be judged here: the page checks a few of them itself
              const got = new Set(combined.map((c: any) => String(c.link || "").split("?")[0]));
              const unverified = pageItems.filter((it) => !got.has(String(it.link || "").split("?")[0]) && !it.tags.length && !it.categories.length && !it.models.length && !it.studios.length && !it.description).slice(0, 20);
              return send({ results: [], query, combined, unverified, count: combined.length, scoped: scope.name,
                scope_next: next ? { url: next, num } : null, scope_done: !next, scanned_pages: pages }, "scope");
            } catch {
              return send({ results: [], query, combined: [], count: 0, scoped: scope.name, scope_done: true }, "scope");
            }
          }

          // the local index answers instantly (no network): everything the scraper has seen, matched on title + tags + genres + stars + studios
          const indexRecords = await loadIndex(env.SCRAPE_DATA);
          const indexHits = searchIndex(indexRecords, q);
          if (b.probe) {                                                              // instant answer: what the saved index knows (title + tags + genres + stars + studios + description), nothing is scraped
            const combined = rankCombined([], q, indexHits);
            return send({ results: [], query, combined, count: combined.length, probe: true, index_size: indexRecords.length }, "index-probe");
          }

          const live = await tryLive();
          if (live) {
            // Flask only searches the sites' own search boxes: merge the index + taxonomy hits and re-rank so tags/genres count here too
            try {
              const flask = await live.clone().json() as any;
              const rs: any[] = Array.isArray(flask?.results) ? flask.results : [];
              const tax = await loadTaxonomy(env.SCRAPE_DATA);
              const extra = (await Promise.all(sites.slice(0, 8).map((x) => nativeTaxonomy(x, q, tax, { guesses: 0 }).catch(() => [])))).flat();
              const merged = respondSearch([...rs, ...extra], query, q, indexHits, "live");
              if (merged) return merged;
            } catch { /* keep Flask's own answer */ }
            return live;
          }
          if (nativeFirst) { const n = await nativeSearch(sites, query, q, indexHits); if (n) return n; }

          const all = await Promise.all(sites.map((s) => kvGet<any>(env.SCRAPE_DATA, `search:${s}:${query}`)));
          sites.forEach((s, i) => { if (!all[i] || all[i].error) want({ t: "search", site: s, query }); });
          const parts = all.filter((p) => p && !p.error) as any[];
          if (!parts.length) {
            const l = await missLive(); if (l) return l;
            if (nativeOn && !nativeFirst) { const n = await nativeSearch(sites, query, q, indexHits); if (n) return n; }
            // nothing cached for this exact (site, keyword) - but the index may know it from tags / genres / stars: answer from that
            const fromIndex = respondSearch([], query, q, indexHits, "index");
            if (fromIndex) return fromIndex;
            return lkgOr({ results: [], query, combined: [], count: 0, error: NOT_CACHED });
          }
          // cached per-site results are re-ranked together with the index (the scraper's old ranking only looked at titles)
          const rs = parts.flatMap((p) => p.results || []);
          const out = respondSearch(rs, query, q, indexHits, "kv");
          if (out) { edgePutJson("lkg/" + routeKey, await out.clone().json(), LKG_TTL); return out; }
          const legacy = { results: rs, query, combined: parts.flatMap((p) => p.combined || []), count: 0 };
          legacy.count = legacy.combined.length;
          return send(legacy, "kv");
        }

        case "/api/fsv-play": {
          // FreeSexVideos signs its /get_file/ links for the requesting IP. The Worker mints
          // them with its own cookies, follows each redirect, and returns the CDN URL. That CDN
          // URL plays on the viewer's device too; the browser streams directly from it, so no
          // video bytes pass through the Worker. No source page or source-site ads are shown.
          if (!isGet) break;
          const raw = (url.searchParams.get("url") || "").trim();
          let basePage: URL;
          try { basePage = new URL(raw); } catch { return err("valid url is required", 400, headers); }
          if (basePage.protocol !== "https:" || !/^(www\.)?freesexvideos\.xxx$/i.test(basePage.hostname) || !/^\/videos\//i.test(basePage.pathname)) {
            return err("unsupported url", 400, headers);
          }
          const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
          const pageHeaders = {
            "User-Agent": ua,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
          };
          const noStore = { ...headers, "Cache-Control": "no-store" };
          // Default: the video is streamed THROUGH this Worker (/api/fsv-stream), so the CDN sees the Worker's
          // IP and the site's Referer, not the viewer's. ?direct=1 hands out the bare CDN link instead.
          const direct = url.searchParams.get("direct") === "1";
          const proxied = (cdn: string) =>
            `${url.origin}/api/fsv-stream?src=${encodeURIComponent(cdn)}&ref=${encodeURIComponent(raw)}`;
          const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
          // Free Workers allow 50 subrequests per request: stop well before that.
          let subrequests = 0;
          const SUBREQUEST_BUDGET = 40;
          const cookieFor = (response: Response) => {
            const rawSet = typeof (response.headers as any).getSetCookie === "function"
              ? (response.headers as any).getSetCookie()
              : [response.headers.get("set-cookie")].filter(Boolean);
            return (rawSet as string[]).map((s) => String(s).split(";")[0]).filter(Boolean).join("; ");
          };
           // "..._720p.mp4", "..._720.mp4", "...-720p.mp4", ".../720p.mp4" all carry a quality; 0 = unknown.
           // FreeSexVideos 4K files are often named with "4k"/"uhd"/"2160" instead of a numeric height, so map
           // those tokens to 2160 too - otherwise a 4K file is sorted below 720p and never chosen.
           const heightOf = (src: string): number => {
             const m = src.split("?")[0].match(/[_\\-\\/](2160|1440|1080|720|480|576|540|360|240)p?m?\\.mp4/i);
             if (m) return Number(m[1]);
             const low = String(src || "").toLowerCase();
              if (/(^|[^a-z0-9])4k([^a-z0-9]|$)/.test(low) || low.includes("/4k/") || /[_\-\/]4k[_\-\.]/.test(low)) return 2160;
             if (/uhd/.test(low)) return 2160;
             if (/(^|[^a-z0-9])2k([^a-z0-9]|$)/.test(low)) return 1440;
             return 0;
           };
          // "1080p", "4K", "UHD", "Full HD", "HD" ... -> 2160 / 1080 / 720
          const heightOfLabel = (t: string): number => {
            const s = String(t || "").toLowerCase();
            const m = s.match(/(2160|1440|1080|720|576|540|480|360|240)/);
            if (m) return Number(m[1]);
            if (/4k|uhd/.test(s)) return 2160;
            if (/2k|qhd/.test(s)) return 1440;
            if (/full\s*hd|fhd/.test(s)) return 1080;
            if (/\bhd\b/.test(s)) return 720;
            return 0;
          };
          const pathKey = (u: string): string => {
            const m = String(u).replace(/function\/\d+\//, "").match(/\/get_file\/[^?'"\s]+/i);
            return m ? m[0].replace(/\/+$/, "") : "";
          };
          // KVS pages label every file ("video_alt_url_text: '1080p'"). The label is the truth when the file name says nothing.
           const labelsFromHtml = (html: string): Map<string, number> => {
             const out = new Map<string, number>();
             // KVS pages label every file ("video_url: '...' , video_url_text: '1080p'"). The label is the
             // truth when the file name says nothing. Match single- and double-quoted values, and allow the
             // label to sit a little further from its url than the original 600 chars.
             for (const m of html.matchAll(/(video_(?:alt_)?url\d*)\s*:\s*['"]([^'"]+)['"]\s*,[\s\S]{0,1200}?\1_text\s*:\s*['"]([^'"]+)['"]/gi)) {
               const h = heightOfLabel(m[3]);
               const k = pathKey(m[2]);
               if (h && k) out.set(k, h);
             }
             // Some KVS templates put the label before the url, or use a separate *_label field.
             for (const m of html.matchAll(/(video_(?:alt_)?url\d*)_text\s*:\s*['"]([^'"]+)['"][\s\S]{0,1200}?\1\s*:\s*['"]([^'"]+)['"]/gi)) {
               const h = heightOfLabel(m[2]);
               const k = pathKey(m[3]);
               if (h && k) if (!out.has(k)) out.set(k, h);
             }
             return out;
           };
          const qName = (h: number) => (h >= 2160 ? "4K" : h > 0 ? h + "p" : "Auto");
          // attempt 0 uses a cache-busting query on the page; if that returns nothing the next attempt
          // asks for the plain page (a site that redirects or 404s on unknown parameters still works)
          const parseSources = (html: string, base: string, cookie: string) => {
            const byQuality = new Map<number, string>();
            const labels = labelsFromHtml(html);
            for (const src of collectFromHtml(html, base)) {
              if (!/\/get_file\//i.test(src) || /[?&]download=/i.test(src)) continue;
              const height = labels.get(pathKey(src)) || heightOf(src);
              if (!byQuality.has(height)) byQuality.set(height, src);
            }
            return [...byQuality.entries()].map(([height, src]) => ({ src, height, cookie }));
          };
          const fetchSourceList = async (target: string, base: string) => {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 15000);
            try {
              subrequests++;
              const pr = await fetch(target, { headers: pageHeaders, redirect: "follow", signal: ac.signal });
              const cookie = cookieFor(pr);
              const html = await pr.text();
              return parseSources(html, base, cookie);
            } catch { return []; } finally { clearTimeout(timer); }
          };
          // STABILITY: the site does not always list every file on every page view (one view can show only
          // 720p + 480p while the next one also has 4K). Reading three views at once - plain page, cache-busted
          // page and the embed page - and merging them by quality means a missing 4K on one view no longer
          // decides what the viewer gets. Each link keeps the cookie of the page it came from.
          const readSources = async (_attempt: number) => {
            const plain = new URL(basePage.toString());
            const busted = new URL(basePage.toString());
            busted.searchParams.set("fsv_play", Date.now().toString(36) + Math.random().toString(36).slice(2, 7));
            const jobs = [fetchSourceList(plain.toString(), plain.toString()), fetchSourceList(busted.toString(), busted.toString())];
            const idm0 = basePage.pathname.match(/^\/videos\/(\d+)(?:\/|$)/i);
            if (idm0) { const emb = `${basePage.origin}/embed/${idm0[1]}/`; jobs.push(fetchSourceList(emb, emb)); }
            const merged = new Map<number, { src: string; height: number; cookie: string }>();
            for (const list of await Promise.all(jobs)) {
              for (const it of list) if (!merged.has(it.height)) merged.set(it.height, it);
            }
            // a file whose quality could not be read (0) only matters when nothing else is known
            if ([...merged.keys()].some((h) => h > 0)) merged.delete(0);
            return [...merged.values()];
          };
          const getRedirect = async (src: string, cookie: string) => {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 15000);
            try {
              subrequests++;
              return await fetch(src, {
                method: "GET",
                redirect: "manual",
                headers: {
                  "User-Agent": ua,
                  Referer: raw,
                  Range: "bytes=0-0",
                  ...(cookie ? { Cookie: cookie } : {}),
                },
                signal: ac.signal,
              });
            } finally { clearTimeout(timer); }
          };
          // Quality policy: 480p and below are never offered when a 720p+ file exists. 4K present -> 4K is the
          // start file; best available is 720p -> 720p only. (If nothing at 720p+ is known, keep what exists.)
          const hdOnly = <T extends { height: number }>(arr: T[]): T[] => {
            const hd = arr.filter((x) => (x.height || 0) >= 720);
            return hd.length ? hd : arr;
          };
          // ---- FAST PATH (default) --------------------------------------------------------------------------
          // One page fetch, no per-quality redirect minting: every quality is returned at once as a
          // /api/fsv-stream URL, and the stream request itself follows the site's /get_file/ redirect (so the
          // signature is minted by the very same Worker request that downloads the bytes). That removes the
          // 4-quality cap, the retry sleeps and the "1080p failed to mint so only 720p is offered" problem.
          if (!direct) {
            const fresh = url.searchParams.get("fresh") === "1";
            const ckey = basePage.origin + basePage.pathname;
            let items: { src: string; height: number; cookie: string }[] = [];
            const hit = fresh ? undefined : fsvPageCache.get(ckey);
            if (hit && hit.exp > Date.now()) items = hit.items;
            for (let attempt = 0; attempt < 3 && !items.length && subrequests < SUBREQUEST_BUDGET; attempt++) {
              if (attempt > 0) await wait(150 * attempt);
              try { items = await readSources(fresh ? attempt + 1 : attempt); } catch { /* try again */ }
            }
            if (items.length) {
              if (fsvPageCache.size > 200) fsvPageCache.clear();
              fsvPageCache.set(ckey, { exp: Date.now() + FSV_PAGE_TTL, items });
              const streamUrl = (get: string, ck: string) =>
                `${url.origin}/api/fsv-stream?get=${encodeURIComponent(get)}&ck=${encodeURIComponent(ck.slice(0, 1500))}&ref=${encodeURIComponent(raw)}`;
              const names = new Set<string>();
              const list: any[] = [];
              for (const it of hdOnly([...items].sort((a, b) => (b.height || 0) - (a.height || 0)))) {
                const name = qName(it.height);
                if (names.has(name)) continue;
                names.add(name);
                list.push({ src: streamUrl(it.src, it.cookie), type: "mp4", height: it.height, name });
              }
              // pre-mint the best file's CDN link so the first stream request starts straight away
              // (4K files are the slow ones to start; this takes the mint time off the viewer's wait)
              try {
                const top = hdOnly([...items].sort((a, b) => (b.height || 0) - (a.height || 0)))[0];
                const warm = top ? fsvMintCache.get(top.src) : undefined;
                if (top && (!warm || warm.exp <= Date.now()) && subrequests < SUBREQUEST_BUDGET) {
                  const rr = await getRedirect(top.src, top.cookie);
                  const loc = rr.headers.get("location");
                  try { await rr.body?.cancel(); } catch { /* ignore */ }
                  if (loc && /^30[12378]$/.test(String(rr.status))) {
                    const u = new URL(loc, top.src);
                    if (u.protocol === "http:") u.protocol = "https:";
                    if (/(^|\.)fpvcdn\.com$/i.test(u.hostname)) fsvMintCache.set(top.src, { exp: Date.now() + FSV_MINT_TTL, loc: u.toString() });
                  }
                }
              } catch { /* the stream request mints it itself */ }
              const idm = basePage.pathname.match(/^\/videos\/(\d+)(?:\/|$)/i);
              return json({
                detail_url: raw,
                video: list[0],
                all: list,
                embed: idm ? `${basePage.origin}/embed/${idm[1]}/` : null,
                lazy: true,
                retryable: false,
                error: null,
              }, 200, noStore);
            }
          }
          const out = new Map<number, any>();
          // The site's low-quality disk can answer the Worker with a legacy bare-fpvcdn redirect
          // (which the viewer cannot play). A fresh page session, or another try at its /get_file/
          // redirect, usually gets the normal d<node>.fpvcdn.com URL. Retry only the missing qualities.
          for (let attempt = 0; attempt < 4 && subrequests < SUBREQUEST_BUDGET; attempt++) {
            if (attempt > 0) await wait(250 * attempt);
            let items: any[] = [];
            try { items = await readSources(attempt); } catch { /* page fetch failed; try again below */ }
            if (!items.length) continue;
            const todo = hdOnly(items as { height: number }[] as any[]).filter((item: any) => !out.has(item.height)).slice(0, 4);
            if (!todo.length) break;
            await Promise.all(todo.map(async (item: any) => {
              try {
                // In direct mode, follow the /get_file/ redirect to get the final CDN URL.
                // Return the d<node>.fpvcdn.com URL (works from any IP), NOT the bare fpvcdn.com.
                // Browser plays directly — no Worker proxy, no IP mismatch.
                for (let n = 0; n < 2 && subrequests < SUBREQUEST_BUDGET; n++) {
                  const rr = await getRedirect(item.src, item.cookie);
                  const location = rr.headers.get("location");
                  if (!location || !/^30[12378]$/.test(String(rr.status))) continue;
                  let srcUrl: URL;
                  try { srcUrl = new URL(location, item.src); } catch { continue; }
                  // Bare fpvcdn.com checks IP → skip. d<node>.fpvcdn.com works from any IP.
                  if (srcUrl.hostname === "fpvcdn.com") continue;
                  if (srcUrl.protocol === "http:") srcUrl.protocol = "https:";
                  const directSrc = srcUrl.toString();
                  const proxySrc = proxied(directSrc);
                  out.set(item.height, {
                    src: direct ? directSrc : proxySrc,
                    fallback_src: proxySrc,   // always include proxy fallback
                    type: "mp4",
                    height: item.height,
                    name: qName(item.height),
                  });
                  break;
                }
              } catch { /* this try failed; the next page session may succeed */ }
            }));
            if (items.every((item: any) => out.has(item.height))) break;
          }
          let resolutionError: string | null = null;
          if (!out.size) {
            try {
              const resolved = await resolveVideo(basePage.toString(), true);
              resolutionError = resolved.error || null;
            } catch { /* leave the generic message */ }
          }
          // Highest quality first. Every quality is returned: if the best one fails on a viewer's device,
          // the page can step down to a lower one instead of retrying the same file forever.
          const all = hdOnly([...out.values()].sort((a, b) => (b.height || 0) - (a.height || 0)));
          const best = all[0] || null;
          // the site's own embedded player (last-resort fallback for the page)
          const idMatch = basePage.pathname.match(/^\/videos\/(\d+)(?:\/|$)/i);
          const embed = idMatch ? `${basePage.origin}/embed/${idMatch[1]}/` : null;
          return json({
            detail_url: raw,
            video: best,
            all,
            embed,
            retryable: !best,
            error: best ? null : (resolutionError || "No playable FreeSexVideos source right now"),
          }, 200, noStore);
        }

        case "/api/fsv-stream": {
          // Streams one FreeSexVideos file through the Worker (Range requests supported, so seeking works).
          // Two ways in:
          //   ?get=<freesexvideos /get_file/ url>&ck=<cookie>  -> this request follows the redirect itself, so the
          //                                                       signature and the download share one IP (default)
          //   ?src=<fpvcdn url>                                 -> an already minted CDN link (legacy / direct mode)
          // Only the site's own hosts are allowed: this is not an open proxy.
          if (!isGet && request.method !== "HEAD") break;
          const CDN_OK = /(^|\.)fpvcdn\.com$/i;
          const SITE_OK = /^(www\.)?freesexvideos\.xxx$/i;
          const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
          const bad = { ...headers, "Cache-Control": "no-store" };
          let ref = "https://www.freesexvideos.xxx/";
          try {
            const r = new URL((url.searchParams.get("ref") || "").trim());
            if (r.protocol === "https:" && SITE_OK.test(r.hostname)) ref = r.toString();
          } catch { /* default referer */ }
          const getRaw = (url.searchParams.get("get") || "").trim();
          const ck = (url.searchParams.get("ck") || "").slice(0, 2000);
          let getUrl: URL | null = null;
          let cdn: URL | null = null;
          if (getRaw) {
            try { getUrl = new URL(getRaw); } catch { return err("valid get is required", 400, headers); }
            if (getUrl.protocol !== "https:" || !SITE_OK.test(getUrl.hostname) || !/^\/get_file\//i.test(getUrl.pathname)) return err("unsupported get", 400, headers);
          } else {
            try { cdn = new URL((url.searchParams.get("src") || "").trim()); } catch { return err("valid src is required", 400, headers); }
            if (cdn.protocol !== "https:" && cdn.protocol !== "http:") return err("unsupported src", 400, headers);
            if (!CDN_OK.test(cdn.hostname)) return err("unsupported host", 400, headers);
            cdn.protocol = "https:";
          }
          // follow /get_file/ (max 4 hops) until the CDN host shows up
          const mint = async (): Promise<URL | null> => {
            let cur = new URL(getUrl!.toString());
            for (let hop = 0; hop < 4; hop++) {
              const mac = new AbortController();
              const mt = setTimeout(() => mac.abort(), 15000);
              let r: Response;
              try {
                r = await fetch(cur.toString(), {
                  method: "GET", redirect: "manual", signal: mac.signal,
                  headers: { "User-Agent": UA, Referer: ref, Range: "bytes=0-0", ...(ck ? { Cookie: ck } : {}) },
                });
              } catch { return null; } finally { clearTimeout(mt); }
              const loc = r.headers.get("location");
              try { await r.body?.cancel(); } catch { /* ignore */ }
              if (!loc || !/^30[12378]$/.test(String(r.status))) return null;
              let next: URL;
              try { next = new URL(loc, cur); } catch { return null; }
              if (next.protocol === "http:") next.protocol = "https:";
              if (CDN_OK.test(next.hostname)) return next;
              if (!SITE_OK.test(next.hostname)) return null;
              cur = next;
            }
            return null;
          };
          // ?dl=1&n=<file name>: the whole file as an attachment, so the browser's download manager saves it
          const isDl = url.searchParams.get("dl") === "1";
          const range = isDl ? null : request.headers.get("Range");
          let up: Response | null = null;
          const TRIES = 3;
          for (let attempt = 0; attempt < TRIES; attempt++) {
            if (getUrl) {
              const cached = attempt === 0 ? fsvMintCache.get(getRaw) : undefined;
              if (cached && cached.exp > Date.now()) cdn = new URL(cached.loc);
              else {
                fsvMintCache.delete(getRaw);
                const m = await mint();
                if (!m) { if (attempt === TRIES - 1) return err("could not mint the video link", 502, bad); continue; }
                cdn = m;
                if (fsvMintCache.size > 300) fsvMintCache.clear();
                fsvMintCache.set(getRaw, { exp: Date.now() + FSV_MINT_TTL, loc: m.toString() });
              }
            }
            const upHeaders: Record<string, string> = {
              "User-Agent": UA, Accept: "*/*", Referer: ref, Origin: new URL(ref).origin,
            };
            if (range && /^bytes=\d*-\d*(,\s*\d*-\d*)*$/i.test(range)) upHeaders.Range = range;
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 25000);   // waiting for the CDN's answer only, not the body (4K files answer slower)
            let r: Response | null = null;
            try {
              r = await fetch(cdn!.toString(), { method: request.method, headers: upHeaders, redirect: "follow", signal: ac.signal });
            } catch { r = null; } finally { clearTimeout(timer); }
            let finalHost = "";
            try { finalHost = new URL((r && r.url) || cdn!.toString()).hostname; } catch { /* keep empty */ }
            const ctype = ((r && r.headers.get("content-type")) || "").toLowerCase();
            const okResp = !!r && CDN_OK.test(finalHost) && r.status < 400 && !/text\/html|application\/json/.test(ctype);
            if (okResp) { up = r; break; }
            try { await r?.body?.cancel(); } catch { /* ignore */ }
            if (!getUrl || attempt === TRIES - 1) return err(r ? "CDN refused (" + r.status + ")" : "CDN unreachable", 502, bad);
            fsvMintCache.delete(getRaw);                       // the link may have expired: mint a new one once
          }
          if (!up) return err("CDN unreachable", 502, bad);
          const outH = new Headers(headers);
          for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
            const v = up.headers.get(h);
            if (v) outH.set(h, v);
          }
          if (!outH.has("content-type")) outH.set("content-type", "video/mp4");
          if (!outH.has("accept-ranges")) outH.set("accept-ranges", "bytes");
          outH.set("Cache-Control", "private, max-age=300");
          if (isDl) {
            const nm = (url.searchParams.get("n") || "video.mp4").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "video.mp4";
            outH.set("Content-Disposition", `attachment; filename="${nm.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(nm)}`);
            outH.set("Cache-Control", "no-store");
            outH.delete("content-range");
          }
          return new Response(request.method === "HEAD" ? null : up.body, { status: isDl ? 200 : up.status, headers: outH });
        }

        case "/api/resolve":
        case "/api/resolve-full": {
          if (!isPost) break;
          const b = await body<{ url?: string }>();
          if (!b.url) return err("url is required", 400, headers);
          const full = url.pathname === "/api/resolve-full";
          const live = await tryLive();
          if (live) return live;
          const prefix = full ? "resolve-full" : "resolve";
          const hasVideo = (d: any) => !!d?.video || !!d?.okru;
          const runNative = async () => nativeGuarded(b.url!, `${prefix}|${await sha1Hex(b.url!)}`, 300, async () => {
            if (full) return resolveFull(b.url!);
            const r = await resolveVideo(b.url!, true);
            return !r.video && !r.error ? resolveVideo(b.url!, false) : r;
          }, hasVideo, forced);
          // fresh:true means the client needs a link that plays NOW. Never answer it with the negative
          // cache, the last-known-good copy or KV: those links may be hours old and play nowhere.
          if (forced) {
            const n = await runNative();
            if (n && !n.error) return send(n, "native");
            return json({ video: null, error: (n && n.error) || "fresh resolve failed", retryable: true }, 200, headers);
          }
          const ranNative = nativeFirst;
          if (ranNative) { const n = await runNative(); if (n) return send(n, "native"); }
          const data = await kvGet(env.SCRAPE_DATA, `${prefix}:${b.url}`);
          if (data && hasVideo(data)) return send(data, "kv", ageOf(data));
          const l = await missLive(); if (l) return l;
          if (nativeOn && !ranNative) { const n = await runNative(); if (n) return send(n, "native"); }
          if (!data) want({ t: "resolve", url: b.url, full });
          return data ? json(data, 200, headers) : lkgOr({ video: null, error: NOT_CACHED });
        }

        case "/api/metadata": {
          if (!isPost) break;
          const b = await body<{ url?: string }>();
          const u = (b.url || "").trim();
          if (!u) return err("valid url is required", 400, headers);
          const shard = (await sha1Hex(u))[0];
          const bundle = await memoKV<{ items?: Record<string, any> }>(env.SCRAPE_DATA, `meta-shard:${shard}`, 5 * 60_000);   // parsed once per isolate, not per click
          const hit = bundle?.items?.[u] ?? (await kvGet<any>(env.SCRAPE_DATA, `meta:${u}`));
          if (hit && !forced) { const { _ts, ...meta } = hit; return send(meta, "kv"); }
          const live = await viaBackend(); if (live) return live;
          if (nativeOn) {
            const n = await nativeGuarded(u, `meta|${await sha1Hex(u)}`, 3600, () => fetchMetadata(u), (d) => !!(d.title || d.duration || (d.groups || []).length), false, { negTtl: META_NEG_TTL });
            if (n) return send(n, "native");
          }
          want({ t: "meta", url: u });          // not stored yet: the next scraper run fetches it into the metadata shards (and the search index)
          return lkgOr({ url: u, groups: [], error: NOT_CACHED });
        }

        // ---------------------------------------------------------------- live cams (never an error if ANY data exists)
        case "/api/livecams": {
          if (!isPost) break;
          const b = await body<{ url?: string }>();
          const key = `livecams:${b.url || "default"}`;
          const isDefault = key === CAMS_KEY;
          const live = await tryLive();
          if (live) return live;

          const sendText = (text: string, source: string, age: number | null) => {
            const o = new Response(text, { status: 200, headers: { ...headers, "Content-Type": "application/json" } });
            o.headers.set("X-Source", source);
            if (age !== null) o.headers.set("X-Cache-Age", String(age));
            return o;
          };
          /** keep ONE last-known-good copy at the edge; refreshed at most every 5 minutes (not on every hit) */
          const keepLkg = (text: string) => ctx.waitUntil((async () => {
            if (await edgeCache.match(ek("lkgm/" + routeKey)).catch(() => undefined)) return;
            await edgeCache.put(ek("lkgm/" + routeKey), new Response("1", { headers: { "Cache-Control": "public, max-age=300" } }));
            await edgeCache.put(ek("lkg/" + routeKey), new Response(text, { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${LKG_TTL}` } }));
          })().catch(() => undefined));

          const text = await kvText(env.SCRAPE_DATA, key, LIVE_EDGE_TTL);
          if (text && hasItemsText(text)) {
            const age = (() => { const t = tsOfText(text); return t === null ? null : Math.max(0, nowSec() - t); })();
            // stale-while-revalidate: answer now, refresh in the background
            if (isDefault && nativeOn && (age === null || age > CAMS_STALE)) ctx.waitUntil(refreshCams(env).then(() => undefined).catch(() => undefined));
            keepLkg(text);
            return sendText(text, "kv", age);
          }
          // KV empty / expired / only an error: the edge copy, then fetch right now
          const stale = await edgeCache.match(ek("lkg/" + routeKey)).catch(() => undefined);
          const staleText = stale ? await stale.text() : null;
          if (staleText && hasItemsText(staleText)) {
            if (isDefault && nativeOn) ctx.waitUntil(refreshCams(env).then(() => undefined).catch(() => undefined));
            return sendText(staleText, "stale-edge", null);
          }
          if (isDefault && nativeOn) {
            const fresh = await refreshCams(env);
            if (fresh?.items?.length) { keepLkg(JSON.stringify(fresh)); return send(fresh, "native", 0); }
          }
          const l = await missLive(); if (l) return l;
          ctx.waitUntil(dispatchGithub(env, "cams-missing").then(() => undefined));
          let errBody: any = { items: [], count: 0, error: NOT_CACHED };
          try { if (text) errBody = { ...JSON.parse(text), error: JSON.parse(text).error || NOT_CACHED }; } catch { /* keep default */ }
          return json(errBody, 200, headers);
        }

        // ---------------------------------------------------------------- live cams filters: ONLY Lemoncams categories + countries
        case "/api/livecams-filters": {
          if (!isPost) break;
          const live = await tryLive();                          // the Flask backend renders Lemoncams (the Worker cannot run a browser)
          if (live) return live;
          const key = "livecams:filters2";                       // new key: the old "livecams:filters" held fake tags / genres / hair / body
          const text = await kvText(env.SCRAPE_DATA, key, 3600);
          if (text) {
            const age = (() => { const t = tsOfText(text); return t === null ? null : Math.max(0, nowSec() - t); })();
            const o = new Response(text, { status: 200, headers: { ...headers, "Content-Type": "application/json" } });
            o.headers.set("X-Source", "kv");
            if (age !== null) o.headers.set("X-Cache-Age", String(age));
            return o;
          }
          type Row = { name: string; slug?: string | null; url?: string | null; count?: number | null; code?: string | null };
          const norm = (list: any): Row[] => {
            const out: Row[] = []; const seen = new Set<string>();
            for (const x of Array.isArray(list) ? list : []) {
              const r: Row | null = typeof x === "string" ? { name: x.trim() }
                : x && typeof x.name === "string" ? { name: x.name.trim(), slug: x.slug ?? null, url: x.url ?? null, count: typeof x.count === "number" ? x.count : null, code: x.code ?? null } : null;
              if (r && r.name && !seen.has(r.name.toLowerCase())) { seen.add(r.name.toLowerCase()); out.push(r); }
            }
            return out;
          };
          const fresh: any = await fetchLemoncamsFilters(env.LEMONCAMS_PROXY).catch(() => null);
          ctx.waitUntil(dispatchGithub(env, "filters-missing").then(() => undefined).catch(() => undefined));   // the GitHub scraper stores the real lists
          let categories = norm(fresh?.categories);
          let countries = norm(fresh?.countries);
          let derived = false;
          if (!categories.length || !countries.length) {
            // Lemoncams' own lists could not be read: fall back to the real values on the cams we already hold
            const cams: any = await kvGet<any>(env.SCRAPE_DATA, CAMS_KEY, LIVE_EDGE_TTL).catch(() => null);
            const cat = new Map<string, number>(); const ctry = new Map<string, { n: number; code: string | null }>();
            for (const c of cams?.items || []) {
              for (const n of c.categories || []) cat.set(n, (cat.get(n) || 0) + 1);
              if (c.country) { const e = ctry.get(c.country) || { n: 0, code: c.country_code || null }; e.n++; ctry.set(c.country, e); }
            }
            if (!categories.length) { categories = [...cat].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })); derived = derived || categories.length > 0; }
            if (!countries.length) { countries = [...ctry].sort((a, b) => b[1].n - a[1].n).map(([name, v]) => ({ name, count: v.n, code: v.code })); derived = derived || countries.length > 0; }
          }
          const payload = { categories, countries, derived, _ts: nowSec() };     // no tags / genres / hair colors / body types
          if (categories.length && countries.length && !derived) ctx.waitUntil(env.SCRAPE_DATA.put(key, JSON.stringify(payload), { expirationTtl: 86400 }).catch(() => undefined));
          return json(payload, 200, headers);
        }

        // ---------------------------------------------------------------- live TV channels (klubnichka.live, read by the Worker itself)
        // Same JSON as before ({page, items[], count, category, total_pages, next_page, categories[]}); Russian names arrive already translated.
        // No backend / KV bundle / GitHub scraper here any more: those still held the old xlivetv.com list.
        case "/api/channels": {
          if (!isPost) break;
          const b = await body<{ category?: string | null; page?: number }>();
          const cat = String(b.category || "all").trim().toLowerCase();
          const page = Math.max(1, Number(b.page) || 1);
          const nat = await channelsNative(cat, page);          // edge cache -> klubnichka.live -> last-known-good copy of the same list
          if (nat) return send(nat, "native", 0);
          if (page > 1) return json({ items: [], count: 0, next_page: null, page, end: true }, 200, headers);
          return json({ items: [], count: 0, error: "Live channels could not be loaded right now - try again in a moment" }, 200, headers);
        }

        case "/api/scrape-categories": {
          if (!isPost) break;
          const b = await body<{ url?: string; mode?: string; page_num?: number; fresh?: boolean }>();
          if (!b.url) return err("url is required", 400, headers);
          let mode = b.mode === "pornstars" ? "models" : b.mode || "categories";
          try { const p = new URL(b.url); if (p.hostname.endsWith("freesexvideos.xxx") && p.pathname.toLowerCase().startsWith("/models")) mode = "models"; } catch { /* keep */ }
          const fresh = !!b.fresh;
          let data: any = null;
          // Never serve stale KV data when the caller asks for fresh (catalog pages must show newest stars)
          if (!fresh) {
            const live = await tryLive(); if (live) return live;
            data = await kvGet(env.SCRAPE_DATA, `categories:${b.url}:${mode}:${b.page_num || 1}`);
            if (data && !(data as any).error) return send(data, "kv", ageOf(data));
          }
          const pn = b.page_num ?? null;
          const good = (d: any) => !!((d.categories || []).length || (d.sections || []).length || (d.models || []).length);
          const runNative = async () => nativeGuarded(b.url!, `cat|${await sha1Hex(`${b.url}|${mode}|${pn ?? 1}`)}`, mode === "models" || mode === "studios" ? 3600 : 900, () => scrapeListing(b.url!, mode, pn), good, fresh, { swr: true });   // star lists change slowly: 1 h edge copy (other listings 15 min)
          if (nativeFirst) { const n = await runNative(); if (n) return send(n, "native"); }
          const l = await missLive(); if (l) return l;
          if (nativeOn && !nativeFirst) { const n = await runNative(); if (n) return send(n, "native"); }
          if (!fresh && !data) want({ t: "categories", url: b.url, mode, page_num: b.page_num || 1 });
          return data ? json(data, 200, headers) : lkgOr({ categories: [], count: 0, error: NOT_CACHED });
        }

        case "/api/cam-thumb": {
          if (!isGet) break;
          const raw = (url.searchParams.get("u") || "").trim().replace(/[?&]_t=\d+$/, "");
          if (!raw) return err("u is required", 400, headers);
          let target: URL;
          try { target = new URL(raw); } catch { return err("bad url", 400, headers); }
          if (target.protocol !== "https:" || isBlockedHost(target.hostname)) return err("blocked url", 400, headers);
          const map = await memoKV<{ origins?: Record<string, string> }>(env.SCRAPE_DATA, "cam-thumb-origins", 60_000);
          const byHost = THUMB_REFERERS.find(([rx]) => rx.test(target.hostname))?.[1];
          // not an open proxy: only image hosts of the cam platforms / TV sites, URLs the scraper recorded, or allowed sites
          const known = !!map?.origins?.[raw] || !!byHost || (await urlAllowed(env, raw));
          if (!known) return err("host not allowed", 403, headers);
          const referer = map?.origins?.[raw] || byHost || target.origin + "/";
          const upstream = await fetch(target.toString(), {
            headers: { "User-Agent": "Mozilla/5.0", Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8", Referer: referer, Origin: referer.replace(/\/$/, "") },
            cf: { cacheTtl: 30, cacheEverything: true },
          } as RequestInit).catch(() => null);
          const type = (upstream?.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
          const len = Number(upstream?.headers.get("Content-Length") || 0);
          if (!upstream || !upstream.ok || !type.startsWith("image/") || len > 4_000_000) return new Response(null, { status: 404, headers: { ...headers, "Cache-Control": "public, max-age=30" } });
          return new Response(upstream.body, { status: 200, headers: { ...headers, "Content-Type": type, "Cache-Control": "public, max-age=30" } });
        }

      }
      return err("Not found", 404, headers);
    } catch (e) {
      // last line of defence: even an unexpected crash answers from the last-known-good copy when there is one
      const stale = await edgeGetJson("lkg/" + routeKey).catch(() => null);
      if (stale) return send(stale, "stale-edge");
      return err(e instanceof Error ? e.message : "Internal error", 500, headers);
    }
  },
};

export default {
  scheduled: worker.scheduled,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const res = await worker.fetchInner(request, env, ctx);
    try {
      if (request.method === "POST" && new URL(request.url).pathname === "/api/search") return await with4kSearchResponse(env, res);   // every search answer: 4K videos first
      if (request.method === "POST" && res.status === 200 && new URL(request.url).pathname === "/api/scrape-categories") {
        const copy = res.clone();                                                  // a section list served to the page is remembered for everyone (directory.ts)
        ctx.waitUntil(copy.json().then((d) => learnListing(env, ctx, d)).catch(() => undefined));
      }
    } catch { /* keep the answer as it is */ }
    return res;
  },
};
