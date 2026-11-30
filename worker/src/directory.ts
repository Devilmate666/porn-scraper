import type { Env } from "./types";
import { DIRECTORY_KEY, TaxEntry, hostOfUrl } from "./search";
import { scrapeListing } from "./listings";

// ---------------------------------------------------------------------------------------------------------
// SECTION DIRECTORY - every category / tag / pornstar / network / series page of every website, kept in KV.
//
// Why: the Home search box suggests from `taxonomy-index`, which only the GitHub scraper writes. Until that run had covered
// everything, the box knew almost nothing (usually just networks) and each section had to be opened by hand to "teach" it -
// and a refresh forgot it again, because that knowledge only lived in the page. The Worker now builds the directory itself:
//
//   * directoryStep()   reads the sections' listing pages a few at a time (a Worker call has a small subrequest budget) and
//                       remembers where it stopped, so a pass over everything finishes within a few cron ticks / visits and
//                       then repeats every REFRESH_MS. Called by the cron (maintenance) and, in the background, by /api/suggest.
//   * learnListing()    every section listing the Worker serves to the page (/api/scrape-categories) is added too, so whatever a
//                       visitor opens is remembered for EVERYONE and survives refreshes.
//
// Stored in its own key (`taxonomy-worker`) so it never fights the scraper's `taxonomy-index`; loadTaxonomy() (search.ts) merges both.
// ---------------------------------------------------------------------------------------------------------

type Kind = TaxEntry["k"];
interface Job { url: string; mode?: string; kind: Kind; pages: number }
interface Dir { e: TaxEntry[]; j: number; u: string | null; p: number; full: number; ts: number }

/** The same listing pages the page's Categories / Tags / Pornstars / Networks / Series sections read. `pages` = how deep to read. */
const JOBS: Job[] = [
  { url: "https://www.superporn.com/categories", kind: "category", pages: 3 },
  { url: "https://www.bdsmhole.com/categories/", kind: "category", pages: 2 },
  { url: "https://www.freesexvideos.xxx/categories/", kind: "tag", pages: 1 },
  { url: "https://2023.pornvideobb.com/tags/", kind: "tag", pages: 1 },
  { url: "https://www.bdsmhole.com/tags/", kind: "tag", pages: 1 },
  { url: "https://www.freesexvideos.xxx/sites/", mode: "sites", kind: "studio", pages: 3 },
  { url: "https://www.superporn.com/series", mode: "sites", kind: "studio", pages: 3 },
  { url: "https://www.bdsmhole.com/studios/", mode: "studios", kind: "studio", pages: 3 },
  { url: "https://2023.pornvideobb.com/studios/", mode: "studios", kind: "studio", pages: 3 },
  { url: "https://www.superporn.com/pornstars", mode: "models", kind: "model", pages: 8 },
  { url: "https://2023.pornvideobb.com/porn_actor/", mode: "models", kind: "model", pages: 8 },
  { url: "https://www.freesexvideos.xxx/models/", mode: "models", kind: "model", pages: 8 },
  { url: "https://www.bdsmhole.com/pornstars/", mode: "models", kind: "model", pages: 8 },
];

let knownFull = 0;                  // when the last finished pass ended, as seen by this isolate (see directoryStep)
const REFRESH_MS = 20 * 3600_000;        // a finished pass is repeated after this
const KV_TTL = 30 * 86400;
const MAX_ENTRIES = 15000;
const LOCK_KEY = "lock:directory";
const ALL_VIDEOS = /\/videos\/?(?:\d+\/?)?$/i;   // BDSMHole's "all videos" listing is not a studio / category

const keyOf = (u: string) => u.split("#")[0].replace(/\/+$/, "").toLowerCase();
const listOf = (d: any): any[] => (d?.models?.length ? d.models : d?.categories?.length ? d.categories : Array.isArray(d?.sections) ? d.sections : []);

