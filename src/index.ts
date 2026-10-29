import { Env } from "../types";
import { scrapePage, searchOne, isBlockedHost, prioritize4k, is4kTagged, link4kKey, isLocaleVariantLink, isFlagCard } from "../scrape";
import { parseQuery, queryKey, loadIndex, loadTaxonomy, searchIndex, matchTaxonomy, learnShapes, rankCombined, memoKV, hostOfUrl, suggestFacet, suggestKeywords, suggestChannels, suggestTags, tagPool, parseScope, scopeRecords, type Query, type TaxEntry } from "../search";
import { scrapeListing } from "../listings";
import { resolveVideo, resolveFull, collectFromHtml } from "../resolve";
import { fetchMetadata } from "../metadata";
import { fetchLiveCams, fetchLemoncamsFilters } from "../cams";
import { fetchChannelsNative } from "../channels";
import { handleAuth, isAuthPath, authMaintenance } from "../auth";
import { handleAdmin, isAdminPath, isAdminRequest } from "../admin";
import { recordVisit, visitsMaintenance } from "../visits";
import { signupBlocked, signupRecord, signupMaintenance } from "../signup";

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
//   * watchdog: the cron starts the GitHub scraper workflow when channels/cams/wanted-queue are stale
//   * negative caching (45 s) so a blocked site isn't hammered, in-flight de-duplication, per-IP rate limit
//   * SSRF protection: user-supplied URLs must belong to known sources (see ALLOWED_HOSTS)
//   * misses are queued (`wanted:queue`) so the next scraper run fetches exactly what visitors asked for
//
// KV keys (must match scraper_kv.py):
//   scrape:{url}   search:{site}:{query}   categories:{url}:{mode}:{page}   livecams:{url|default}
//   channels-bundle:{category|all} -> {pages:{"1":{..}}}   resolve:{url} / resolve-full:{url}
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
const CHANNELS_STALE = 8 * 60 * 60;       // ask GitHub for a channel refresh when older than this
const KV_LONG = 30 * 86400;               // Worker-written KV entries live 30 days
const LKG_TTL = 3 * 86400;
const NEG_TTL = 45;
// FreeSexVideos playback caches (per Worker isolate; losing them only costs one extra page fetch / redirect)
const fsvPageCache = new Map<string, { exp: number; items: { src: string; height: number; cookie: string }[] }>();
const fsvMintCache = new Map<string, { exp: number; loc: string }>();
const FSV_PAGE_TTL = 10 * 60_000;
const FSV_MINT_TTL = 4 * 60_000;

const LIVE_TTL: Record<string, number> = {
  "/api/scrape": 600, "/api/search": 300, "/api/resolve": 300, "/api/resolve-full": 300,
  "/api/metadata": 3600, "/api/livecams": 60, "/api/channels": 120, "/api/scrape-categories": 900, "/api/livecams-filters": 60,
};
const LIVE_TIMEOUT: Record<string, number> = {
  "/api/scrape": 28000, "/api/search": 28000, "/api/resolve": 20000, "/api/resolve-full": 25000,
  "/api/metadata": 15000, "/api/livecams": 20000, "/api/channels": 20000, "/api/scrape-categories": 25000, "/api/livecams-filters": 30000,
};
// the ONLY sites the Worker will scrape: the 4 video sites, the cam site and live TV (more only via ALLOWED_HOSTS)
const BUILTIN_HOSTS = ["superporn.com", "pornvideobb.com", "freesexvideos.xxx", "bdsmhole.com", "lemoncams.com", "xlivetv.com"];
// image CDNs that need the platform's own Referer (used when the scraper's origin map is missing/stale)
const THUMB_REFERERS: [RegExp, string][] = [
  [/doppiocdn|strpst|stripcdn|stripchat/i, "https://stripchat.com/"],
  [/mmcdn|highwebmedia|chaturbate/i, "https://chaturbate.com/"],
  [/xcdnpro|cam4/i, "https://www.cam4.com/"],
  [/camsoda/i, "https://www.camsoda.com/"],
  [/lemoncams/i, "https://www.lemoncams.com/"],
  [/xlivetv/i, "https://xlivetv.com/"],
];

