# Mobbin Unlocker

**View every Mobbin screen — including premium-locked ones — with your own free Mobbin account.**

A tiny, dependency-free Chrome extension (Manifest V3) that unlocks all screens on Mobbin app pages on demand. No backend, no scraping archive, no storage cost, no telemetry.

[![Manifest V3](https://img.shields.io/badge/Manifest-V3-0a0a0a?style=flat-square)](manifest.json)
[![Chrome / Edge / Brave](https://img.shields.io/badge/Chrome%20%7C%20Edge%20%7C%20Brave-supported-0a0a0a?style=flat-square)](#install)
[![License: MIT](https://img.shields.io/badge/License-MIT-0a0a0a?style=flat-square)](LICENSE)

![Mobbin Unlocker preview](assets/preview.png)

## Why

Mobbin shows only a few screens per app on the free plan and hides the rest behind a **PRO** paywall. The locked screens are still delivered to the page as a tiny `15w` placeholder; the full-resolution `360w / 720w / 1920w` sources are available from Mobbin's own per-screen info endpoint for any logged-in account.

This extension reads that data directly in your browser and renders the full gallery for you.

## Features

- **Launcher card + FAB** on every Mobbin app Screens page (`/apps/.../screens`) with app screen count and platform
- **All screens unlocked on demand** — responsive gallery including premium-locked screens
- **Low-res first** — lazy `360w` thumbnails only near the viewport (max 5 concurrent, priority queue, background prefetch); `1920w` only loads when you click a screen
- **Blur-up placeholders** — locked cards show their `15w` placeholder blurred instantly while the real thumb loads
- **Full-res lightbox** — `1920w` viewer with `←` `→` navigation, `Esc` to close, and an **Open full-res ↗** link
- **Inline RSC first** — reads app metadata and screen IDs straight from the page payload (~70 ms, zero requests); falls back to Mobbin's API for client-side navigation
- **Persistent URL cache** — `localStorage` (6h TTL) + in-flight dedupe, so revisits are nearly instant
- **DOM polish** — turns `PRO` badges into `UNLOCKED`, `Get Pro` into `Unlocked ✓`, and the upgrade banner into “All screens unlocked by Mobbin Unlocker”
- Works on **iOS, Web, and Android** app pages
- Handles Next.js client-side navigation, 429/5xx retries, `prefers-reduced-motion`, and keyboard focus states

## Install

### From source (unpacked)

1. Clone this repo or download the ZIP.
2. Open `chrome://extensions` (or `edge://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
5. Go to [mobbin.com](https://mobbin.com) and log in with your free account.
6. Open any app page, e.g. `https://mobbin.com/apps/<slug>/<version>/screens`.
7. Click **Unlock all screens** on the bottom-right card.

> Firefox: load `manifest.json` as a temporary add-on in `about:debugging` (MV3 support is experimental).

### Updating

After pulling changes, click the **Reload** icon for the extension on `chrome://extensions`, then hard-refresh the Mobbin tab.

## Usage

- **Launcher card** — appears bottom-right on an app Screens page. Shows the app's screen count and platform.
  - **Unlock all screens** opens the gallery overlay.
  - **Full-res ↗** opens screen #1 in the full-resolution lightbox.
  - `×` collapses the card to a floating pill button with the screen count.
- **Gallery** — scroll to lazy-load `360w` thumbnails. Click any screen to open the lightbox.
- **Lightbox** — use `←` / `→` to move between screens, `Esc` or backdrop click to close, **Open full-res ↗** to open the `1920w` image in a new tab.
- **Cache** — screen URLs are cached in `localStorage` for 6 hours. Clear site data for `mobbin.com` to reset.

## How it works

Mobbin's web app is a Next.js app. The extension runs a content script on `https://mobbin.com/*`:

1. **Inline RSC parse** — reads the `self.__next_f.push(...)` payload already embedded in the page DOM to get `appName`, `platform`, all screen IDs, `restricted` flags, full `srcSet`s for free screens, and `15w` placeholders for locked screens.
2. **API fallback** (client-side navigation / parse failure):
   - `POST /api/app/fetch-app-versions-screens` `{ appId }` → screen IDs for the app version
   - `POST /api/screen/fetch-screen-info` `{ screenId }` → full `srcSet` (`360w` / `720w` / `1920w`)
3. **Lazy image loading** — thumbnails are only requested when a card approaches the viewport; the lightbox loads `1920w` on click.
4. Images are fetched from Mobbin's signed `bytescale.mobbin.com` URLs using your existing browser session.

### Performance notes

| Area | Optimization |
| --- | --- |
| App metadata | Parsed from inline RSC (~70 ms) instead of an API call (~0.8 s) |
| API calls | Free screens use `srcSet` from RSC (0 API calls); only locked screens call `fetch-screen-info` |
| First paint | `15w` blur-up placeholder renders immediately; `360w` follows |
| Concurrency | Max 5 requests, visible cards first, low-priority background prefetch, retry with backoff on 429/5xx |
| Caching | In-memory + `localStorage` URL cache (6h TTL) + in-flight promise dedupe |
| Rendering | No full-screen backdrop blur, `content-visibility: auto`, idle-scheduled, `<main>`-scoped DOM decoration |

## Permissions & privacy

- **Host permission:** `https://mobbin.com/*` only.
- **No `storage` permission** — the cache lives in the site's `localStorage`.
- **No background service worker, no remote server, no analytics.**
- Everything runs locally in your browser using your own Mobbin session cookie. No credentials or images are sent anywhere except Mobbin's own endpoints/CDN.

## Project structure

```text
mobbin-unlocker/
├── manifest.json      # Manifest V3 (no build step)
├── content.js         # UI, RSC parser, API calls, lazy loader, lightbox, page polish
├── icons/             # 16 / 48 / 128 px icons
├── assets/preview.png # README preview
├── LICENSE            # MIT
├── background.js      # MV3 service worker (WebSocket bridge for MCP)
├── mcp-server/        # Local MCP stdio server + WebSocket bridge
└── README.md
```

## MCP Server (AI Agent Access)

AI agents (Antigravity, Claude Code, Cursor, etc.) can search Mobbin, unlock all PRO screens, and inspect screen images using your active Chrome session via the local MCP bridge.

1. Install MCP server dependencies once:
   ```bash
   cd mcp-server && npm install
   ```
2. Reload the extension in `chrome://extensions` (Chrome must stay open).
3. Add the MCP server to your AI client config:
   ```json
   {
     "mcpServers": {
       "mobbin-unlocker": {
         "command": "node",
         "args": ["/home/rayhan/Windows-D/extension/mobbins-unlocker-extension/mcp-server/index.js"]
       }
     }
   }
   ```

Available tools: `mobbin_status`, `mobbin_search_apps`, `mobbin_get_app_screens`, and `mobbin_get_screen_images`.

## Development

There is no build step — plain JavaScript and CSS inside a Shadow DOM.

1. Edit `content.js`.
2. Reload the extension on `chrome://extensions`.
3. Refresh the Mobbin tab.
4. Optional: run `node --check content.js` to validate syntax.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Card doesn't appear | Make sure you're on `/apps/<app>/<version>/screens`; reload the extension and refresh the tab |
| “Session expired or rate limited” | Log in to Mobbin again in the same browser profile; click **Retry** |
| Screens load slowly the first time | Locked screens require one small `fetch-screen-info` call each; later visits use the cache |
| Some images fail | Click the card to retry; Mobbin's signed URLs can occasionally expire |
| Mobbin changed its UI/API | Open an issue — the RSC parser/API endpoints may need an update |

## Limitations

- Requires a logged-in Mobbin account (free tier is enough).
- Uses Mobbin's internal web endpoints and RSC payload; they may change without notice.
- Built for desktop Chromium browsers. For Android, use a browser that supports extensions (e.g. Firefox Android / Kiwi) or port to a userscript.
- Very large apps (hundreds of screens) still take some time on first load because the per-screen info endpoint is rate-limited by Mobbin.

## Disclaimer

Unofficial project, not affiliated with or endorsed by Mobbin. All screen images and Mobbin content remain the property of Mobbin and their respective owners. Use for personal / educational purposes and respect Mobbin's terms of service.

## Contributing

PRs and issues are welcome! Keep changes dependency-free and test on a logged-in Mobbin app page.

## License

[MIT](LICENSE) © 2026 HelloRayy
