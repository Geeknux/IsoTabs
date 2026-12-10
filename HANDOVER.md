# IsoTabs: handover for Claude

> **راهنمای استفاده:** روی سیستم جدید ریپو را clone کن، Claude Code را داخل همان پوشه باز کن و بنویس:
> «فایل HANDOVER.md را بخوان و ادامه بده».

Written 2026-12-11, when the owner moved from Windows to Linux. It holds what `git clone` does not bring:
project state, decisions, traps and the next steps. **This repo is public: never put IPs, proxies, emails,
tokens or browsing data in this file.**

## Start here

1. The owner speaks Persian. **Reply in Persian**; code, commits and docs in this repo are in English.
2. Read this file, then [README.md](README.md). Read
   [docs/handoff-antifingerprint.md](docs/handoff-antifingerprint.md) for how the spoofing was *designed*, but
   **do not trust its "ALL DONE, tested"**: see the next section. Its "Repo state" section is outdated too.
3. Run `git fetch && git status` first. The state below is from the date above.

## Critical: anti-fingerprinting does not work in 1.1.1

Found 2026-12-11 by running the real app (Windows, Electron 45.0.0) on a throwaway profile. **Not fixed yet.**
Earlier tests missed it because their harnesses stubbed the `spoof-config` IPC handler instead of running the app.

A tab whose identity claimed macOS / Asia/Dubai showed the test page the host's real OS, GPU, time zone, languages,
screen and CPU count. Three separate causes:

| # | What happens | Cause | Suggested fix (not tried) |
|---|---|---|---|
| 1 | No JS spoofing at all: `spoof.js` throws on line 8 in every tab | The `spoof-config` handler in `src/main.js` reads `event.sender.session.partition`. Electron has no `Session.partition`, so it always answers `null` | Find the tab by session object: `tabs.find((t) => t.view?.webContents.session === event.sender.session)`. That should cover popups too |
| 2 | The User-Agent header stays the host's while `sec-ch-ua-platform` is the fake one. The contradiction makes a tab *easier* to flag | `configureSession` calls `ses.setUserAgent` after the `WebContentsView` exists; it does not affect existing WebContents | Configure `session.fromPartition(...)` before creating the view, or also call `wc.setUserAgent` |
| 3 | **WebRTC leaks the real IPs**: LAN addresses and the public IPv6, as plain host candidates | The `force-webrtc-ip-handling-policy` command-line switch has no effect here | `wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` on every tab and popup |

- Number 3 was tested without a proxy. Nothing suggests a proxied tab is safer, so **assume a proxy does not hide the
  real IP** until this is fixed.
- The README's claims about fingerprints and WebRTC are therefore false today.
- 1.1.x was never released, so only people running from source are affected.
- `spoof.js` has never run inside the real app. Expect more bugs to surface once cause 1 is fixed.

**How to verify a fix (run the real app, no stubs):** make a temp folder with a `tabs.json` holding one tab,
`{"activeId":"probe","tabs":[{"id":"probe","name":"probe","color":"#8ab4f8","url":"http://127.0.0.1:<port>/","seed":2,"proxy":""}]}`.
Serve a local page there that POSTs back `navigator.*`, `screen`, the `Intl` time zone, the WebGL renderer and
`RTCPeerConnection` candidates, and log the request headers. Start `electron . --user-data-dir=<temp folder>` and compare
with `identityFromSeed(2)` from `src/identity.js` (seed 2 is a macOS identity). Test popups and a proxied tab as well.

## What the project is

An Electron 45 (Chromium 156) browser. Every tab is an isolated, persistent browser with its own name, color, cookies,
storage, proxy and (intended) fake fingerprint. Plain JS, no bundler, no runtime dependencies.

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
| `src/preload.js` | Bridge for the browser's own UI (`window.browser`), with `contextIsolation: true` |
| `src/renderer/` | UI: tab strip, address bar, blank page, proxy prompt |

Saved data is in `%APPDATA%\IsoTabs` on Windows and `~/.config/IsoTabs` on Linux: `tabs.json` (name, color, URL, seed,
proxy), `Partitions/tab-<id>` and `SessionCookies/` (encrypted by the OS keystore).

## State on 2026-12-11

- `package.json` is at 1.1.1. Everything is committed and pushed.
- The public release is still **v1.0.0**. v1.0.1 is an unpublished draft holding only a checksum file: the owner
  **cancelled that upload** on 2026-11-01. Do not publish a release unless asked.
- Uploading the ~235 MB of builds failed repeatedly on the owner's connection. Building and releasing with GitHub Actions
  was suggested and not answered.
- There is no LICENSE file. This was raised; the owner has not decided.
- There are **no automated tests in the repo**. The old end-to-end test (17 checks) and the spoof probes were throwaway
  scripts and are gone.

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

1. Fix the three causes above and verify in the real app. Bump the version.
2. Keep that check in the repo as a real test, so it cannot regress unnoticed.
3. Test 1.1.x on Linux: window controls, sandbox badge, keyring and session cookies, Wayland and X11.
4. Hide the real fonts with fontconfig.
5. Make a tab's time zone and languages match its proxy's country.
6. Ask the owner about a release, GitHub Actions and a license.

## Decisions and traps

- The portable exe is enough; the owner declined an installer.
- Closing a tab deletes all its data, after a confirmation. This is intended.
- Only the seed is saved, so editing the tables in `identity.js` changes every existing tab's fingerprint once.
- TLS/HTTP2 fingerprints are deliberately left as Chromium's own. Never claim a Chrome version newer than the one shipped.
- A tab's page view is painted over the UI, so any UI overlay must hide the active view first (see `promptValue`).
- Move focus before swapping views, or Chromium hands focus to the page (see `activate`).
- Favicons are fetched through the tab's own session so that the UI never links identities.
- Shortcuts use physical keys so they work with a Persian keyboard layout.
