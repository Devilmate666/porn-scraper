// ---------------------------------------------------------------------------
// "Search everything": the typed keyword is matched against title, tags, genres/categories, pornstars/models,
// studios/series, description and the URL slug - not only the title.
//
// Three sources feed one ranking (all built so a miss never means an empty page):
//   1. the sites' own search pages            (scrape.ts -> searchOne)
//   2. TAXONOMY pages                          a keyword that is a category / tag / star / studio name opens that
//                                              page's feed (`taxonomy-index` KV key, written by scraper_kv.py)
//   3. the local SEARCH INDEX                  `search-index` KV key: every video the scraper has seen, with the
//                                              tags/genres/stars/studios from its metadata. Zero network cost.
// ---------------------------------------------------------------------------
import { hash12, noQuery, is4kTagged } from "./scrape";

// ------------------------------------------------------------------ text normalisation
export const norm = (s: string | null | undefined): string =>
  (s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/['\u2019\u2018\u02bc`]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** words that say nothing about a video on an adult site; dropped only when real keywords remain */
const STOP = new Set(["the", "a", "an", "and", "or", "of", "in", "on", "with", "for", "to", "video", "videos", "porn", "free", "hd", "xxx", "full", "movie", "movies", "sex", "online"]);

/** crude plural / suffix folding: tits=tit, babes=babe, lesbians=lesbian, bitches=bitch, ladies=lady */
export function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && /(ches|shes|sses|xes|zes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us")) return w.slice(0, -1);
  return w;
}
const stems = (s: string): string[] => norm(s).split(" ").filter(Boolean).map(stem);

export interface Query { raw: string; norm: string; stems: string[]; slug: string }

export function parseQuery(q: string): Query {
  const n = norm(q);
  const all = n.split(" ").filter(Boolean);
  const keep = all.filter((w) => !STOP.has(w));
  const words = (keep.length ? keep : all).slice(0, 8);
  return { raw: (q || "").trim(), norm: words.join(" "), stems: words.map(stem), slug: all.join("-") };
}

/** cache-key form of a query: identical on the Worker and in scraper_kv.search_key() */
export const queryKey = (q: string) => (q || "").trim().toLowerCase().replace(/\s+/g, " ");

// ------------------------------------------------------------------ scoring
export interface Groups { tags?: string[]; categories?: string[]; models?: string[]; studios?: string[]; via?: string[] }
export interface Searchable { title?: string | null; link?: string | null; description?: string | null; groups?: Groups }

const GROUP_WEIGHT: Record<keyof Groups, number> = { categories: 1, models: 1, tags: 0, studios: 1, via: 0 };   // identical to engine/searchkit.py _GROUP_WEIGHT: a network / studio name ranks like a category
const resolutionRank = (it: any): number => {
  if (!it || typeof it !== "object") return 0;
  const link = (it.link || "").toLowerCase();
  const s = `${it.quality || ""} ${it.title || ""} ${it.link || ""}`.toLowerCase();

  const is_4k = !link.includes("superporn.com") && /\b(4k|2160|uhd)\b/.test(s);   // Superporn is never 4K
  const is_720 = /\b(1080|fhd|2k|qhd|1440|720|hd)\b/.test(s) || /full\s*hd/.test(s);
  const is_480 = /\b(480|sd|dvd|360|240)\b/.test(s);

  if (is_4k && link.includes("freesexvideos.xxx")) return 100;
  if (is_4k) return 95;                                   // 4K on any other website: right behind FreeSexVideos 4K
  if (is_720 && link.includes("freesexvideos.xxx")) return 90;
  if (is_720 && link.includes("bdsmhole.com")) return 80;
  if (is_480 && link.includes("pornvideobb.com")) return 70;
  if (link.includes("superporn.com")) return 60;

  return 0;
};

interface Prep {
  title: string[]; titleN: string; slug: string[]; desc: string[];
  fields: { kind: keyof Groups; n: string; w: string[] }[];
  h: string;                                           // everything, normalised: cheap pre-filter
}
const FIELD_ORDER = ["categories", "tags", "models", "studios", "via"] as const;
const prepCache = new WeakMap<object, Prep>();

function slugWords(link?: string | null): string[] {
  if (!link) return [];
  try { return stems(decodeURIComponent(new URL(link).pathname).replace(/\.(html?|php|aspx?)$/i, "")); } catch { return []; }
}

function prep(o: Searchable): Prep {
  const hit = prepCache.get(o);
  if (hit) return hit;
  const fields: Prep["fields"] = [];
  for (const kind of FIELD_ORDER) for (const v of o.groups?.[kind] || []) { const n = norm(v); if (n) fields.push({ kind, n, w: n.split(" ").map(stem) }); }
  const title = stems(o.title || "");
  const slug = slugWords(o.link);
  const desc = stems((o.description || "").slice(0, 600));
  const p: Prep = {
    title, titleN: norm(o.title), slug, desc, fields,
    h: [norm(o.title), ...fields.map((f) => f.n), norm((o.description || "").slice(0, 600)), slug.join(" ")].join(" | "),
  };
  prepCache.set(o, p);
  return p;
}

const wordScore = (words: string[], st: string, exact: number, prefix: number): number => {
  let best = 0;
  for (const w of words) { if (w === st) return exact; if (best < prefix && w.length > st.length && st.length >= 3 && w.startsWith(st)) best = prefix; }
  return best;
};

export interface Scored { score: number; coverage: number; matches: string[] }

export function scoreSearchable(o: Searchable, q: Query): Scored {
  if (!q.stems.length) return { score: 0, coverage: 0, matches: [] };
  const p = prep(o);
  let total = 0, matched = 0;
  const matches = new Set<string>();
  for (const st of q.stems) {
    let best = 0, label = "";
    const t = wordScore(p.title, st, 12, 9);
    if (t > best) { best = t; label = "title"; }
    for (const f of p.fields) {
      // a field that IS the keyword ("anal" tag for "anal") beats a field that merely contains it
      const base = f.w.length === 1 && f.w[0] === st ? 11 : wordScore(f.w, st, 8, 6);
      if (!base) continue;
      const s = base + GROUP_WEIGHT[f.kind];
      if (s > best) { best = s; label = f.kind; }
    }
    const d = wordScore(p.desc, st, 3, 2);
    if (d > best) { best = d; label = "description"; }
    const sl = wordScore(p.slug, st, 3, 2);
    if (sl > best) { best = sl; label = "url"; }
    if (best > 0) { matched++; total += best; matches.add(label); }
  }
  const coverage = matched / q.stems.length;
  if (q.stems.length > 1) {
    if (p.titleN.includes(q.norm)) { total += 8; matches.add("title"); }
    for (const f of p.fields) if (f.n === q.norm) { total += 10; matches.add(f.kind); break; }
  }
  return { score: total, coverage, matches: [...matches] };
}

/** the structured fields an item may carry (scraper items, index records, Flask items) */
export function groupsOf(it: any): Groups {
  const arr = (v: any): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : x?.name)).filter(Boolean) : typeof v === "string" ? v.split(/[,;|]/).map((x) => x.trim()).filter(Boolean) : []);
  return { tags: arr(it.tags), categories: arr(it.categories || it.genres), models: arr(it.models || it.stars || it.pornstars), studios: arr(it.studios || it.series), via: arr(it._via) };
}
const asSearchable = (it: any): Searchable => {
  if (it && it.__s) return it.__s;
  const s: Searchable = { title: it.title, link: it.link, description: it.description, groups: groupsOf(it) };
  try { Object.defineProperty(it, "__s", { value: s, enumerable: false }); } catch { /* frozen */ }
  return s;
};

