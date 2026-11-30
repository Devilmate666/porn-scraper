// ---------------------------------------------------------------------------------------------------------
// Visitors: (1) a first-party counter kept in D1 (always works), (2) Cloudflare's own analytics read through the
// GraphQL Analytics API (needs CF_ANALYTICS_TOKEN, see AUTH.md). Both are shown in the admin panel (admin.ts).
//
//   POST /api/hit            public, called once per browser session by index.html -> 204
//   /api/admin/visitors      { days }  -> { days[], today, range, online, countries[] }       (admin.ts)
//   /api/admin/cf-analytics  { days }  -> { worker, web, zone }  each { ok, ... } or { ok:false, error }   (admin.ts)
// ---------------------------------------------------------------------------------------------------------
import { Env } from "./types";

const nowS = () => Math.floor(Date.now() / 1000);
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const BOT_RX = /bot|crawl|spider|slurp|preview|headless|monitor|uptime|curl|wget|python|httpclient|facebookexternalhit|lighthouse/i;
const KEEP_DAYS = 90;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function visitorId(env: Env, ip: string, ua: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode((env.AUTH_SECRET || "pa") + "|visit"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(ip + "|" + ua))).slice(0, 24);
}

/** count one page load (best effort: never throws, never blocks the page) */
export async function recordVisit(env: Env, request: Request): Promise<void> {
  try {
    if (!env.DB) return;
    const ua = request.headers.get("User-Agent") || "";
    if (!ua || BOT_RX.test(ua)) return;
    const ip = request.headers.get("CF-Connecting-IP") || "";
    if (!ip) return;
    const t = nowS();
    const country = String((request as any).cf?.country || request.headers.get("CF-IPCountry") || "").slice(0, 2).toUpperCase();
    const vid = await visitorId(env, ip, ua.slice(0, 200));
    // a repeat inside 20 s is ignored (no write): reloads in a row cannot flood the database
    await env.DB.prepare(
      `INSERT INTO visits(day, vid, country, n, first, last) VALUES(?1, ?2, ?3, 1, ?4, ?4)
       ON CONFLICT(day, vid) DO UPDATE SET n = visits.n + 1, last = excluded.last WHERE visits.last < excluded.last - 20`)
      .bind(dayOf(Date.now()), vid, country, t).run();
  } catch { /* the table is created by migration 0006; until then nothing is counted */ }
}

export async function visitsMaintenance(env: Env): Promise<void> {
  if (!env.DB) return;
  try { await env.DB.prepare(`DELETE FROM visits WHERE day < ?1`).bind(dayOf(Date.now() - KEEP_DAYS * 86400_000)).run(); } catch { /* best effort */ }
}

const clampDays = (d: unknown, max = KEEP_DAYS) => Math.min(max, Math.max(1, Math.floor(Number(d)) || 7));

export async function visitorStats(env: Env, daysIn: unknown) {
  const db = env.DB!;
  const days = clampDays(daysIn);
  const since = dayOf(Date.now() - (days - 1) * 86400_000);
  const today = dayOf(Date.now());
  try {
    const per = await db.prepare(`SELECT day, COUNT(*) AS visitors, SUM(n) AS views FROM visits WHERE day >= ?1 GROUP BY day ORDER BY day`)
      .bind(since).all<{ day: string; visitors: number; views: number }>();
    const map = new Map((per.results || []).map((r) => [r.day, r]));
    const series: { day: string; visitors: number; views: number }[] = [];
    for (let i = days - 1; i >= 0; i--) {                       // every day of the range, zeros included
      const d = dayOf(Date.now() - i * 86400_000), r = map.get(d);
      series.push({ day: d, visitors: r?.visitors || 0, views: r?.views || 0 });
    }
    const range = await db.prepare(`SELECT COUNT(DISTINCT vid) AS visitors, COALESCE(SUM(n), 0) AS views FROM visits WHERE day >= ?1`)
      .bind(since).first<{ visitors: number; views: number }>();
    const online = await db.prepare(`SELECT COUNT(*) AS n FROM visits WHERE last >= ?1`).bind(nowS() - 300).first<{ n: number }>();
    const countries = await db.prepare(
      `SELECT CASE WHEN country = '' THEN '??' ELSE country END AS country, COUNT(DISTINCT vid) AS visitors, SUM(n) AS views
       FROM visits WHERE day >= ?1 GROUP BY 1 ORDER BY visitors DESC LIMIT 10`).bind(since).all<{ country: string; visitors: number; views: number }>();
    const t = series[series.length - 1];
    return {
      ok: true, days, since,
      today: { visitors: t?.visitors || 0, views: t?.views || 0, day: today },
      range: { visitors: range?.visitors || 0, views: range?.views || 0 },
      online: online?.n || 0, series, countries: countries.results || [],
    };
  } catch {
    return { ok: false, error: "run migration 0006_visits.sql to enable the visitor counter" };
  }
}

// ------------------------------------------------------------------------------ Cloudflare GraphQL Analytics
async function gql(token: string, query: string, variables: Record<string, unknown>): Promise<any> {
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  let j: any = null;
  try { j = await r.json(); } catch { /* not json */ }
  if (!r.ok && !j) throw new Error(`Cloudflare answered HTTP ${r.status}`);
  if (j?.errors?.length) throw new Error(String(j.errors[0]?.message || "GraphQL error").slice(0, 300));
  return j?.data;
}

