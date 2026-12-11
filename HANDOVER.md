# IsoTabs: handover for Claude

> **راهنمای استفاده:** روی سیستم جدید ریپو را clone کن، Claude Code را داخل همان پوشه باز کن و بنویس:
> «فایل HANDOVER.md را بخوان و ادامه بده».

Written 2026-12-11, when the owner moved from Windows to Linux. It holds what `git clone` does not bring:
project state, decisions, traps and the next steps. **This repo is public: never put IPs, proxies, emails,
tokens or browsing data in this file.**

## Start here

1. The owner speaks Persian. **Reply in Persian**; code, commits and docs in this repo are in English.
2. Read this file, then [README.md](README.md). Read
   [docs/handoff-antifingerprint.md](docs/handoff-antifingerprint.md) only for the original design ideas: it describes
   1.1.1 and much of it is no longer true.
3. Run `git fetch && git status` first. The state below is from the date above.

## Anti-fingerprinting: fixed in 1.1.2

In 1.1.0 and 1.1.1 it did not work at all in the real app: `spoof.js` crashed in every tab, WebRTC showed the real IPs even
behind a proxy, and any page could list the installed fonts. Earlier tests missed it because they stubbed the IPC handler
instead of running the app. **Never stub anything when testing this; run `npm test`.**

`npm test` ([test/real-app.js](test/real-app.js)) starts the real app on a throwaway profile, with a Windows, a macOS, a
Linux and a proxied tab, and compares what a page reads (top page, iframes, popups, workers, request headers, WebRTC) with
the identity the tab claims. It opens windows for about a minute; `-v` also prints what each page saw. All checks passed on Windows on 2026-12-11; it has not run on Linux yet.

How it works now:

- `src/protect.js` attaches Electron's debugger (CDP) to every tab and popup. It sets the time zone and locale natively, and
  injects `spoof.js` into workers and empty iframes, which no preload reaches. It also sets the WebRTC policy.
- CDP commands sent before the first load are not answered until it starts. Queue them, never await them before `loadURL`.
- Workers and cross-site frames start paused and **must** be resumed (`runIfWaitingForDebugger`) or they hang forever.
- Electron has no `Session.partition`. A tab is found by its session object, `tab.session`.
- `session.setUserAgent` only reaches WebContents created later, and misses popups and cross-site frames even then. So the
  header is also set in `onBeforeSendHeaders`, and `navigator.userAgent` in `spoof.js`.

Known gaps:

- **Installed fonts still show to pages that measure DOM text.** Canvas, `fonts.check` and `queryLocalFonts` are covered.
- Shared workers are not covered: they show the real platform, core count and full Chrome version.
- WebGL limits and extensions are the real GPU's; only its name is faked. Pages can also find `contextIsolation: false`
  traces if they look hard enough.
- Canvas noise is detectable: reading back a solid color gives slightly wrong values.
- Sites show up in the tab's claimed language, and a tab's languages and time zone do not match its proxy's country.

## What the project is

An Electron 45 (Chromium 156) browser. Every tab is an isolated, persistent browser with its own name, color, cookies,
storage, proxy and fake fingerprint. Plain JS, no bundler, no runtime dependencies.

- Repo: https://github.com/Geeknux/IsoTabs (public). Work goes straight to `main`; there are no other branches.
- On the old machine the same repo was checked out as `HeadlessBrowser` and as `IsoTabs`. Both were clean and fully pushed.

What the owner asked for:

1. Tabs share nothing, each keeps its own session and cookies on disk, and each has a name the owner chooses.
2. No site or server may collect the real fingerprint, **installed fonts included**, or detect a headless browser. Each
   tab sends different fake data that stays stable across restarts.