const quality = (it: any) => (it.thumbnail ? 2 : 0) + (it.duration ? 1 : 0) + (it.views ? 1 : 0) + (it.rating ? 1 : 0) + (is4kTagged(it) ? 4 : 0);   // a 4K tag moves a video up

/** Score one item. `trusted` = the site's own search returned it, so it is relevant even if the title shows no keyword. */
export function relevance(it: any, q: Query, trusted = false): { score: number; matches: string[] } | null {
  const r = scoreSearchable(asSearchable(it), q);
  const need = q.stems.length > 1 ? 0.5 : 1;
  if (!trusted && (r.coverage < need || r.score <= 0)) return null;
  let score = r.score * (r.coverage < 1 ? r.coverage * r.coverage : 1) + quality(it);
  if (trusted) score += 8;
  return { score, matches: r.matches };
}

// ------------------------------------------------------------------ the local search index
export interface IndexRecord {
  l: string; t: string; i?: string | null; du?: string; vw?: string; rt?: string; ad?: string; ql?: string; p?: string;
  tg?: string[]; ct?: string[]; md?: string[]; st?: string[]; vi?: string[]; ds?: string; ts?: number;
}
export interface TaxEntry { n: string; u: string; k: "category" | "tag" | "model" | "studio"; h: string; c?: number }

const memo = new Map<string, { t: number; v: any }>();
const memoLoading = new Map<string, { p: Promise<any>; t: number }>();
const MEMO_LOAD_MAX_MS = 12_000;      // a background read that the runtime cancelled never settles: after this its slot is given up and a new read starts
/** KV JSON read memoised per isolate: big keys (index, channels bundle, metadata shards) are parsed once, not per request.
 *  Two things used to make a request stall here, both fixed:
 *   - when the copy expired, the NEXT request waited for the whole KV read + JSON parse of a multi-MB value (the search index / metadata
 *     shards / taxonomy). Now the old copy is answered at once and the refresh runs in the background (stale-while-revalidate);
 *   - requests that arrived together on a cold isolate each read + parsed the same value. Now they share ONE read (in-flight de-duplication). */
