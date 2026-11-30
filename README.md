# Porn Archive

One search page, two ways to run it:

| | Online | Local |
|---|---|---|
| Runs on | Cloudflare Worker + Pages, scrapers on GitHub Actions | your Windows PC (`VideoScraper.exe`, Flask inside) |
| Needs Cloudflare/GitHub | yes | no |
| Built by | `run.bat` | `build.bat` |
| Page source | `web/` | `web/` (same files, online address removed by `local/localize.py`) |

## Layout

```
worker/    Cloudflare Worker (TypeScript): API, search, live scraping, login, admin
  src/  migrations/  wrangler.toml  package.json
web/       index.html, admin.html, sw.js, manifest, icons/   -> Cloudflare Pages (and bundled in the .exe)
engine/    Python scraping engine shared by both sides
  scraper_kv.py          entry point of the scheduled GitHub Actions scrapers
  scraper.py searchkit.py livecams.py channels.py metadata.py cache/
local/     Windows app only (never uploaded): app.py launcher.py fsv_local.py delivery.py
           localize.py prepare_local.py installer.iss live-tunnel.bat tests/
.github/   deploy.yml (Worker + Pages), scrape-live.yml, scrape-full.yml
build.bat  build the local app          run.bat  deploy the online version        tools/check.ps1  checks used by run.bat
```

## build.bat: local app

Double-click. Creates `.venv`, takes the CURRENT page from `web/`, builds `dist\VideoScraper\VideoScraper.exe`,
verifies it and starts it once on a spare port as a test, and builds `installer_output\VideoScraper-Setup.exe` if
Inno Setup 6 is installed. It never touches Git or Cloudflare; run it again after any change.
Run from source without building: `pip install -r local/requirements.txt` then `python local/launcher.py`.
Settings (optional): copy `local/.env.example` to `local/.env`. `VIDEOSCRAPER_PORT`, `VIDEOSCRAPER_NO_BROWSER=1`,
`VIDEOSCRAPER_DATA` (where the 4K list is cached; default `%LOCALAPPDATA%\VideoScraper`).
Bandwidth settings: see "Local app: bandwidth" below.

## run.bat: online deploy

Uploads ONLY the deployable files (the allowlist in `.gitignore`: `.github/ worker/ web/ engine/ README.md`) with a
force-push. Files removed locally, or no longer on the allowlist, disappear from GitHub on the next push.
`run.bat fresh` additionally replaces the whole history with a single commit (asks you to type YES).
GitHub Actions then deploys the Worker and the page, and `tools/check.ps1` waits and tests the live Worker.
`local/`, `tools/` and both .bat files stay on your PC only: back them up yourself, or add them to the allowlist.

First-time setup, repository secrets (Settings > Secrets and variables > Actions):
`CLOUDFLARE_API_TOKEN` (needs Workers, Pages, KV and Account > D1 > Edit), `CLOUDFLARE_ACCOUNT_ID`, `AUTH_SECRET`
(random 32+ characters). Optional: `GH_DISPATCH_TOKEN` (lets the Worker trigger a scrape), `BACKEND_URL`,
`CF_ANALYTICS_TOKEN`. Optional variables: `ALLOWED_HOSTS`, `WORKER_MODE`, `CHATURBATE_WM`, `CAM_PROVIDERS`,
`CF_WEB_ANALYTICS_TAG`, `CF_ZONE_ID`. KV namespaces and the D1 database are created by the workflow.

## Local app: bandwidth

The Windows app is meant to use the network only when you use it:

- Nothing is downloaded at start. The list read-ahead (tags, categories, studios) begins when the page is first opened, one list at a time with a short rest
  between them. A PC that only serves as the live backend (`local/live-tunnel.bat`) downloads nothing until it is asked.