// ------------------------------------------------------------------------------------------------ 4K priority
/** Mark FreeSexVideos videos from the scraper's 4K list as 4K, then put every 4K-tagged video first in each listing page. Cached / live /
 *  Flask answers pass through here too, so the order is the same whichever source answered. Never throws: on any problem the data is left as it is. */
async function with4kFirst(env: Env, results: any[], global4kOnly = false): Promise<any[]> {
  try {
    let known: Set<string> | undefined;
    const d: any = await kvGet(env.SCRAPE_DATA, "fsv-4k", 600);
    if (d && Array.isArray(d.entries) && d.entries.length) known = new Set<string>(d.entries.map((e: any) => link4kKey(typeof e === "string" ? e : e?.link || "")));
    return results.map((r: any) => {
      if (!r || !Array.isArray(r.items)) return r;
      // language / country switcher links (flag + country name) are not videos: also removed from pages cached before this fix
      const clean = r.items.filter((it: any) => !(it && it.link && (isLocaleVariantLink(it.link, r.page) || isFlagCard(it))));
      if (clean.length !== r.items.length) r = { ...r, items: clean, count: clean.length };
      if (r.items.length < 2) return r;
      const items = r.items.map((it: any) => (it && !it.is_4k && is4kTagged(it, known) ? { ...it, quality: "4K", is_4k: true } : it));

      // Note: Global 4K filtering is now done entirely client-side
      // to avoid server-side filtering issues with section hiding
      return { ...r, items: prioritize4k(items) };
    });
  } catch { return results; }
}
/** Same for an already-built Response (the live backend's answer): only a JSON body with `results` is touched. */
async function with4kFirstResponse(env: Env, res: Response, global4kOnly = false): Promise<Response> {
  try {
    const data: any = await res.clone().json();
    if (!data || !Array.isArray(data.results)) return res;
    const h = new Headers(res.headers); h.delete("Content-Length");
    return new Response(JSON.stringify({ ...data, results: await with4kFirst(env, data.results, global4kOnly) }), { status: res.status, headers: h });
  } catch { return res; }
}

// ------------------------------------------------------------------------------------------------ helpers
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
    const anyData = d.results.some((r: any) => r && ((r.items || []).length || (r.categories || []).length));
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
  const ch = await kvGet<any>(env.SCRAPE_DATA, "channels-bundle:all", 60);
  const status = await kvGet<any>(env.CACHE, "scrape-status", 60);
  const wanted = await kvGet<any>(env.CACHE, WANTED_KEY, 60);
  return {
    livecams: { items: cams?.items?.length || 0, age_s: ageOf(cams) },
    channels: { pages: Object.keys(ch?.pages || {}).length, age_s: ageOf(ch) },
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
  const chStale = !f.channels.pages || f.channels.age_s === null || f.channels.age_s > CHANNELS_STALE;
  if (chStale || camsStillStale) await dispatchGithub(env, chStale ? "channels-stale" : "cams-stale");
  else if (f.wanted_queue > 0) await dispatchGithub(env, "wanted-queue");
}