export async function memoKV<T = any>(kv: KVNamespace, key: string, ttlMs = 5 * 60_000): Promise<T | null> {
  const hit = memo.get(key);
  const now = Date.now();
  const load = (): Promise<any> => {
    const cur = memoLoading.get(key);
    if (cur && now - cur.t < MEMO_LOAD_MAX_MS) return cur.p;
    const p: Promise<any> = (async () => {
      let v: any = null;
      try { v = await kv.get(key, { type: "json", cacheTtl: 300 }); } catch { v = hit ? hit.v : null; }   // KV hiccup: keep serving the old copy
      memo.set(key, { t: Date.now(), v });
      if (memo.size > 40) memo.delete(memo.keys().next().value as string);
      return v;
    })().finally(() => { if (memoLoading.get(key)?.p === p) memoLoading.delete(key); });
    memoLoading.set(key, { p, t: now });
    return p;
  };
  if (hit && now - hit.t < ttlMs) return hit.v as T | null;
  if (hit && hit.v != null) { load().catch(() => undefined); return hit.v as T | null; }   // expired but we have a copy: answer now, refresh behind
  return (await load()) as T | null;
}

export async function loadIndex(kv: KVNamespace): Promise<IndexRecord[]> {
  const d = await memoKV<{ records?: IndexRecord[] }>(kv, "search-index");
  return Array.isArray(d?.records) ? d!.records! : [];
}
/** KV key of the directory the Worker builds itself from the sections (directory.ts); merged with the scraper's `taxonomy-index` */
export const DIRECTORY_KEY = "taxonomy-worker";
let taxMerged: { a: unknown; b: unknown; out: TaxEntry[] } | null = null;
export async function loadTaxonomy(kv: KVNamespace): Promise<TaxEntry[]> {
  const [a, b] = await Promise.all([memoKV<{ entries?: TaxEntry[] }>(kv, "taxonomy-index"), memoKV<{ e?: TaxEntry[] }>(kv, DIRECTORY_KEY)]);
  if (taxMerged && taxMerged.a === a && taxMerged.b === b) return taxMerged.out;       // merged once per KV refresh, not per request
  const out: TaxEntry[] = Array.isArray(a?.entries) ? a!.entries!.slice() : [];
  const seen = new Set(out.map((x) => (x.u || "").replace(/\/+$/, "").toLowerCase()));
  if (Array.isArray(b?.e)) for (const x of b!.e!) { const k = (x?.u || "").replace(/\/+$/, "").toLowerCase(); if (k && !seen.has(k)) { seen.add(k); out.push(x); } }
  taxMerged = { a, b, out };
  return out;
}

const recSearchable = new WeakMap<IndexRecord, Searchable>();
function recView(r: IndexRecord): Searchable {
  let s = recSearchable.get(r);
  if (!s) { s = { title: r.t, link: r.l, description: r.ds, groups: { tags: r.tg, categories: r.ct, models: r.md, studios: r.st, via: r.vi } }; recSearchable.set(r, s); }
  return s;
}

/** Search every video the scraper knows. No network: a few thousand string checks. */
export function searchIndex(records: IndexRecord[], q: Query, limit = 150): any[] {
  if (!q.stems.length || !records.length) return [];
  const need = Math.max(1, Math.ceil(q.stems.length * 0.5));
  const out: { it: any; score: number }[] = [];
  for (const r of records) {
    const s = recView(r);
    const p = prep(s);
    let quick = 0;
    for (const st of q.stems) if (p.h.includes(st)) quick++;
    if (quick < need) continue;
    const sc = scoreSearchable(s, q);
    const needCov = q.stems.length > 1 ? 0.5 : 1;
    if (sc.coverage < needCov || sc.score <= 0) continue;
    const it = {
      title: r.t, thumbnail: r.i || null, video_src: null, link: r.l, page: r.p || r.l, uid: hash12(r.l),
      ...(r.du ? { duration: r.du } : {}), ...(r.vw ? { views: r.vw } : {}), ...(r.rt ? { rating: r.rt } : {}),
      ...(r.ad ? { added: r.ad } : {}), ...(r.ql ? { quality: r.ql } : {}),
      tags: r.tg || [], categories: r.ct || [], models: r.md || [], studios: r.st || [],
      _via: "index", _match: sc.matches,
    };
    out.push({ it, score: sc.score * (sc.coverage < 1 ? sc.coverage * sc.coverage : 1) + quality(it) });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit).map((x) => x.it);
}