function addEntry(map: Map<string, TaxEntry>, it: any, kind: Kind): number {
  const n = String(it?.name || "").replace(/\s+/g, " ").trim();
  const u = String(it?.link || "").split("#")[0];
  if (!n || !u || n.length > 60 || !/^https?:\/\//i.test(u) || ALL_VIDEOS.test(u)) return 0;
  const k = keyOf(u);
  const c = typeof it?.video_count === "number" ? it.video_count : undefined;
  const old = map.get(k);
  if (old) { if (c !== undefined) old.c = c; return 0; }
  const h = hostOfUrl(u);
  if (!h) return 0;
  map.set(k, c === undefined ? { n, u, k: kind, h } : { n, u, k: kind, h, c });
  return 1;
}

async function readDir(env: Env): Promise<Dir> {
  try {
    const d = (await env.SCRAPE_DATA.get(DIRECTORY_KEY, { type: "json" })) as Partial<Dir> | null;
    if (d && Array.isArray(d.e)) return { e: d.e, j: d.j || 0, u: d.u || null, p: d.p || 1, full: d.full || 0, ts: d.ts || 0 };
  } catch { /* an empty directory is fine: it is rebuilt */ }
  return { e: [], j: 0, u: null, p: 1, full: 0, ts: 0 };
}
const toMap = (e: TaxEntry[]) => { const m = new Map<string, TaxEntry>(); for (const x of e) if (x?.u) m.set(keyOf(x.u), x); return m; };
async function writeDir(env: Env, d: Dir, map: Map<string, TaxEntry>): Promise<void> {
  const e = [...map.values()].slice(-MAX_ENTRIES);
  try { await env.SCRAPE_DATA.put(DIRECTORY_KEY, JSON.stringify({ ...d, e, ts: Date.now() }), { expirationTtl: KV_TTL }); } catch { /* the next step retries */ }
}

/** What kind of page a listing is, from its URL and the listing's own `kind` / shape. */
function kindOfListing(page: string, kind: string, d: any): Kind {
  let path = "";
  try { path = new URL(page).pathname.toLowerCase(); } catch { /* keep */ }
  if (kind === "pornstars" || d?.models?.length || /\/(pornstars?|models?|porn[_-]actors?)(\/|$)/.test(path)) return "model";
  if (Array.isArray(d?.sections) && d.sections.length || kind === "pornsites" || kind === "studios" || /\/(series|sites|stud(?:y|ies|io|ios))(\/|$)/.test(path)) return "studio";
  if (kind === "porntags" || /\/tags?(\/|$)/.test(path)) return "tag";
  return "category";
}

/** Read the next few listing pages of the directory (resumes where the last call stopped). Safe to call often: it returns at once while the
 *  directory is fresh, and only one call works at a time. */
export async function directoryStep(env: Env, budget = 6, force = false): Promise<{ fetched: number; added: number; total: number } | null> {
  if ((env.LIVE_SCRAPE || "on").toLowerCase() === "off") return null;
  if (!force && knownFull && Date.now() - knownFull < REFRESH_MS) return null;        // this isolate already saw a finished pass: no need to read + parse the whole directory again
  let dir = await readDir(env);
  if (dir.full) knownFull = dir.full;
  if (!force && dir.full && Date.now() - dir.full < REFRESH_MS) return null;
  try { if (await env.CACHE.get(LOCK_KEY)) return null; await env.CACHE.put(LOCK_KEY, "1", { expirationTtl: 60 }); } catch { return null; }
  const map = toMap(dir.e);
  let { j, u, p, full } = dir;
  if (j >= JOBS.length) { j = 0; u = null; p = 1; }
  let fetched = 0, added = 0;
  while (fetched < budget && j < JOBS.length) {
    const job = JOBS[j];
    const url = u || job.url, pn = u ? p : 1;
    fetched++;
    let res: any = null;
    try { res = await scrapeListing(url, job.mode, u ? pn : null); } catch { res = null; }
    const items = res && !res.error ? listOf(res) : [];
    let gain = 0;
    for (const it of items) gain += addEntry(map, it, job.kind);
    added += gain;
    const nx = res?.next_page ? String(res.next_page) : "";
    if (nx && gain > 0 && pn < job.pages) { u = nx; p = pn + 1; }      // a page that adds nothing new ends this list (also stops a guessed page past the end)
    else { j++; u = null; p = 1; }                                       // a blocked / empty page just skips to the next list
  }
  if (j >= JOBS.length) { full = Date.now(); knownFull = full; }          // one whole pass done: repeat after REFRESH_MS
  const latest = await readDir(env);                                    // keep what listings taught the directory meanwhile
  for (const x of latest.e) if (x?.u && !map.has(keyOf(x.u))) map.set(keyOf(x.u), x);
  await writeDir(env, { e: [], j, u, p, full, ts: 0 }, map);
  try { await env.CACHE.delete(LOCK_KEY); } catch { /* the lock expires by itself after a minute */ }   // the next step may start right away
  return { fetched, added, total: map.size };
}

/** Cheap guard for request paths: at most one check per minute per isolate. */
let lastTick = 0;
export async function directoryTick(env: Env, budget = 4): Promise<void> {
  if (Date.now() - lastTick < 60_000) return;
  lastTick = Date.now();
  await directoryStep(env, budget).catch(() => undefined);
}

// ------------------------------------------------------------------------------------- learn from what visitors open
const pending = new Map<string, TaxEntry>();
let flushRunning = false;
let lastFlush = 0;
/** At most one flush per FLUSH_EVERY_MS per isolate. A flush reads + parses the WHOLE directory (up to 15,000 entries, ~1.5 MB), merges, stringifies
 *  it and writes it back to KV. It used to run ~4 s after EVERY listing page the Worker served, so scrolling deep through the pornstar list
 *  (a new page every second or two) kept re-parsing and re-writing the directory inside the same Worker that was serving those pages: CPU spikes
 *  that stalled the answers, and a KV write every few seconds against the free tier's 1,000 writes / day. */
const FLUSH_EVERY_MS = 10 * 60_000;
const FLUSH_MIN_NEW = 20;
/** A section listing the Worker just served: remember its pages (collected in memory, written to KV in rare batches). */
export function learnListing(env: Env, ctx: ExecutionContext, data: any): void {
  try {
    const items = listOf(data);
    if (!items.length) return;
    const kind = kindOfListing(String(data?.page || ""), String(data?.kind || ""), data);
    const tmp = new Map<string, TaxEntry>();
    for (const it of items) addEntry(tmp, it, kind);
    for (const [k, v] of tmp) pending.set(k, v);
    if (pending.size > 5000) for (const k of [...pending.keys()].slice(0, pending.size - 5000)) pending.delete(k);
    if (!flushRunning && pending.size >= FLUSH_MIN_NEW && Date.now() - lastFlush >= FLUSH_EVERY_MS) {
      flushRunning = true; lastFlush = Date.now();
      ctx.waitUntil(flushLearned(env).catch(() => undefined).finally(() => { flushRunning = false; }));
    }
  } catch { /* learning is a bonus, never an error */ }
}
async function flushLearned(env: Env): Promise<void> {
  const take = [...pending.entries()];
  pending.clear();
  if (!take.length) return;
  const dir = await readDir(env);
  const map = toMap(dir.e);
  let added = 0;
  for (const [k, v] of take) if (!map.has(k)) { map.set(k, v); added++; }
  if (added) await writeDir(env, dir, map);
}

export async function directoryStatus(env: Env): Promise<Record<string, unknown>> {
  const d = await readDir(env);
  const by: Record<string, number> = {};
  for (const x of d.e) by[x.k] = (by[x.k] || 0) + 1;
  return { entries: d.e.length, by_kind: by, pass_done_at: d.full ? new Date(d.full).toISOString() : null, updated_at: d.ts ? new Date(d.ts).toISOString() : null, next_job: d.j < JOBS.length ? JOBS[d.j].url : "(pass complete)" };
}