- The pornstar read-ahead and the FreeSexVideos 4K crawl are not done at start: they are read the first time a tab / the 4K filter needs them.
- The 4K list is crawled at most once per 30 minutes (also after a failed try) and refreshed after 12 hours.
- One listing page starts at most 24 background video-page reads; the other cards finish when they are needed.

All of it can be tuned in `local/.env` (copy `local/.env.example`; the bandwidth lines in it are commented out):
`WARM_ON_START=0` (no read-ahead), `WARM_STARS=1`, `WARM_STAR_PAGES`, `WARM_4K=1`, `WARM_PAUSE`, `FOURK_MAX_AGE_H`, `FOURK_RETRY_MIN`, `ENRICH_MAX_LOADS`.

## Page notes

Category, pornstar, tag, network and series tiles show no corner badge (website name, General / BDSM). The badge markup is still there, hidden by one CSS rule in
`web/index.html` (next to `.site-label.shared`), because Favorites reads it as the tile's subtitle. Remove that rule to show the badges again.

Card tags: `META_LIVE_PER_REQUEST` in `worker/wrangler.toml` `[vars]` (default 12) is how many video pages one card-tag batch request may read live;
raise it only on a paid Workers plan (more subrequests allowed).

## Scheduled scrapers

`scrape-live.yml` refreshes the fast lists, `scrape-full.yml` the full catalogue (also manually: Actions > Run
workflow). Both run `python engine/scraper_kv.py` and write to Cloudflare KV.

## Optional: this PC as live backend

`local/live-tunnel.bat` starts the app plus a Cloudflare quick tunnel. Save the printed `https://...trycloudflare.com`
address as the GitHub secret `BACKEND_URL` and re-run "Deploy Worker + Frontend". The Worker then also asks your PC for
fresh search, endless scroll and live TV; if the PC is off it falls back to its cache. The address changes on every start.

## Accounts and admin

Login uses the D1 database and `AUTH_SECRET`; the admin account name is `ADMIN_USERNAME` in `worker/wrangler.toml`
(first account registered with that name becomes admin). Admin page: `/admin.html`.

## Tests

`python -m pytest local/tests -q` (offline; all upstream sites are mocked). `cd worker && npm ci && npm run typecheck`.

## Smart TVs (TV mode)

Open the site in the TV's browser. TV mode switches on by itself for Samsung (Tizen), LG (webOS), Fire TV, Android TV,
Sony, Hisense/VIDAA, consoles and Chromecast; force it with `?tv=1` or turn it off with `?tv=0` (remembered).
- **Any screen size / aspect ratio:** one scale unit (`--tv-u` = 1% of the 16:9-safe width) drives the root font size, so 720p, 1080p,
  4K and 8K look the same. Columns follow the aspect ratio (ultra-wide 5, 16:9 4, 4:3 3, portrait 2, tiny 1) with a minimum card
  width, so cards fill the row exactly. The page uses the whole picture (no 1400px / 780px column) with overscan margins.
- **Layout:** slim pinned top bar, search/quality scroll away, side menu opens by itself while the remote is in it, the player
  fills the picture (video letter-boxed, controls inside the safe area), focus ring is never clipped.
- **Speed:** no blur/shadow/entrance/shimmer animations, off-screen cards are not drawn (`content-visibility`, real card height
  measured into `--tv-ci`), arrow keys move inside the grid from the neighbouring cards only, held keys do one step per frame.
- Arrow keys move to the card/button that is really next to it on screen; OK opens it. Menus and dialogs trap the remote;
  Back closes the player/panel/menu first, otherwise it goes back in the browser.
- In the player: OK = play/pause, Left/Right = seek 10 s, Up/Down = reach the controls; Play/Pause/Stop/Rewind/Fast-forward keys work.
- Closing the player puts the focus back on the card you opened.
All of it lives in the `tvModeStyle` / `tvModeScript` block at the end of `web/index.html`. Needs a TV browser from about 2020 on
(Chromium 87+; `content-visibility` and `min()/max()/clamp()` are used only where supported and degrade gracefully).
