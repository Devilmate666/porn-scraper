// ---------------------------------------------------------------------------------------------------------
// Live streams + direct downloads (the three handlers src/index.ts routes before everything else).
//
//   GET /api/live-stream?u=<page>   -> in-app stream for a live TV channel: {hls, referer, iframe}
//   GET /api/hls?u=<url>&r=<page>   -> HLS proxy (playlists are rewritten so every segment comes back through here)
//   GET /api/dl?u=<file>&r=<page>   -> attachment download of a video file (&probe=1 only checks that it can be fetched)
//
// Live TV channels come from klubnichka.live and are resolved + proxied by channels.ts; this file only hands them over.
// ---------------------------------------------------------------------------------------------------------
import { isBlockedHost } from "./scrape";
import { isChannelHost, handleChannelStream, handleChannelHls } from "./channels";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const reply = (headers: Record<string, string>, status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...headers, ...JSON_HEADERS } });

/** GET /api/live-stream?u=<channel page>  (&debug=1 lists every step the Worker took to find the stream) */
export async function handleLiveStream(url: URL, headers: Record<string, string>, secret = ""): Promise<Response> {
  const u = (url.searchParams.get("u") || "").trim();
  if (isChannelHost(u)) return handleChannelStream(u, headers, url.searchParams.has("debug"), secret, url.origin);
  return reply(headers, 200, { error: "This address has no in-app live stream" });
}

/** GET /api/hls: only streams that belong to a klubnichka.live player (its page, or a player page this Worker found and signed, is the Referer) are relayed - this is not an open proxy */
export async function handleHls(request: Request, url: URL, headers: Record<string, string>, secret = ""): Promise<Response> {
  return handleChannelHls(request, url, headers, isBlockedHost, secret);
}

// ------------------------------------------------------------------ downloads
const cleanName = (n: string) => (n || "video").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "video";
const attachment = (name: string) => {
  const n = cleanName(name);
  const ascii = n.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(n)}`;
};

/** GET /api/dl?u=<file url>&r=<page it came from>&n=<file name>[&probe=1] */
export async function handleDownload(request: Request, url: URL, headers: Record<string, string>): Promise<Response> {
  const probe = url.searchParams.has("probe");
  let target: URL;
  try { target = new URL(url.searchParams.get("u") || ""); } catch { return reply(headers, 400, { ok: false, error: "bad address" }); }
  if (!/^https?:$/.test(target.protocol) || isBlockedHost(target.hostname)) return reply(headers, 403, { ok: false, error: "blocked address" });
  if (/\.m3u8(?:$|\?)/i.test(target.pathname + target.search)) return reply(headers, 200, { ok: false, error: "live streams cannot be saved as a file" });

  const h: Record<string, string> = { "User-Agent": UA, Accept: "*/*", "Accept-Language": "en-US,en;q=0.9" };
  try { const r = new URL(url.searchParams.get("r") || ""); if (/^https?:$/.test(r.protocol)) { h.Referer = r.toString(); h.Origin = r.origin; } } catch { /* no referer */ }
  const range = request.headers.get("Range");
  if (probe) h.Range = "bytes=0-0";                          // the probe reads one byte: enough to know the server talks to the Worker
  else if (range) h.Range = range;

  let up: Response;
  try { up = await fetch(target.toString(), { headers: h, redirect: "follow" }); } catch { return reply(headers, probe ? 200 : 502, { ok: false, error: "the file server did not answer" }); }
  try { if (isBlockedHost(new URL(up.url || target.toString()).hostname)) return reply(headers, 403, { ok: false, error: "blocked address" }); } catch { /* keep */ }

  const type = (up.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  const playable = (up.status === 200 || up.status === 206) && !!up.body && !/^text\/|html|json|mpegurl/.test(type);
  if (probe) {
    const range = up.headers.get("Content-Range") || "";
    const size = Number((range.match(/\/(\d+)$/) || [])[1]) || Number(up.headers.get("Content-Length")) || 0;
    try { await up.body?.cancel(); } catch { /* ignore */ }
    return reply(headers, 200, playable ? { ok: true, type: type || "video/mp4", size: up.status === 206 ? size : size } : { ok: false, status: up.status });
  }
  if (!playable) { try { await up.body?.cancel(); } catch { /* ignore */ } return reply(headers, up.status === 404 ? 404 : 502, { ok: false, error: `the file server answered HTTP ${up.status}` }); }

  const out: Record<string, string> = {
    ...headers,
    "Content-Type": type || "video/mp4",
    "Content-Disposition": attachment(url.searchParams.get("n") || target.pathname.split("/").pop() || "video"),
    "Cache-Control": "no-store",
    "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, Content-Range",
  };
  for (const k of ["Content-Length", "Content-Range", "Accept-Ranges"]) { const v = up.headers.get(k); if (v) out[k] = v; }
  return new Response(up.body, { status: up.status === 206 ? 206 : 200, headers: out });
}