// ------------------------------------------------------------------ taxonomy (category / tag / star / studio pages)
export const regHost = (host: string): string => {
  const p = host.toLowerCase().replace(/^www\d*\./, "").split(".");
  return p.length <= 2 ? p.join(".") : /^(co|com|org|net|gov|ac)$/.test(p[p.length - 2]) && p[p.length - 1].length === 2 ? p.slice(-3).join(".") : p.slice(-2).join(".");
};
export const hostOfUrl = (u: string): string => { try { return regHost(new URL(u.includes("://") ? u : "https://" + u).hostname); } catch { return ""; } };

export interface TaxMatch { entry: TaxEntry; score: number }
/** taxonomy pages of ONE site whose name equals / contains / is contained in the keyword */
export function matchTaxonomy(entries: TaxEntry[], host: string, q: Query, max = 2): TaxMatch[] {
  if (!q.stems.length) return [];
  const out: TaxMatch[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (e.h !== host || seen.has(e.u)) continue;
    const ns = stems(e.n);
    if (!ns.length) continue;
    let score = 0;
    if (ns.join(" ") === q.stems.join(" ")) score = 3;
    else if (q.stems.every((s) => ns.includes(s))) score = 2;                 // keyword "anal" -> category "Anal Sex"
    else if (ns.every((s) => q.stems.includes(s)) && ns.join("").length >= 4) score = 1;   // "milf anal" -> category "Milf"
    if (score) { seen.add(e.u); out.push({ entry: e, score: score + (e.k === "category" || e.k === "tag" ? 0.2 : 0) }); }
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, max);
}

/** URL shapes a site uses for its taxonomy pages, learnt from the index: [{kind, prefix, slash}] most common first */
export function learnShapes(entries: TaxEntry[], host: string): { kind: string; prefix: string; slash: boolean; origin: string }[] {
  const count = new Map<string, { kind: string; prefix: string; slash: boolean; origin: string; n: number }>();
  for (const e of entries) {
    if (e.h !== host) continue;
    let u: URL; try { u = new URL(e.u); } catch { continue; }
    const parts = u.pathname.split("/").filter(Boolean);
    if (!parts.length || u.search) continue;
    const prefix = "/" + parts.slice(0, -1).join("/") + (parts.length > 1 ? "/" : "");
    const slash = u.pathname.endsWith("/");
    const key = `${e.k}|${prefix}|${slash}`;
    const c = count.get(key) || { kind: e.k, prefix, slash, origin: u.origin, n: 0 };
    c.n++; count.set(key, c);
  }
  const best = new Map<string, { kind: string; prefix: string; slash: boolean; origin: string; n: number }>();
  for (const c of count.values()) { const b = best.get(c.kind); if (!b || c.n > b.n) best.set(c.kind, c); }
  return [...best.values()].filter((c) => c.n >= 3).sort((a, b) => b.n - a.n).map(({ kind, prefix, slash, origin }) => ({ kind, prefix, slash, origin }));
}

// ------------------------------------------------------------------ one ranked list
/** Merge every per-site result (+ index hits) into one list, de-duplicated by link and ranked by relevance. */
export function rankCombined(results: any[], q: Query, indexHits: any[] = [], cap = 300): any[] {
  const seen = new Map<string, any>();
  const put = (it: any, site: string, trusted: boolean, via: string) => {
    const k = noQuery(it.link || "");
    if (!k) return;
    const itemTrusted = trusted || it._trusted === true;  // respect _trusted flag on items
    const r = relevance(it, q, itemTrusted);
    if (!r) return;
    const prev = seen.get(k);
    if (prev && prev._score >= r.score) { if (!prev._matches.includes(via)) prev._matches.push(via); return; }
    const o = { ...it, _site: site, _score: Math.round(r.score * 10) / 10, _match: r.matches, _matches: [via] };
    if (prev) for (const g of ["tags", "categories", "models", "studios"]) if (!o[g]?.length && prev[g]?.length) o[g] = prev[g];
    seen.set(k, o);
  };
  for (const res of results) {
    const site = res.site || res.page || "";
    const via = res.source === "taxonomy" ? `taxonomy:${res.via || ""}` : "site";
    for (const it of res.items || []) put(it, site, true, via);
  }
  for (const it of indexHits) put(it, it.page || "index", false, "index");
  const list = [...seen.values()].map(({ _matches, ...rest }) => ({ ...rest, _via: _matches.join(",") }));
  list.sort((a, b) => b._score - a._score);
  return list.slice(0, cap);
}

// ------------------------------------------------------------------ autocomplete (search-box dropdown)
// Everything the scraper has cached is searchable here - not only what the page has loaded:
//   genres & tags        = METADATA only: tags / categories / genres of every cached video + every category and tag page of every website
//                          (title words such as "have some" are never suggested)
//   pornstars / networks = every taxonomy page of that kind (minus pages known to be empty) + names seen on indexed videos
//   live channels        = every channel in the channel bundle
export interface Hit { name: string; url?: string; urls?: string[]; count: number }

