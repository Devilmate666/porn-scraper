/** Data delivery for the Worker (same rules as delivery.py): clean names / titles, finished card tags, one shape per item.
 *  Pure functions on COPIES - KV / cache objects are never mutated. */
const UPPER = new Set(["hd","uhd","pov","bbc","bbw","bdsm","dp","mmf","ffm","mff","milf","dilf","jav","xxx","vr","tv","dvd","usa","uk","asmr","cfnm","gfe","atm","ii","iii","iv","ai","vip","dj","bj","jk","ts","lgbt","4k","2k","8k","pawg","joi","fmm"]);
const SMALL = new Set(["a","an","the","and","or","but","nor","of","in","on","at","to","for","with","by","from","vs","via","as","up","is"]);

export function cleanText(s: unknown): string {
  let t = String(s ?? "");
  for (let i = 0; i < 2; i++) {
    const u = t.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (m, g) => {
      const l = String(g).toLowerCase();
      if (l === "amp") return "&"; if (l === "lt") return "<"; if (l === "gt") return ">";
      if (l === "quot") return '"'; if (l === "apos") return "'"; if (l === "nbsp") return " ";
      const n = l[1] === "x" ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    });
    if (u === t) break; t = u;
  }
  return t.normalize("NFC").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u2060\ufeff]/g, "").replace(/\s+/g, " ").trim();
}
function letterCase(s: string): "upper" | "lower" | "mixed" {
  const letters = s.match(/\p{L}/gu) || [];
  if (letters.length < 4) return "mixed";
  const up = letters.filter((c) => c !== c.toLowerCase()).length;
  return up === 0 ? "lower" : up === letters.length ? "upper" : "mixed";
}
const cap = (w: string): string => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w);
function capWord(w: string): string {
  const core = w.replace(/^[()\[\]{}"'.,:;!?*_]+|[()\[\]{}"'.,:;!?*_]+$/g, "");
  if (!core) return w;
  const low = core.toLowerCase();
  let fixed: string;
  if (UPPER.has(low)) fixed = low.toUpperCase();
  else if (core.includes("-")) fixed = core.split("-").map(capWord).join("-");
  else if (core.length > 2 && core[1] === "'" && /\p{L}/u.test(core[0])) fixed = core[0].toUpperCase() + "'" + cap(core.slice(2));
  else if (core.length > 3 && low.startsWith("mc") && /\p{L}/u.test(low[2])) fixed = "Mc" + cap(core.slice(2));
  else fixed = cap(core);
  return w.replace(core, fixed);
}
function smartTitle(s: string, name: boolean): string {
  const words = s.split(" "), last = words.length - 1;
  return words.map((w, i) => (!name && i > 0 && i < last && SMALL.has(w.replace(/[^\p{L}]/gu, "").toLowerCase()) ? w.toLowerCase() : capWord(w))).join(" ");
}
export const fixTitle = (s: unknown): string => { const t = cleanText(s); return t && letterCase(t) !== "mixed" ? smartTitle(t, false) : t; };
export const fixName = (s: unknown): string => { const t = cleanText(s); return t && letterCase(t) !== "mixed" ? smartTitle(t, true) : t; };
export const nameKey = (s: unknown): string => String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");

type Chip = { name: string; link: string };
function chip(x: any): Chip | null {
  const name = fixName(typeof x === "string" ? x : x?.name || x?.label || x?.title);
  return name ? { name, link: typeof x === "string" ? "" : String(x?.link || x?.url || "") } : null;
}
function chips(arr: any[] | undefined): Chip[] {
  const seen = new Set<string>(), out: Chip[] = [];
  for (const x of arr || []) { const c = chip(x); const k = c && nameKey(c.name); if (c && k && !seen.has(k)) { seen.add(k); out.push(c); } }
  return out;
}
const host = (l: string) => (/^https?:\/\/([^/:?#]+)/i.exec(l || "")?.[1] || "").toLowerCase();

/** what a card shows, from a video page's metadata (same as cardMetaFromPage in the page / card_from_page in Python) */
export function cardFromPage(page: any, link: string) {
  const g: Record<string, any[]> = {};
  for (const grp of page?.groups || []) if (grp?.items?.length) g[grp.kind] = grp.items;
  const pick = (a?: any[]) => (a?.length ? chip(a[0]) : null);
  const stars = chips(g.models);
  if (host(link).endsWith("superporn.com")) return { network: pick(g.studios) || pick(g.platform), genre: pick(g.categories), stars };
  return { network: pick(g.studios) || pick(g.platform) || pick(g.uploaders), genre: pick(g.categories) || (host(link).includes("pornvideobb.") ? pick(g.tags) : null), stars };
}

/** one listing item in its final shape (a copy). `page` = cached metadata of that video, or null */
export function finishItem(item: any, page: any | null): any {
  if (!item || typeof item !== "object") return item;
  const o = { ...item };
  if ("title" in o) o.title = fixTitle(o.title);
  const links: any[] = (Array.isArray(o.meta_links) ? o.meta_links : []).filter((m: any) => m?.label).map((m: any) => ({ ...m, label: fixName(m.label) }));
  const have = new Set(links.map((m) => m.type + "|" + nameKey(m.label)));
  const add = (t: string, c: Chip | null) => { if (c && !have.has(t + "|" + nameKey(c.name))) { have.add(t + "|" + nameKey(c.name)); links.push({ type: t, label: c.name, link: c.link }); } };
  const hasStar = links.some((m) => m.type === "pornstar"), hasNet = links.some((m) => m.type === "studio" || m.type === "series"), hasGen = links.some((m) => m.type === "genre");
  if (page && !page.error) {
    const c = cardFromPage(page, String(o.link || ""));
    if (!hasStar) c.stars.forEach((s) => add("pornstar", s));
    if (!hasNet) add("studio", c.network);
    if (!hasGen) add("genre", c.genre);
    o.meta_done = true;
    if (!String(o.title || "").trim() && page.title) o.title = fixTitle(page.title);
  } else {
    o.meta_done = hasStar && hasNet && hasGen;
  }
  o.meta_links = links;
  return o;
}

/** a scrape answer with every item finished from the metadata the caller could look up */
export async function enrichResults(results: any[], lookup: (url: string) => Promise<any | null>): Promise<any[]> {
  const urls = [...new Set(results.flatMap((r) => (r?.items || []).map((i: any) => i?.link)).filter((l: any) => typeof l === "string" && /^https?:\/\//i.test(l)))] as string[];
  const pages = new Map<string, any>();
  await Promise.all(urls.map(async (u) => { try { const p = await lookup(u); if (p) pages.set(u, p); } catch { /* no metadata: card stays as it is */ } }));
  return results.map((r) => (r && Array.isArray(r.items) ? { ...r, items: r.items.map((i: any) => finishItem(i, pages.get(i?.link) || null)) } : r));
}
