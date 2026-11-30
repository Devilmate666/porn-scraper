export interface Env {
  CACHE: KVNamespace;
  SCRAPE_DATA: KVNamespace;
  /** D1 database: accounts, sessions, synced favorites (optional: login is off without it) */
  DB?: D1Database;
  /** Random 32+ char secret that signs session tokens (wrangler secret AUTH_SECRET) */
  AUTH_SECRET?: string;
  /** Username of the admin account (a normal account that registered with this name); see admin.ts */
  ADMIN_USERNAME?: string;
  /** Registrations allowed per network per window (default "1", "0" = unlimited) and the window in days (default "30"); see signup.ts */
  SIGNUP_MAX_PER_IP?: string;
  SIGNUP_WINDOW_DAYS?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  /** Cloudflare statistics in the admin panel (see visits.ts / AUTH.md): read-only API token (secret) + ids */
  CF_ANALYTICS_TOKEN?: string;      // API token with Account > Account Analytics: Read (and Zone > Analytics: Read for a custom domain)
  CF_ACCOUNT_ID?: string;           // only needed when CLOUDFLARE_ACCOUNT_ID is not available to the Worker
  CF_WEB_ANALYTICS_TAG?: string;    // Web Analytics site tag of the Pages project
  CF_ZONE_ID?: string;              // zone id, only for a site on your own domain
  WORKER_NAME?: string;             // default "porn-archive-api"
  /** Live backend (your Flask app, e.g. behind a Cloudflare Tunnel). Asked FIRST when set; KV/native are the fallbacks. */
  BACKEND_URL?: string;
  /** "live" (default) = backend/native first, KV fallback.  "kv" = KV first. */
  MODE?: string;
  /** "on" (default): the Worker scrapes the websites itself. "off": backend/KV only. */
  LIVE_SCRAPE?: string;
  /** Extra hosts the Worker may scrape on request, comma separated (the 4 built-in sources + scraper catalog are always allowed). */
  ALLOWED_HOSTS?: string;
  /** "1" = allow any public host (disables the allowlist). */
  ALLOW_ANY?: string;
  /** Max native scrapes per client IP per minute (default 90). */
  RATE_PER_MIN?: string;
  /** Live video-page reads one /api/metadata-batch request may start (default 12; raise only on a paid Workers plan, which allows more subrequests) */
  META_LIVE_PER_REQUEST?: string;
  /** Chaturbate affiliate campaign slug for the fallback endpoint (default "dvafl"). */
  CHATURBATE_WM?: string;
  /** Comma list of direct cam platforms to fetch, default "chaturbate,stripchat,cam4,camsoda". */
  CAM_PROVIDERS?: string;
  /** Optional proxy for Lemoncams scraping (e.g., "https://r.jina.ai/http://"). */
  LEMONCAMS_PROXY?: string;
  /** Watchdog: lets the Worker's cron start the GitHub scraper workflow when data is stale. */
  GITHUB_TOKEN?: string;      // fine-grained PAT with Actions: read & write (set as secret)
  GITHUB_REPO?: string;       // "owner/name"
  GITHUB_REF?: string;        // default "main"
  GITHUB_WORKFLOW?: string;   // default "scrape-live.yml"
}