/** how well a (normalised) name fits what is being typed: 0 = not at all */
function nameScore(n: string, w: string[], qn: string, qw: string[]): number {
  if (!qn) return 1;
  if (n === qn) return 100;
  if (n.startsWith(qn + " ")) return 85;
  if (n.startsWith(qn)) return 80;
  const last = qw[qw.length - 1];
  if (qw.every((t, i) => (i === qw.length - 1 ? w.some((x) => x.startsWith(t)) : w.includes(t) || w.some((x) => x.startsWith(t))))) return 60;
  if (qn.length >= 3 && n.includes(qn)) return 40;
  if (last.length >= 3 && qw.length === 1 && w.some((x) => stem(x) === stem(last))) return 35;
  return 0;
}

const nameView = new WeakMap<object, { n: string; w: string[] }>();
const viewOf = (o: object, name: string) => {
  let p = nameView.get(o);
  if (!p) { const n = norm(name); p = { n, w: n.split(" ").filter(Boolean) }; nameView.set(o, p); }
  return p;
};

/** a metadata value (genre / tag / category / star / studio) with how often and where it is seen */
export interface Tag { name: string; n: string; w: string[]; count: number; hosts: string[]; page: boolean }

const KW_STOP = new Set([...STOP, "her", "his", "she", "him", "this", "that", "you", "your", "are", "all", "get", "gets", "into", "out", "has", "was", "who",
  "how", "its", "their", "they", "them", "than", "then", "but", "not", "can", "new", "when", "what", "over", "while", "after", "got", "own", "com", "www", "http", "https",
  "uhd", "4k", "1080p", "720p", "480p", "360p", "best", "top", "hot", "latest", "watch", "download", "tube", "pic", "pics", "photo", "photos", "gallery", "clip", "clips"]);
const SITE_WORDS = new Set(["superporn", "pornvideobb", "freesexvideos", "bdsmhole", "lemoncams", "xlivetv", "porner", "fullporno", "porno666"]);

/** a real genre / tag / star / studio name - not a filler word, a resolution, a number or a website name */
function goodTag(raw: string): boolean {
  const n = norm(raw);
  if (n.length < 3 || n.length > 32) return false;
  const w = n.split(" ");
  if (w.length > 4 || /^\d+p?$/.test(n) || w.every((x) => /^\d+$/.test(x))) return false;
  if (w.every((x) => KW_STOP.has(x))) return false;
  return !SITE_WORDS.has(n.replace(/ /g, ""));
}

/** Fisher-Yates + round-robin over groups: a fresh sample every call, spread over the websites (groups) */
function freshPick<T>(items: T[], k: number, groupOf: (t: T) => string): T[] {
  const groups = new Map<string, T[]>();
  for (const it of items) { const g = groupOf(it); (groups.get(g) || groups.set(g, []).get(g)!).push(it); }
  const lists = [...groups.values()];
  for (const l of lists) for (let i = l.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [l[i], l[j]] = [l[j], l[i]]; }
  for (let i = lists.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [lists[i], lists[j]] = [lists[j], lists[i]]; }
  const out: T[] = [];
  for (let i = 0; out.length < k && lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length && out.length < k) out.push(l[i]);
  return out;
}

interface Facets { md: Map<string, number>; st: Map<string, number>; vi: Map<string, number>; mdName: Map<string, string>; stName: Map<string, string> }
const facetCache = new WeakMap<IndexRecord[], Facets>();
/** who (stars / studios) the index knows, and how many videos each has */
function facetsOf(records: IndexRecord[]): Facets {
  let f = facetCache.get(records);
  if (f) return f;
  f = { md: new Map(), st: new Map(), vi: new Map(), mdName: new Map(), stName: new Map() };
  const add = (m: Map<string, number>, names: Map<string, string> | null, list?: string[]) => {
    const seen = new Set<string>();
    for (const raw of list || []) {
      const k = norm(raw);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      m.set(k, (m.get(k) || 0) + 1);
      if (names && !names.has(k)) names.set(k, raw);
    }
  };
  for (const r of records) { add(f.md, f.mdName, r.md); add(f.st, f.stName, r.st); add(f.vi, null, r.vi); }
  facetCache.set(records, f);
  return f;
}