// ----------------------------------------------------------------------------------------------- the Worker
export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(maintenance(env).catch(() => undefined));
    ctx.waitUntil(authMaintenance(env));
    ctx.waitUntil(signupMaintenance(env));
    ctx.waitUntil(visitsMaintenance(env));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const headers = corsHeaders(request.headers.get("Origin"));
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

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

    const backend = (env.BACKEND_URL || "").replace(/\/$/, "");
    const liveFirst = !!backend && (env.MODE || "live").toLowerCase() !== "kv";
    const nativeOn = (env.LIVE_SCRAPE || "on").toLowerCase() !== "off";
    const nativeFirst = nativeOn && (env.MODE || "live").toLowerCase() !== "kv";
    const ttl = LIVE_TTL[url.pathname] ?? 120;
    const forced = (() => { try { const j = JSON.parse(bodyText || "{}"); return !!(j.force || j.fresh); } catch { return false; } })();
    const routeKey = `${url.pathname}/${await sha1Hex(bodyText + "|" + url.search)}`;

    const edgeCache = (caches as any).default as Cache;
    const ek = (k: string) => new Request(`https://edge-cache.invalid/${k}`);
    const edgeGetJson = async (k: string): Promise<any | null> => { try { const h = await edgeCache.match(ek(k)); return h ? await h.json() : null; } catch { return null; } };
    const edgePutJson = (k: string, data: unknown, seconds: number) =>
      ctx.waitUntil(edgeCache.put(ek(k), new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${seconds}` } })).catch(() => undefined));
    /** short-lived answer + a long-lived last-known-good copy */
    const remember = (k: string, data: unknown, seconds: number) => { edgePutJson(k, data, seconds); edgePutJson("lkg/" + k, data, LKG_TTL); };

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
      if (!backend) return null;
      // Never serve API responses from the edge cache: every user must get the newest data.
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), LIVE_TIMEOUT[url.pathname] ?? 20000);
      try {
        const r = await fetch(backend + url.pathname + url.search, { method: request.method, headers: { "Content-Type": "application/json" }, body: isPost ? bodyText : undefined, signal: ac.signal });
        if (!r.ok) return null;
        const text = await r.text();
        let parsed: any; try { parsed = JSON.parse(text); } catch { return null; }
        if (!isGoodPayload(parsed)) return null;
        // keep a last-known-good copy for when the origin is down, but do NOT edge-cache live answers
        edgePutJson("lkg/" + routeKey, parsed, LKG_TTL);
        const out = withCors(new Response(text, { headers: { "Content-Type": "application/json" } }));
        out.headers.set("X-Source", "live");
        return out;
      } catch { return null; } finally { clearTimeout(timer); }
    };
    const tryLive = async () => (liveFirst ? viaBackend() : null);
    const missLive = async () => (liveFirst ? null : viaBackend());

    // ---- misses are queued for the scraper ------------------------------------------------------
    const want = (item: { t: string; [k: string]: any }) => {
      ctx.waitUntil((async () => {
        try {
          const q = (await env.CACHE.get(WANTED_KEY, { type: "json" })) as { day?: string; n?: number; items?: any[] } | null;
          const today = new Date().toISOString().slice(0, 10);
          const cur = { day: today, n: q && q.day === today ? q.n || 0 : 0, items: q?.items || [] };
          const id = JSON.stringify(item);
          if (cur.items.some((x) => JSON.stringify(x) === id) || cur.n >= WANTED_PER_DAY) return;
          cur.items.push(item);
          if (cur.items.length > WANTED_MAX) cur.items.splice(0, cur.items.length - WANTED_MAX);
          cur.n += 1;
          await env.CACHE.put(WANTED_KEY, JSON.stringify(cur), { expirationTtl: 3 * 86400 });
        } catch { /* best effort */ }
      })());
    };

    // ---- native scraping (the Worker fetches the sites itself) ------------------------------------
    const rateLimited = async (): Promise<boolean> => {
      const limit = Math.max(10, Number(env.RATE_PER_MIN) || 90);
      const ip = request.headers.get("CF-Connecting-IP") || "anon";
      const k = ek(`rl/${ip}/${Math.floor(Date.now() / 60000)}`);
      const hit = await edgeCache.match(k).catch(() => undefined);
      const n = hit ? Number(await hit.text()) || 0 : 0;
      if (n >= limit) return true;
      ctx.waitUntil(edgeCache.put(k, new Response(String(n + 1), { headers: { "Cache-Control": "public, max-age=70" } })).catch(() => undefined));
      return false;
    };
    /** edge cache -> (negative cache / rate limit) -> scrape once -> keep result; on failure fall back to the last-known-good copy.
        freshOnly skips every cache/stale path: a retry must scrape, or report failure, never replay a dead link. */
    const native = async (k: string, seconds: number, run: () => Promise<any>, good: (d: any) => boolean, freshOnly = false): Promise<any | null> => {
      if (!freshOnly && !forced) { const c = await edgeGetJson(k); if (c) return c; }
      if (!freshOnly && ((await edgeGetJson("neg/" + k)) || (await rateLimited()))) return edgeGetJson("lkg/" + k);
      const d = await once(k, () => run().catch(() => null));
      if (d && !d.error && good(d)) { remember(k, d, seconds); return d; }
      if (!freshOnly) edgePutJson("neg/" + k, { f: 1 }, NEG_TTL);
      return freshOnly ? null : edgeGetJson("lkg/" + k);
    };
    const nativePage = async (u: string, pageNum: number | null, freshOnly = false) =>
      (await urlAllowed(env, u)) ? native(`page/${await sha1Hex(u + "|" + (pageNum ?? ""))}`, 600, () => scrapePage(u, 80, pageNum), (d) => !!d.items?.length, freshOnly) : null;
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
    const nativeGuarded = async (u: string, k: string, seconds: number, run: () => Promise<any>, good: (d: any) => boolean, freshOnly = false) =>
      (await urlAllowed(env, u)) ? native(k, seconds, run, good, freshOnly) : null;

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
          // search-box dropdown: genres / tags / stars / studios / channels from EVERYTHING cached (taxonomy + search index + channel bundle).
          // ?r=1: a NEW random sample every call, spread over the websites. Typed: the best-fitting values. No scraping, KV only.
          if (!isGet) break;
          const text = (url.searchParams.get("q") || "").slice(0, 60);
          const fresh = url.searchParams.has("r");
          const cc = fresh ? "no-store" : "public, max-age=300";
          const sc = parseScope(url.searchParams.get("scope"));
          if (sc) {                                                // inside one section: only that section's tags / stars / studios
            const own = scopeRecords(await loadIndex(env.SCRAPE_DATA), sc);
            return json({ q: text, scoped: sc.name, videos: suggestKeywords(own, text, 10, fresh), pornstars: [], networks: [], channels: [] }, 200, { ...headers, "Cache-Control": cc });
          }
          const [tax, idx, bundle] = await Promise.all([
            loadTaxonomy(env.SCRAPE_DATA),
            loadIndex(env.SCRAPE_DATA),
            memoKV<{ pages?: Record<string, any> }>(env.SCRAPE_DATA, "channels-bundle:all", 5 * 60_000),
          ]);
          return json({
            q: text,
            videos: suggestTags(tagPool(tax, idx), text, 6, fresh),
            pornstars: suggestFacet(tax, idx, "model", text, 5, fresh),
            networks: suggestFacet(tax, idx, "studio", text, 5, fresh),
            channels: suggestChannels(bundle, text, 5, fresh),
          }, 200, { ...headers, "Cache-Control": cc });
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
            const d = await kvGet(env.SCRAPE_DATA, "fsv-4k", 600);
            if (d) edgePutJson("lkg/fsv4k", d, LKG_TTL);
            return json(d || (await edgeGetJson("lkg/fsv4k")) || { entries: [], complete: false }, 200, { ...headers, "Cache-Control": "public, max-age=600" });
          }
          break;
        case "/api/scrape": {
          if (!isPost) break;
          const b = await body<{ urls?: any[]; url?: string; fresh?: boolean }>();
          const raw = b.urls || (b.url ? [b.url] : []);
          const reqs = raw.map((u: any) => (typeof u === "string" ? { url: u, page_num: null } : { url: u?.url, page_num: u?.page_num ?? null })).filter((u: any) => u.url).slice(0, 12);
          if (!reqs.length) return err("No urls provided", 400, headers);
          const scrapeFresh = !!b.fresh;
          const global4kOnly = url.searchParams.get("4k") === "true";

          const live = await tryLive();
          if (live) return await with4kFirstResponse(env, live, global4kOnly);

          const nativeResults: (any | null)[] = nativeFirst ? await Promise.all(reqs.map((r) => nativePage(r.url, r.page_num, scrapeFresh).catch(() => null))) : reqs.map(() => null);
          const hits = await Promise.all(reqs.map((r, i) => (nativeResults[i] ? nativeResults[i] : (scrapeFresh ? null : kvGet(env.SCRAPE_DATA, `scrape:${r.url}`)))));
          if (!nativeFirst && nativeOn && hits.some((h) => !h || (h as any).error)) {
            const again = await Promise.all(reqs.map((r, i) => (hits[i] && !(hits[i] as any).error ? hits[i] : nativePage(r.url, r.page_num, scrapeFresh).catch(() => null))));
            again.forEach((a, i) => { if (a) hits[i] = a; });
          }
          if (hits.some((h) => !h || (h as any).error)) { const l = await missLive(); if (l) return await with4kFirstResponse(env, l, global4kOnly); }
          const results = await with4kFirst(env, hits.map((h: any, i) => {
            if (h && !h.error) return { ...h, page_num: reqs[i].page_num ?? h.page_num };
            if (!h) want({ t: "scrape", url: reqs[i].url, page_num: reqs[i].page_num });
            const first = (reqs[i].page_num ?? 1) <= 1;
            return h || { page: reqs[i].url, items: [], count: 0, next_page: null, page_num: reqs[i].page_num ?? 1, not_cached: true, ...(first ? { error: NOT_CACHED } : {}) };
          }), global4kOnly);
          return json({ results }, 200, headers);
        }

        case "/api/search": {
          if (!isPost) break;
          const b = await body<{ sites?: string[]; query?: string; scope?: any; fresh?: boolean }>();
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
              const hits = searchIndex(scopeRecords(await loadIndex(env.SCRAPE_DATA), scope), q, 300);
              const pageItems: any[] = [];
              let next = scope.url, num = 1;
              for (let i = 0; i < 24 && next; i++) {   // search up to 24 pages of the section (matches web search limit)
                let page: any = await kvGet<any>(env.SCRAPE_DATA, `scrape:${next}`);
                if (!page?.items?.length && i === 0) page = await nativePage(next, null).catch(() => null);
                if (!page?.items?.length) break;
                for (const it of page.items) pageItems.push({ ...it, page: it.page || page.page || scope.url });
                num = (page.page_num || i + 1) + 1;
                next = page.next_page || "";
              }
              // Listing page items are from the section itself - trust them, don't filter by relevance
              const combined = rankCombined([], q, [...hits, ...pageItems.map(it => ({ ...it, _trusted: true }))]);
              return send({ results: [], query, combined, count: combined.length, scoped: scope.name, scope_next: next ? { url: next, num } : null }, "scope");
            } catch {
              return send({ results: [], query, combined: [], count: 0, scoped: scope.name }, "scope");
            }
          }

          // the local index answers instantly (no network): everything the scraper has seen, matched on title + tags + genres + stars + studios
          const indexHits = searchIndex(await loadIndex(env.SCRAPE_DATA), q);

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
                for (let n = 0; n < 2 && subrequests < SUBREQUEST_BUDGET; n++) {
                  const rr = await getRedirect(item.src, item.cookie);
                  const location = rr.headers.get("location");
                  if (!location || !/^30[12378]$/.test(String(rr.status))) continue;
                  let srcUrl: URL;
                  try { srcUrl = new URL(location, item.src); } catch { continue; }
                  // This host checks the IP signed into the URL and answers the viewer "Wrong IP";
                  // the d<node>.fpvcdn.com hosts do not. Never hand out the bare host.
                  // (when proxying, the Worker itself fetches it, from the same network that was signed, so it is fine)
                  if (direct && srcUrl.hostname === "fpvcdn.com") continue;
                  // a plain-http CDN link is blocked as mixed content on the https page
                  if (srcUrl.protocol === "http:") srcUrl.protocol = "https:";
                  out.set(item.height, {
                    src: direct ? srcUrl.toString() : proxied(srcUrl.toString()),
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
          const range = request.headers.get("Range");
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
          return new Response(request.method === "HEAD" ? null : up.body, { status: up.status, headers: outH });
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
            const n = await nativeGuarded(u, `meta|${await sha1Hex(u)}`, 3600, () => fetchMetadata(u), (d) => !!(d.title || d.duration || (d.groups || []).length));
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

        // ---------------------------------------------------------------- live TV channels (bundle, stale-forever)
        case "/api/channels": {
          if (!isPost) break;
          const b = await body<{ category?: string | null; page?: number }>();
          const cat = b.category || "all";
          const page = Math.max(1, Number(b.page) || 1);
          const live = await tryLive();
          if (live) return live;

          const bundle = await memoKV<{ pages?: Record<string, any>; _ts?: number }>(env.SCRAPE_DATA, `channels-bundle:${cat}`, LIVE_EDGE_TTL * 1000);
          const age = ageOf(bundle);
          if (bundle?.pages && Object.keys(bundle.pages).length) {
            if (cat === "all" && (age === null || age > CHANNELS_STALE)) ctx.waitUntil(dispatchGithub(env, "channels-stale").then(() => undefined));
            const pg = bundle.pages[String(page)];
            if (pg && !pg.error) { edgePutJson(`lkg/channels/${cat}/${page}`, pg, LKG_TTL); return send(pg, "kv", age); }
            // asked past the last scraped page = end of the list (never an error while we hold data)
            return send({ items: [], count: 0, next_page: null, page, end: true }, "kv", age);
          }
          const legacy = await kvGet<any>(env.SCRAPE_DATA, `channels:${cat}:${page}`, LIVE_EDGE_TTL);
          if (legacy && !legacy.error) return send(legacy, "kv");
          const stale = await edgeGetJson(`lkg/channels/${cat}/${page}`);
          if (stale) return send(stale, "stale-edge");
          // nothing from the scraper yet: fetch xlivetv.com right here (Cloudflare's network), then keep it in KV
          if (nativeOn) {
            const nat = await native(`channels/${cat}/${page}`, 600, () => fetchChannelsNative(cat === "all" ? null : cat, page), (d) => !!d.items?.length || !!d.end);
            if (nat) {
              if (nat.items?.length) ctx.waitUntil(env.SCRAPE_DATA.put(`channels:${cat}:${page}`, JSON.stringify({ ...nat, _ts: nowSec() }), { expirationTtl: 12 * 3600 }).catch(() => undefined));
              return send(nat, "native", 0);
            }
          }
          const l = await missLive(); if (l) return l;
          want({ t: "channels", category: cat === "all" ? null : cat, page });
          ctx.waitUntil(dispatchGithub(env, "channels-missing").then(() => undefined));
          if (page > 1) return json({ items: [], count: 0, next_page: null, page, end: true }, 200, headers);
          return json({ items: [], count: 0, error: NOT_CACHED }, 200, headers);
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
          const runNative = async () => nativeGuarded(b.url!, `cat|${await sha1Hex(`${b.url}|${mode}|${pn ?? 1}`)}`, mode === "models" ? 3600 : 900, () => scrapeListing(b.url!, mode, pn), good, fresh);   // star lists change slowly: 1 h edge copy (other listings 15 min)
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