export async function cfAnalytics(env: Env, daysIn: unknown) {
  const days = clampDays(daysIn, 90);
  const token = env.CF_ANALYTICS_TOKEN || "";
  const acc = env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT_ID || "";
  const tag = env.CF_WEB_ANALYTICS_TAG || "";
  const zone = env.CF_ZONE_ID || "";
  const script = env.WORKER_NAME || "porn-archive-api";
  const startMs = Date.now() - (days - 1) * 86400_000;
  const s = new Date(new Date(startMs).toISOString().slice(0, 10) + "T00:00:00Z").toISOString();
  const e = new Date().toISOString();
  const d0 = s.slice(0, 10), d1 = e.slice(0, 10);

  const configured = { token: !!token, account: !!acc, webAnalyticsTag: !!tag, zone: !!zone };
  if (!token) return { configured, error: "CF_ANALYTICS_TOKEN is not set (see AUTH.md, \"Cloudflare statistics\")." };

  // Worker requests: every call the site makes to the API (needs only the account id)
  const worker = acc ? await (async () => {
    try {
      const d = await gql(token,
        `query($acc:String!,$name:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$acc}){
           workersInvocationsAdaptive(limit:10000,filter:{scriptName:$name,datetime_geq:$s,datetime_leq:$e}){
             sum{requests errors subrequests} dimensions{datetimeHour}}}}}`, { acc, name: script, s, e });
      const rows: any[] = d?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];
      const by = new Map<string, { requests: number; errors: number }>();
      for (const r of rows) {
        const day = String(r.dimensions?.datetimeHour || "").slice(0, 10); if (!day) continue;
        const x = by.get(day) || { requests: 0, errors: 0 };
        x.requests += r.sum?.requests || 0; x.errors += r.sum?.errors || 0; by.set(day, x);
      }
      const series = [...by.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, v]) => ({ day, ...v }));
      return { ok: true, script, series, total: series.reduce((n, r) => n + r.requests, 0), errors: series.reduce((n, r) => n + r.errors, 0) };
    } catch (x) { return { ok: false, error: String((x as Error).message || x) }; }
  })() : { ok: false, error: "CLOUDFLARE_ACCOUNT_ID is not set on the Worker." };

  // Web Analytics (the free Cloudflare beacon of the Pages project): page views + visits
  const web = acc && tag ? await (async () => {
    try {
      const d = await gql(token,
        `query($acc:String!,$tag:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$acc}){
           series:rumPageloadEventsAdaptiveGroups(limit:1000,filter:{siteTag:$tag,datetime_geq:$s,datetime_leq:$e},orderBy:[date_ASC]){
             count sum{visits} dimensions{date}}
           countries:rumPageloadEventsAdaptiveGroups(limit:10,filter:{siteTag:$tag,datetime_geq:$s,datetime_leq:$e},orderBy:[count_DESC]){
             count sum{visits} dimensions{countryName}}}}}`, { acc, tag, s, e });
      const a = d?.viewer?.accounts?.[0] || {};
      const series = (a.series || []).map((r: any) => ({ day: r.dimensions?.date, views: r.count || 0, visits: r.sum?.visits || 0 }));
      return {
        ok: true, series,
        views: series.reduce((n: number, r: any) => n + r.views, 0), visits: series.reduce((n: number, r: any) => n + r.visits, 0),
        countries: (a.countries || []).map((r: any) => ({ country: r.dimensions?.countryName || "?", views: r.count || 0, visits: r.sum?.visits || 0 })),
      };
    } catch (x) { return { ok: false, error: String((x as Error).message || x) }; }
  })() : { ok: false, error: acc ? "CF_WEB_ANALYTICS_TAG is not set (Web Analytics site tag of the Pages project)." : "CLOUDFLARE_ACCOUNT_ID is not set on the Worker." };

  // Zone traffic with real unique visitors: only exists for a site on your own domain (not *.pages.dev)
  const z = zone ? await (async () => {
    try {
      const d = await gql(token,
        `query($zone:String!,$s:Date!,$e:Date!){viewer{zones(filter:{zoneTag:$zone}){
           httpRequests1dGroups(limit:1000,filter:{date_geq:$s,date_leq:$e},orderBy:[date_ASC]){
             dimensions{date} sum{requests pageViews bytes} uniq{uniques}}}}}`, { zone, s: d0, e: d1 });
      const rows: any[] = d?.viewer?.zones?.[0]?.httpRequests1dGroups || [];
      const series = rows.map((r) => ({ day: r.dimensions?.date, visitors: r.uniq?.uniques || 0, views: r.sum?.pageViews || 0, requests: r.sum?.requests || 0 }));
      return { ok: true, series, requests: series.reduce((n, r) => n + r.requests, 0), views: series.reduce((n, r) => n + r.views, 0) };
    } catch (x) { return { ok: false, error: String((x as Error).message || x) }; }
  })() : { ok: false, error: "CF_ZONE_ID is not set (only for a custom domain; *.pages.dev has no zone)." };

  return { configured, days, worker, web, zone: z };
}