| File | Role |
|---|---|
| `src/main.js` | Main process: tabs, sessions, proxy, menus, permissions, persistence, IPC |
| `src/identity.js` | `identityFromSeed(seed)`: deterministic fake identity (OS, UA, screen, GPU, fonts, time zone) |
| `src/spoof.js` | Preload for page tabs: patches the fingerprintable APIs. Runs with `contextIsolation: false` |
| `src/protect.js` | What page JavaScript cannot fake: time zone, locale, WebRTC policy, workers |
| `src/preload.js` | Bridge for the browser's own UI (`window.browser`), with `contextIsolation: true` |
| `src/renderer/` | UI: tab strip, address bar, blank page, proxy prompt |

Saved data is in `%APPDATA%\IsoTabs` on Windows and `~/.config/IsoTabs` on Linux: `tabs.json` (name, color, URL, seed,
proxy), `Partitions/tab-<id>` and `SessionCookies/` (encrypted by the OS keystore).

## State on 2026-12-11

- `package.json` is at 1.1.2. Everything is committed and pushed.
- The public release is still **v1.0.0**. v1.0.1 is an unpublished draft holding only a checksum file: the owner
  **cancelled that upload** on 2026-11-01. Do not publish a release unless asked.
- Uploading the ~235 MB of builds failed repeatedly on the owner's connection. Building and releasing with GitHub Actions
  was suggested and not answered.
- There is no LICENSE file. This was raised; the owner has not decided.
- `npm test` covers the fake identity only. The old end-to-end test of the browser itself (17 checks: tabs, cookies,
  renaming, restart) was a throwaway script and is gone.

## Moving to Linux

```bash
git clone https://github.com/Geeknux/IsoTabs.git && cd IsoTabs
npm install && npm start
```

The old machine used Node 24.16 and npm 12.0. `postinstall` downloads Electron itself because npm 12 skips dependency
install scripts.

Known:

- 1.0.x passed its tests as an AppImage on Ubuntu 24.04 under WSL. **1.1.x has never run on Linux.**
- Build the AppImage with `npm run dist:linux`. `dist:linux:docker` only works on Windows (it uses `%cd%`).
- Ubuntu 23.10+ blocks Chromium's sandbox; the README has the sysctl. The AppImage then starts with `--no-sandbox` and a
  red badge. Keep the sandbox on where possible: this browser opens untrusted sites.

Expected, not tested:

- `npm start` may abort with a "SUID sandbox helper" error on such systems. The sysctl should fix it. The alternative is
  `sudo chown root:root node_modules/electron/dist/chrome-sandbox && sudo chmod 4755 node_modules/electron/dist/chrome-sandbox`,
  repeated after each Electron install.
- `npm run dist` (Windows exe) probably needs Wine, or the `electronuserland/builder:wine` image.
- Copying the old `IsoTabs` data folder to `~/.config/IsoTabs` should keep tab names, seeds, proxies and site storage.
  `SessionCookies` cannot be decrypted on Linux, so expect to log in again. Copy it **before** the first run: on start
  the app deletes partitions that `tabs.json` does not list.

**The move affects fingerprinting.** About 90% of identities claim Windows or macOS, but the real fonts and GPU stack will
now be Linux. JS cannot hide fonts from pages that measure DOM text. On Linux a custom fontconfig for the app's process
could, which Windows had no good answer for, so it is worth doing here.

## Next steps, in order

1. Run `npm test` on Linux, then try the app by hand: window controls, sandbox badge, keyring and session cookies, Wayland
   and X11.
2. Hide the real fonts with fontconfig.
3. Make a tab's time zone and languages match its proxy's country.
4. Ask the owner about a release, GitHub Actions and a license.

## Decisions and traps

- The portable exe is enough; the owner declined an installer.
- Closing a tab deletes all its data, after a confirmation. This is intended.
- Only the seed is saved, so editing the tables in `identity.js` changes every existing tab's fingerprint once.
- TLS/HTTP2 fingerprints are deliberately left as Chromium's own. Never claim a Chrome version newer than the one shipped.
- A tab's page view is painted over the UI, so any UI overlay must hide the active view first (see `promptValue`).
- Move focus before swapping views, or Chromium hands focus to the page (see `activate`).
- Favicons are fetched through the tab's own session so that the UI never links identities.
- Shortcuts use physical keys so they work with a Persian keyboard layout.