const metaCache = new WeakMap<IndexRecord[], { plain?: Tag[]; people?: Tag[] }>();
/** METADATA ONLY: the tags / categories / genres of the indexed videos (+ stars and studios when `people`). Never title words. */
function metaKeywords(records: IndexRecord[], people: boolean): Tag[] {
  let m = metaCache.get(records);
  if (!m) metaCache.set(records, (m = {}));
  const hit = people ? m.people : m.plain;
  if (hit) return hit;
  const f = facetsOf(records);
  const byKey = new Map<string, { names: Map<string, number>; count: number; hosts: Set<string> }>();
  for (const r of records) {
    const host = hostOfUrl(r.l);
    const seen = new Set<string>();
    for (const raw of [...(r.tg || []), ...(r.ct || []), ...(people ? [...(r.md || []), ...(r.st || [])] : [])]) {
      if (!raw || !goodTag(raw)) continue;
      const k = stems(raw).join(" ");
      if (!k || seen.has(k)) continue;
      if (!people && (f.md.has(norm(raw)) || f.st.has(norm(raw)))) continue;           // a star or studio is not a genre
      seen.add(k);
      const e = byKey.get(k) || { names: new Map(), count: 0, hosts: new Set() };
      e.count++;
      e.names.set(raw, (e.names.get(raw) || 0) + 1);
      if (host && e.hosts.size < 4) e.hosts.add(host);
      byKey.set(k, e);
    }
  }
  const out: Tag[] = [...byKey.entries()].map(([k, e]) => {
    const name = [...e.names.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const n = norm(name);
    return { name, n, w: n.split(" "), count: e.count, hosts: [...e.hosts], page: false };
  });
  if (people) m.people = out; else m.plain = out;
  return out;
}

const poolCache = new WeakMap<IndexRecord[], WeakMap<TaxEntry[], Tag[]>>();
/** Home pool: the genres / tags of the cached videos + the name of every category and tag page of every website (those pages exist). */
export function tagPool(tax: TaxEntry[], records: IndexRecord[]): Tag[] {
  let byTax = poolCache.get(records);
  if (!byTax) poolCache.set(records, (byTax = new WeakMap()));
  const hit = byTax.get(tax);
  if (hit) return hit;
  const map = new Map<string, Tag>();
  for (const t of metaKeywords(records, false)) map.set(stems(t.name).join(" "), { ...t, hosts: [...t.hosts] });
  for (const e of tax) {
    if ((e.k !== "category" && e.k !== "tag") || e.c === 0 || !goodTag(e.n)) continue;
    const k = stems(e.n).join(" ");
    const t = map.get(k) || { name: e.n, n: norm(e.n), w: norm(e.n).split(" "), count: 0, hosts: [], page: false };
    t.page = true;
    t.count = Math.max(t.count, Number(e.c) || 0);
    if (e.h && !t.hosts.includes(e.h)) t.hosts.push(e.h);
    map.set(k, t);
  }
  const out = [...map.values()];
  byTax.set(tax, out);
  return out;
}

/** What is typed -> the best matching genres / tags (accurate: ranked by how the name fits).
 *  Nothing typed + fresh -> a NEW random sample every call, spread over the websites, only values that really have data. */
export function suggestTags(pool: Tag[], rawQuery: string, limit = 6, fresh = false, byHost = true): string[] {
  const qn = norm(rawQuery), qw = qn.split(" ").filter(Boolean);
  if (!qn) {
    let ok = pool.filter((t) => t.page || t.count >= 2);
    if (ok.length < limit) ok = pool;
    if (fresh) return freshPick(ok, limit, (t) => (byHost && t.hosts.length ? t.hosts[Math.floor(Math.random() * t.hosts.length)] : "")).map((t) => t.name);
    return [...ok].sort((a, b) => b.count - a.count).slice(0, limit).map((t) => t.name);
  }
  const out: { t: Tag; s: number }[] = [];
  for (const t of pool) { const s = nameScore(t.n, t.w, qn, qw); if (s) out.push({ t, s }); }
  out.sort((a, b) => b.s - a.s || b.t.count - a.t.count || a.t.name.length - b.t.name.length);
  return out.slice(0, limit).map((x) => x.t.name);
}

/** Inside one section: the tags / categories / stars / studios of THAT section's cached videos */
export function suggestKeywords(records: IndexRecord[], rawQuery: string, limit = 6, fresh = false): string[] {
  if (!records.length) return [];
  return suggestTags(metaKeywords(records, true), rawQuery, limit, fresh, false);
}

/** pornstars (kind "model") or networks (kind "studio"): every cached taxonomy page, plus names seen on indexed videos that
 *  have no page of their own (those are searched by name). Pages known to hold no videos are left out. */
export function suggestFacet(entries: TaxEntry[], records: IndexRecord[], kind: "model" | "studio", rawQuery: string, limit = 5, fresh = false): Hit[] {
  const qn = norm(rawQuery), qw = qn.split(" ").filter(Boolean);
  const f = facetsOf(records);
  const own = kind === "model" ? f.md : f.st;
  const names = kind === "model" ? f.mdName : f.stName;
  // ONE hit per name: the same person on several websites (or spelled with other spaces / dashes) is merged, her page urls are kept in `urls`
  const seenUrl = new Set<string>();
  const byKey = new Map<string, { h: Hit; s: number }>();
  const compact = (n: string) => n.replace(/ /g, "");
  const put = (key: string, h: Hit, s: number) => {
    const cur = byKey.get(key);
    if (!cur) { byKey.set(key, { h: { ...h, urls: h.url ? [h.url] : [] }, s }); return; }
    if (h.url && !cur.h.urls!.includes(h.url)) cur.h.urls!.push(h.url);
    if (!cur.h.url && h.url) cur.h.url = h.url;
    cur.h.count += h.count;
    if (s > cur.s) cur.s = s;
  };
  for (const e of entries) {
    if (e.k !== kind || !e.u || !e.n || seenUrl.has(e.u) || e.c === 0) continue;
    const { n, w } = viewOf(e, e.n);
    const s = nameScore(n, w, qn, qw);
    if (!s) continue;
    seenUrl.add(e.u);
    put(compact(n), { name: e.n, url: e.u, count: Math.max(Number(e.c) || 0, own.get(n) || 0, f.vi.get(n) || 0) }, s);
  }
  for (const [n, count] of own) {
    if (byKey.has(compact(n))) continue;                  // already covered by a page of hers
    const s = nameScore(n, n.split(" "), qn, qw);
    if (s) put(compact(n), { name: names.get(n) || n, count }, s);
  }
  const out = [...byKey.values()];
  if (!qn && fresh) {                                       // nothing typed: a new sample every time, spread over the websites
    const hostOf = (h: Hit) => (h.url ? hostOfUrl(h.url) : "");
    return freshPick(out.map((x) => x.h), limit, hostOf);
  }
  out.sort((a, b) => b.s - a.s || b.h.count - a.h.count || a.h.name.length - b.h.name.length);
  return out.slice(0, limit).map((x) => x.h);
}

export interface ChannelHit { name: string; url: string; slug: string }
const chanCache = new WeakMap<object, { name: string; url: string; slug: string }[]>();
export function suggestChannels(bundle: { pages?: Record<string, any> } | null, rawQuery: string, limit = 5, fresh = false): ChannelHit[] {
  if (!bundle?.pages) return [];
  let list = chanCache.get(bundle);
  if (!list) {
    list = [];
    const seen = new Set<string>();
    for (const pg of Object.values(bundle.pages)) for (const it of pg?.items || []) {
      const name = String(it?.title || "").trim();
      const slug = String(it?.slug || "");
      if (!name || !slug || seen.has(slug)) continue;
      seen.add(slug);
      list.push({ name, url: String(it.link || ""), slug });
    }
    chanCache.set(bundle, list);
  }
  const qn = norm(rawQuery), qw = qn.split(" ").filter(Boolean);
  if (!qn && fresh) return freshPick(list, limit, () => "");
  const out: { c: ChannelHit; s: number }[] = [];
  for (const c of list) {
    const { n, w } = viewOf(c, c.name);
    const s = nameScore(n, w, qn, qw);
    if (s) out.push({ c, s });
  }
  out.sort((a, b) => b.s - a.s || a.c.name.length - b.c.name.length);
  return out.slice(0, limit).map((x) => x.c);
}


/** category / tag PAGES of every website: ONE hit per name (the same name on several websites is merged, every page url is kept in `urls`).
 *  Only pages that exist and are not known to be empty. Nothing typed -> nothing (the Home sample comes from suggestTags). */
export function suggestPages(entries: TaxEntry[], kind: "category" | "tag", rawQuery: string, limit = 5, fresh = false): Hit[] {
  const qn = norm(rawQuery), qw = qn.split(" ").filter(Boolean);
  if (!qn && !fresh) return [];                              // nothing typed: only a "new sample" request (fresh) gets pages
  const byKey = new Map<string, { h: Hit; s: number }>();
  const seenUrl = new Set<string>();
  for (const e of entries) {
    if (e.k !== kind || !e.u || !e.n || e.c === 0 || seenUrl.has(e.u) || !goodTag(e.n)) continue;
    const { n, w } = viewOf(e, e.n);
    const s = qn ? nameScore(n, w, qn, qw) : 1;
    if (!s) continue;
    seenUrl.add(e.u);
    const key = stems(e.n).join(" ");
    const cur = byKey.get(key);
    if (!cur) { byKey.set(key, { h: { name: e.n, url: e.u, urls: [e.u], count: Number(e.c) || 0 }, s }); continue; }
    cur.h.urls!.push(e.u);
    cur.h.count += Number(e.c) || 0;
    if (s > cur.s) cur.s = s;
  }
  const out = [...byKey.values()];
  if (!qn) return freshPick(out.map((x) => x.h), limit, (h) => (h.url ? hostOfUrl(h.url) : ""));   // a new random sample, spread over the websites
  out.sort((a, b) => b.s - a.s || b.h.count - a.h.count || a.h.name.length - b.h.name.length);
  return out.slice(0, limit).map((x) => x.h);
}

/** the video index by link (query string removed), built once per index: scoped searches use it to give listing-page videos their tags / stars / studios */
const byLinkMemo = new WeakMap<IndexRecord[], Map<string, IndexRecord>>();
export function indexByLink(records: IndexRecord[]): Map<string, IndexRecord> {
  let m = byLinkMemo.get(records);
  if (!m) { m = new Map(); for (const r of records) if (r.l) m.set(r.l.split("?")[0], r); byLinkMemo.set(records, m); }
  return m;
}

// ------------------------------------------------------------------ scoped search (inside ONE section)
// Inside a pornstar / studio / network / category / tag / website feed the keyword searches the metadata of THAT section's videos
// (everything the scraper indexed for it, from every website that has it), not only the cards the page has loaded.
export interface Scope { kind: string; name: string; url: string }

// ------------------------------------------------------------------ General / BDSM chip
// The page's General / BDSM / All chip also limits the search-box dropdown (?group=general|bdsm). Same split as the page's FEEDS and its website
// search: BDSMHole is BDSM, every other website is General (a category / tag page called exactly "BDSM" counts as BDSM, wherever it lives).
export type Group = "general" | "bdsm";
export function parseGroup(raw: unknown): Group | "" {
  const g = String(raw || "").trim().toLowerCase();
  return g === "general" || g === "bdsm" ? g : "";
}
const groupOfUrl = (u: string): Group => (/(^|\.)bdsmhole\.com$/.test(hostOfUrl(u || "")) ? "bdsm" : "general");
const entryGroup = (e: TaxEntry): Group =>
  (e.k === "category" || e.k === "tag") && /^\s*bdsm\s*$/i.test(e.n || "") ? "bdsm" : (/(^|\.)bdsmhole\.com$/.test(String(e.h || "").replace(/^www\./, "")) ? "bdsm" : groupOfUrl(e.u));
const groupMemo = new WeakMap<object, Map<string, any[]>>();
/** one stable filtered array per (source array, group): the pools built from it stay cached too */
function onlyGroup<T>(list: T[], g: Group, of: (x: T) => Group): T[] {
  let m = groupMemo.get(list);
  if (!m) groupMemo.set(list, (m = new Map()));
  let out = m.get(g) as T[] | undefined;
  if (!out) { out = list.filter((x) => of(x) === g); m.set(g, out); }
  return out;
}
/** the taxonomy pages of the chip that is on ("" = All = untouched) */
export const taxForGroup = (tax: TaxEntry[], g: Group | ""): TaxEntry[] => (g ? onlyGroup(tax, g, entryGroup) : tax);
/** the indexed videos of the chip that is on ("" = All = untouched) */
export const recordsForGroup = (idx: IndexRecord[], g: Group | ""): IndexRecord[] => (g ? onlyGroup(idx, g, (r) => groupOfUrl(r.l)) : idx);
export function parseScope(raw: unknown): Scope | null {
  try {
    const o: any = typeof raw === "string" ? JSON.parse(raw) : raw;
    const url = String(o?.url || "").slice(0, 500);
    if (!/^https?:\/\//i.test(url)) return null;
    const kind = String(o?.kind || "");
    return { kind: ["model", "studio", "category", "tag", "site"].includes(kind) ? kind : "", name: String(o?.name || "").slice(0, 80), url };
  } catch { return null; }
}
const scopeMemo = new WeakMap<IndexRecord[], Map<string, IndexRecord[]>>();
/** the index records that belong to the section. A name matches when a field IS the name (a short relaxed match is the fallback). */
export function scopeRecords(records: IndexRecord[], sc: Scope): IndexRecord[] {
  const n = norm(sc.name), host = hostOfUrl(sc.url);
  const key = `${sc.kind}|${n}|${sc.kind === "site" ? host : ""}`;
  let m = scopeMemo.get(records);
  if (!m) scopeMemo.set(records, (m = new Map()));
  const hit = m.get(key);
  if (hit) return hit;
  let out: IndexRecord[] = [];
  if (sc.kind === "site") out = records.filter((r) => hostOfUrl(r.l) === host);
  else if (n) {
    const lists = (r: IndexRecord) =>
      sc.kind === "model" ? [r.md] : sc.kind === "studio" ? [r.st, r.vi] : sc.kind === "category" ? [r.ct] : sc.kind === "tag" ? [r.tg] : [r.md, r.st, r.ct, r.tg, r.vi];
    const has = (r: IndexRecord, ok: (v: string) => boolean) => lists(r).some((l) => (l || []).some((v) => ok(norm(v))));
    const nc = n.replace(/ /g, "");
    out = records.filter((r) => has(r, (v) => v === n || (sc.kind === "model" && v.replace(/ /g, "") === nc)));
    if (!out.length && n.length >= 4) out = records.filter((r) => has(r, (v) => (" " + v + " ").includes(" " + n + " ")));
  }
  if (m.size > 50) m.clear();
  m.set(key, out);
  return out;
}
