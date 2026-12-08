# BossMonitor · Smart Video Analytics Dashboard

> **Language / 语言：** [中文](README.md) · English

> **This is the client.** The dashboard, layouts, detection parameters, push configuration, event center, statistics charts, and six-platform build setup all live here. The always-on analysis engine responsible for "24/7 unattended operation" is a separate component — **it is not in this repository, nor in any of its historical commits**.

![BossMonitor open-source client overview (v1.9.18): works out of the box / bring your own / not open-sourced, three-column comparison and where each sits (illustration, not a real screenshot)](docs/images/overview-oss.png)

| | |
|---|---|
| **What works out of the box** | Multi-camera live preview, three layouts, privacy mask, three-channel push (with rate limiting / merging / quiet hours), event center and statistics, login gate, one-source six-platform builds |
| **What you still need to provide** | 7 ONNX models (export them yourself and drop them into `public/ai/models/`) — **without models the UI works fine, it just produces no alert events** |
| **What is not here** | Always-on engine (ffmpeg / server-side inference / SQLite), desktop tray console with seven pages, observer mode, tray-side event governance, self-healing and watchdog, Telegram remote commands, hit corrections and false-positive library, backend mode → **close the page and it stops**. See [Chapter 4](#4-whats-not-open-sourced) for a item-by-item comparison |

---

## Table of Contents

- [1. Quick Start](#1-quick-start)
- [2. What Works Out of the Box](#2-what-works-out-of-the-box)
- [3. What You Need to Provide](#3-what-you-need-to-provide)
- [4. What's Not Open-Sourced](#4-whats-not-open-sourced)
- [5. Architecture](#5-architecture)
- [6. Directory Structure](#6-directory-structure)
- [7. Tech Stack](#7-tech-stack)
- [8. Documentation](#8-documentation)
- [9. Version History](#9-version-history)
- [10. Contributing & License](#10-contributing--license)

---

## 1. Quick Start

```bash
git clone https://github.com/xiaomaoJT/XiaoMaoBossMonitor.git
cd XiaoMaoBossMonitor
npm install
npm run dev            # http://127.0.0.1:5173
```

When you open the browser you land on the login page, with default credentials:

| Username | Password |
|---|---|
| `xiaomao` | `xmjt` |

> ⚠️ **The default password is only for your first look — do not keep using it.** It is four characters and appears in every wordlist, while the frontend stores only the `sha256(username:password)` digest — a digest that can be brute-forced offline. See chapter 7 of [docs/LOGIN_AUTH.md](docs/登录鉴权方案.md) for how to change it (a one-line `node -e` command generates a new digest; replace it in `src/config/auth.js` and rebuild).

![Login gate: the dashboard is not instantiated until login; account redacted, screenshot sanitized](docs/images/ui-login.png)

After logging in: Settings → Monitoring Channels → enter a ws-flv URL (e.g. `wss://host/live/camera1.flv`), save and apply, and the video appears.

To produce a static build to take away:

```bash
npm run build          # outputs dist/
npm run serve          # starts a local static server and opens the browser (incl. DingTalk/WeCom local proxies)
```

`npm run serve` is a **pure static file server** — it only serves `dist/` and reverse-proxies the DingTalk and WeCom endpoints. It hosts no API, so event sync, backend mode, and remote commands are unavailable.

---

## 2. What Works Out of the Box

Everything below runs in the browser and needs no server.

The client UI looks like this (same `dist`; screenshots taken from a full-edition running instance — the UI is identical to this repository, data sanitized):

<table>
  <tr>
    <th width="50%">Event center · type filter and list</th>
    <th width="50%">Statistics panel · KPI / trend / distribution</th>
  </tr>
  <tr>
    <td valign="top"><img src="docs/images/ui-events.png" alt="Client event center: today/history/unread categories and type filters (screenshot sanitized)" width="100%"></td>
    <td valign="top"><img src="docs/images/ui-stats.png" alt="Client statistics panel: KPI, trend, donut, distribution and push success rate (screenshot sanitized)" width="100%"></td>
  </tr>
</table>

More screenshots of the settings page, blind mode, privacy mask and people flow are in chapters 2–3 of [docs/USER_GUIDE.md](docs/使用手册.md).

### Video and Playback

| Feature | Description |
|---|---|
| Multi-camera live preview | Grid (auto column count) / auto-fill / free placement (drag to move and resize) |
| H.265 ws-flv | Jessibuca (WASM software decoding) in-browser, no plugin |
| Main / sub stream switch | Grid view auto-pulls sub streams to cut load; open a single camera to switch to main stream |
| Decode budget | `maxDecode` caps concurrent decoders; excess requests queue automatically |
| Zoom / hide a camera | Hidden channels can be restored anytime; one-click "Restore All" in the top bar |
| Privacy mask | One click covers the whole screen; configurable auto-mask duration and unlock password (video keeps playing while masked); the unlock password is **stored only as a digest and never echoed back** (see 5.15) |
| Blind mode (per camera) | Hides one camera's picture while **decoding and detection keep running**; toggle via the eye icon at the bottom-left of the control bar; the panel answers in real time "is detection still on" and "which channels does this camera push to" (see 5.16) |
| Keep screen awake | Unified toggle across Web / Electron / iOS |

### In-Browser Detection

> These depend on models in `public/ai/models/`, see [Chapter 3](#3-what-you-need-to-provide). Missing models do not raise an error — detection just stays "not ready".

| Feature | Implementation | Models required |
|---|---|---|
| Motion | Frame differencing, downscaled to ~256px grayscale, per-pixel diff | None (zero model) |
| Person detection | YOLO on COCO `person` | `yolo11n` / `yolo11s` |
| Face matching | SCRFD detection + MobileFaceNet 512-d embedding + cosine similarity | `scrfd-500m` + `mobilefacenet` |
| Appearance attributes | Gender / age band / mask / glasses (sunglasses take priority) | `genderage` + `face_attrib_net` |
| Zone rules | Enter / exit / loiter (pure geometry, cross-frame track continuity) | None |
| People flow | Same person leaves zone A then enters zone B within a time window, chainable A→B→C; zero extra inference, reuses already-computed identity | None |
| Pose | 17 keypoints → fall / raised hand / crouch | `yolov8n-pose` |
| People counting | Reports current / cumulative count at a configured interval | Reuses tracker |
| Unknown-face collection | Unrecognized faces go to a "pending enrollment" queue, one-click into the face library | — |

> The four extended capabilities (face / pose / zone / count) have two switches: a **global master gate** (`options.face.enabled`, etc.) and **per-channel routing** (`cam.aiExt`). With the master gate off, a per-channel `true` does nothing — this decision is centralized in `src/config/features.js`, a pure function with zero dependencies. The same file provides `activeDetects()` (the full set of "which detections are on for this channel"), which the top-bar chips and the blind-mode panel both read, so the two can never disagree.

### Push and Notifications

- **Three channels**: DingTalk (signed + text/markdown), WeCom (markdown + base64 images), Telegram Bot (direct screenshot upload).
- **Per-channel rate limiting**: `globalMinIntervalSec` (global minimum interval), `rateLimitPerMin` (per-minute cap), over-limit merge policy (`merge` / `drop`).
- **Event filtering**: choose which event types to push per channel, filter by minimum area ratio.
- **Quiet hours (silent mode)**: multiple windows (e.g. `20:00-08:00` + `12:00-13:30`), scope of "every day / weekdays only / holidays only", with work calendar and public holidays; notifications on start and end, events during the window are **held and pushed as a summary at the end**. You can also silence only selected channels (see 5.6).
- **Channel-level quiet hours**: silence one specific channel toward specific channels in a specific window; unions with global quiet hours (see 5.6.2).
- **Message templates**: customize layouts for all three endpoints with live preview.
- **Follow-up images**: after an alert, capture a full person / face close-up and push a second message.
- **System notifications**: Web Notification / Electron native notification / iOS local notification.

> DingTalk and WeCom open APIs do not send CORS headers, so the browser cannot call them directly. Both `npm run dev` and `npm run serve` include `/dingtalk-robot` and `/wecom-bot` local proxies, and Electron has the same, so push works in all three run modes. Telegram's Bot API allows cross-origin requests, so it connects directly.

### Other

| Feature | Description |
|---|---|
| Event center | IndexedDB storage (`useEventStore`), filter / details / export, optional original images |
| Statistics panel | KPI / trend / donut / distribution / heatmap / push success rate, **all charts hand-drawn as SVG, zero dependencies** (see 5.21) |
| Face library | IndexedDB 512-d vectors + thumbnails, same-name merging and similarity dedup |
| Config import/export | Export the whole `.json` with all channels, credentials and placement coordinates; import only fills gaps, never overwrites non-empty values |
| Login gate | Digest verification, persistent sessions, failure throttling; password never stored in plaintext or transmitted |
| One-source six-platform builds | One build produces the same `dist` for Web / macOS / Windows / iOS / Apple Watch / Mini Program |

---

## 3. What You Need to Provide

| Item | Why you need it | How to get it |
|---|---|---|
| **7 ONNX models** | In-browser inference runs on them. **No models → UI works, but zero alert events** | See [public/ai/models/README.md](public/ai/models/README.md): purpose, input size, license and export commands are all there |
| **Camera ws-flv URLs** | Input for both preview and front-end detection | Provided by your camera / NVR / streaming server |
| **RTSP transcoding** | Browsers cannot connect to RTSP directly | Use ffmpeg, ZLMediaKit, SRS, etc. to transcode to ws-flv |
| **A strong password** | The default `xmjt` digest can be brute-forced offline | Generate a new digest and replace `passwordHash` in `src/config/auth.js` |
| Mini Program / iOS signing and domains | Building is not the same as publishing | Mini Program needs business domain and socket domain allowlists; iOS needs a developer certificate |

> Why the models are not in the repo: `yolo11n` / `yolo11s` / `yolov8n-pose` come from Ultralytics, whose official statement says "model weights resulting from training are likewise **AGPL-3.0**". Distributing those weights would trigger AGPL obligations incompatible with this repo's Apache-2.0 license, so the models are not in the repo or its history. When you obtain and use them, follow their original license.

---

## 4. What's Not Open-Sourced

The following capabilities belong to separate components (the always-on analysis engine + the desktop tray shell). **They are not in this repository and not in its commit history.** They are listed to make the boundary clear, not as advertising — cloning this repo will not make them appear.

### 4.1 Feature comparison: is what you want actually here?

> Version basis: full edition **v2.8.22** / this repository **v1.9.22** (this repo's revision number increments per sync affecting this repo; see the `1.9.22` section in [CHANGELOG](CHANGELOG.md)). The ❌ entries below exist in the full edition — this repo simply **does not include them**, they are not hidden or left undocumented.

| What you want to do | This repo | Notes / alternative |
|---|---|---|
| Multi-camera view, three layouts, privacy mask, blind mode | ✅ Works out of the box | Just fill in a ws-flv URL |
| Three-channel push, rate limiting / merging / quiet hours, message templates | ✅ Works out of the box | DingTalk / WeCom via built-in local proxies |
| Event center, statistics charts, config import/export, login gate | ✅ Works out of the box | IndexedDB + hand-drawn SVG, zero dependencies |
| One-source six-platform builds (Web / macOS / Windows / iOS / Watch / Mini Program) | ✅ Works out of the box | The same `dist` |
| In-browser detection producing alerts (person / face / pose / zone / flow) | ⚠️ Bring your own | Export 7 ONNX models into `public/ai/models/`; without models the UI works but produces no events |
| **Keep watching with the page closed (24/7 unattended)** | ❌ Not open-sourced | Needs the separate always-on engine; all inference here runs in the page and stops when it closes |
| **Desktop tray shell / start on boot / system notifications / password gate** | ❌ Not open-sourced | macOS dmg / Windows trio belong to the full edition |
| **Observe another host (LAN read-only access)** | ❌ Not open-sourced | Observer mode, observer visibility and observer history live in the tray console |
| **Event retention limit / 7-day history / type filter / count badges** | ❌ Not open-sourced | These belong to the tray console's "Logs → Events"; this repo stores events in IndexedDB with no server-side retention policy |
| **Self-healing restart / status watchdog / scheduled patrol / system-level hard reboot** | ❌ Not open-sourced | No alert on disconnect, no automatic restart after a crash |
| **Remote control from your phone (Telegram Bot)** | ❌ Not open-sourced | `/silent` `/until` `/hits` `/flow` `/reboot` etc. are implemented by a separate component |
| **Hit corrections and false-positive library** | ❌ Not open-sourced | A misidentification can only be fixed by re-enrolling a sample; you cannot mark a face as "not that person" |
| **Backend mode: two-way config sync / incremental event pull / database export** | ❌ Not open-sourced | This repo keeps the client-side code (`useBackendSync.js` / `useBackendEvents.js`), but there is no engine to connect to |
| **Host the dashboard for others on one machine** | ❌ Not open-sourced | `npm run serve` is a pure static server and hosts no API |
| **Separate bot for critical events / settlement summary routing** | ❌ Not open-sourced | Only a single bot; critical and routine events are mixed in the same group |

**What this layer looks like (boundary illustration only)**: below are two real screenshots of the full-edition tray console (sanitized).
**This repository has no such window and no code to generate it** — the images are here so you can recognize at a glance which layer "not open-sourced" refers to.

<table>
  <tr>
    <th width="50%">Full edition · Overview</th>
    <th width="50%">Full edition · Logs → Events</th>
  </tr>
  <tr>
    <td valign="top"><img src="docs/images/tray-overview.png" alt="Full-edition tray console overview (screenshot sanitized)" width="100%"></td>
    <td valign="top"><img src="docs/images/tray-log-events.png" alt="Full-edition tray console Logs-Events: type filter and capture details (screenshot sanitized)" width="100%"></td>
  </tr>
</table>

13 screenshots covering lock screen, channels / live preview, three log tiers, statistics, observer, settings, and about / tray appearance are in
[docs/USER_GUIDE.md · Desktop tray console](docs/使用手册.md#tray-console-gallery).

### 4.2 The three biggest gaps

| What's missing | Practical impact |
|---|---|
| **24/7 always-on engine** | Close the browser tab and detection and push stop immediately |
| **Backend mode** | Each device keeps its own config with no sharing; events live only in each browser's IndexedDB |
| **Remote control and self-healing** | No remote control from your phone; no alert on disconnect, no automatic restart after a crash |

### 4.3 Three ways to experience the missing features

1. **Bring your own 7 ONNX models** → drop them into `public/ai/models/` and in-browser detection produces alerts (still stops when the page closes). Purpose, input size, license and export commands: [public/ai/models/README.md](public/ai/models/README.md).
2. **Implement the always-on engine yourself** → integrate against the `/api/config` and `/api/events` contracts; `src/composables/useBackendSync.js` and `useBackendEvents.js` are ready-made client-side reference implementations.
3. **Tray shell / observer mode / self-healing / Telegram remote control** → these belong to the full edition and will not be provided here; cloning any number of times will not make them appear.

If someday you do obtain that engine, enter its address in Settings → Detection → Backend Detection Service; config and events then sync automatically and the otherwise dormant buttons in the UI actually connect.

---

## 5. Architecture

Solid lines are what runs standalone in this repository; dashed lines are separate components you must install separately. The diagram also draws the "not open-sourced" list from Chapter 4 into the dashed box for easy comparison.

![BossMonitor architecture and repository boundary diagram (not a real screenshot; solid = open-sourced, dashed = not open-sourced)](docs/images/architecture.svg)

```
┌──────────────────────────────────────────────────────────────────────────┐
│                              Presentation clients x 6 (one dist)         │
│                                                                          │
│ Browser / macOS(Electron) / Windows / iOS(Capacitor) / MiniApp(web-view) │
│   |- Dashboard    CameraTile x N -- Jessibuca(WASM) -- camera ws-flv     │
│   |- Event list   EventPanel  <- IndexedDB(useEventStore)                │
│   |- Settings     SettingsDrawer (19 tabs)                               │
│   `- In-page AI   aiWorker(ONNX Runtime Web) + push(useAlertPush)        │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │ Optional: HTTP two-way sync (needs engine, not open-sourced)
                                ▼
┌                                                                          ┐
   Headless analysis engine   headless-monitor   (separate component, not in this repo)
│                                                                          │
  Camera stream --ffmpeg--> JPEG frames --onnxruntime-node--> person / face / pose
│  Events --> push dispatcher --> SQLite + snapshot files                  │
  Bypass: watchdog / self-heal restart / Telegram remote / silent duty check
└                                                                          ┘
```

**One design principle: the same logic should not drift into two copies.** Capability switches, flow matching, quiet-hour decisions and push scheduling are all pure functions or composables called directly by the frontend; the engine side reuses the same source files through a compatibility layer (supplying `window` / `document` / `localStorage`). That is why DingTalk signing, WeCom rate limiting, message templates and quiet-hour policy behave identically on both sides.

---

## 6. Directory Structure

```
XiaoMaoBossMonitor/
├─ index.html                   Entry HTML (defer-loads Jessibuca to avoid a blank screen)
├─ vite.config.js              Vite config (build timestamp injection + DingTalk/WeCom local proxies)
├─ package.json                All scripts for frontend and six-platform builds
├─ capacitor.config.json       iOS shell config
├─ electron-builder.yml        macOS / Windows desktop packaging config
├─ LICENSE / NOTICE            Apache-2.0 text and third-party notices
├─ CLA.md / CONTRIBUTING.md    Contributor license agreement and contribution process
│
├─ src/                        ★ Frontend source
│  ├─ main.js                  Vue mount (mounts LoginGate, not App)
│  ├─ LoginGate.vue            Login gate: renders App only when the session is valid
│  ├─ App.vue                  Dashboard container (layout / zoom / event stream / schedulers)
│  ├─ components/
│  │  ├─ TopBar.vue            Top bar (layout switch / online count / today's alerts / entry buttons)
│  │  ├─ CameraTile.vue        Single camera (player / detection loop / zone drawing / chips)
│  │  ├─ EventPanel.vue        Event list (filter / detail dialog / export)
│  │  ├─ SettingsDrawer.vue    Settings drawer (19 tabs, shells split by page under settings/)
│  │  ├─ StatsPanel.vue        Statistics panel (KPI / trend / donut / distribution / heatmap)
│  │  ├─ charts/               Chart components — all hand-drawn SVG, zero dependencies (see 5.21)
│  │  ├─ LoginView.vue         Login page (glass style / prefilled username / stay logged in / failure lock)
│  │  ├─ AboutSystem.vue       About (uptime / push stats / login sessions / device info)
│  │  └─ …                     Template editor / privacy mask / notification stack / custom dropdown / tips
│  ├─ composables/             39 reusable logic units, see table below
│  ├─ config/
│  │  ├─ defaults.js           Two config layers: initial config + defaults (all blank)
│  │  ├─ auth.js               Digest authority for locally validated passwords (login / mask) + session key / lifetime / lock threshold
│  │  └─ features.js           Single authority for the four extended capabilities (zero dependencies)
│  ├─ shared/                  Pure functions shared by frontend and backend (frontend-only in this repo)
│  └─ workers/aiWorker.js      ONNX inference worker
│
├─ public/                     Build-time static assets
│  ├─ js/jessibuca.js          Jessibuca player (MIT)
│  ├─ js/decoder.wasm          Software decoder wasm
│  └─ ai/
│     ├─ ort/                  onnxruntime-web wasm runtime (MIT, must be preserved)
│     └─ models/               ★ Empty, README only: models must be provided by you
│
├─ electron/                   Electron main process
│  ├─ main.cjs                 Custom protocol app://local + static server + reverse proxy + IPC
│  └─ preload.cjs              Controlled bridge (keep awake / notifications / exit / restart)
│
├─ ios/                        Capacitor iOS project
│  └─ App/
│     ├─ App/                  Native plugins incl. WatchConnectivity
│     └─ MonitorWatch/         Native SwiftUI watch app (view events + mark read)
│
├─ miniprogram/                WeChat Mini Program shell (web-view points to H5)
│  ├─ pages/index              web-view container
│  └─ utils/config.js          ★ The H5_URL you need to change is here
│
├─ scripts/                    Zero-dependency build scripts (Node builtins only)
│  ├─ build-all.mjs            One command for all platforms (build once, same-source artifacts)
│  ├─ make-portable.mjs        Portable directory (copy and double-click to run)
│  ├─ serve-static.mjs         Local static server for the portable build (incl. two push proxies)
│  ├─ build-mp.mjs             Mini Program checks (main package ≤2MB / total ≤20MB)
│  ├─ build-watch.mjs          watchOS build and watch registration
│  └─ electron-dev.mjs         Electron hot-reload development (auto-starts vite)
│
├─ config/
│  ├─ config.example.json      Config format example (all placeholders)
│  └─ README.md                Conventions for the local config directory
│
├─ docs/                       User guide / remote control design / login auth design / diagrams
└─ build/                      Icons and other packaging assets
```

### `src/composables/` quick reference

| File | Responsibility |
|---|---|
| `useJessibuca.js` | Wait for player readiness on demand (no longer blocks App mount) |
| `useMotion.js` | Frame-difference motion detection (zero model) |
| `useAiDetector.js` | Front-end ONNX inference entry point (models / face alignment / cropping) |
| `useAiExtras.js` | Orchestration of zone / loiter / pose / count |
| `useTracker.js` | Lightweight multi-object tracker (pure geometry, zero model) |
| `useFaceLib.js` | Face library (IndexedDB, 512-d vectors + thumbnails) |
| `useFlowMatch.js` | Cross-camera people-flow pairing (leave A → enter B, multi-hop) |
| `useEventStore.js` | Event storage (IndexedDB, optional original images) |
| `useDailyStats.js` | Daily statistics (unaffected by event pruning) |
| `useAlertPush.js` | **Push scheduling core**: three-channel routing + per-channel limiting + over-limit merging + quiet hours |
| `useDingTalk.js` / `useWeCom.js` / `useTelegram.js` | Protocol implementations for the three channels (signing / images / template body) |
| `useMessageTemplate.js` | Push template engine (unified layout across three endpoints) |
| `useAlarmText.js` | Unified alert wording (titles for 8 event types) |
| `useImageHost.js` | Zero-config image host (turn screenshots into public URLs, required by DingTalk markdown) |
| `usePushStats.js` | Push statistics (per-endpoint + cumulative) |
| `useSystemNotify.js` | System notifications (unified across Web / Electron / iOS) |
| `useDeviceInfo.js` | Runtime device info (states "which link sent this" in pushes) |
| `useWatchBridge.js` | Apple Watch bridge (throttled event pushes + incoming reply commands) |
| `useAuth.js` | **Login gate**: local digest verification, persistent sessions, failure throttling |
| `sha256.js` | Pure-JS SHA-256 (no `crypto.subtle` over LAN http, so it must be bundled) |
| `useSystemUptime.js` | System uptime (incl. interruption stats and persistence) |
| `useWakeLock.js` / `useAppExit.js` / `useFileIO.js` / `useNet.js` / `useErrorLog.js` | Keep awake / exit / import-export / timeout fetch / error log |
| `useBackendSync.js` / `useBackendEvents.js` | Backend-mode client (off by default; needs the separate engine to work) |

---

## 7. Tech Stack

| Layer | Choice |
|---|---|
| Frontend framework | Vue 3 (Composition API) + Vite 6, **no router, no state library**, all logic in composables |
| Live playback | Jessibuca (WASM software decoding, H.264 / H.265, ws-flv) |
| AI inference | ONNX Runtime Web (wasm / WebGPU), running in a Web Worker |
| Storage | IndexedDB (events + face library + daily statistics) |
| Desktop | Electron + electron-builder |
| Mobile | Capacitor (iOS) + native SwiftUI (watchOS) |
| Mini Program | WeChat Mini Program web-view shell |
| Build scripts | Pure Node builtins, zero dependencies |

The only runtime dependencies are `vue` and the four `@capacitor/*` packages; charts, SHA-256, the tracker and the template engine are all written in-house, with no third-party runtime dependency.

---

## 8. Documentation

| Document | Contents |
|---|---|
| [docs/USER_GUIDE.md](docs/使用手册.md) | How to run on each platform, config reference, tutorials, FAQ, plus a design appendix on runtime logic (5.1–5.80) |
| [docs/LOGIN_AUTH.md](docs/登录鉴权方案.md) | Threat model, three-layer store/transmit/compare design, sessions and failure throttling, how to change the password, and **which threats are actually not blocked** |
| [docs/REMOTE_CONTROL.md](docs/远程控制方案.md) | Design and pitfalls of remote control over push channels (depends on the always-on engine, unusable in this repo) |
| [public/ai/models/README.md](public/ai/models/README.md) | Purpose, input size, license and how to obtain the 7 models |

> Much of the guide discusses engine-side implementation (HTTP API, environment variables, remote commands, self-healing restart). These are **design notes** — reading them explains how the whole system cooperates, but the corresponding features are not in this repo. Every engine-related section is marked "engine side".

`server/xxx.mjs` references in source comments point to engine internals for design explanation only; no such files exist in this repository.

---

## 9. Version History

Release-by-release change log (added / improved / fixed, organized by Semantic Version; the authoritative version is `BRAND.version` in `src/config/defaults.js`).

→ **[CHANGELOG.md](CHANGELOG.md)**

## 10. Contributing & License

**Contributing**: you must sign the Contributor License Agreement (CLA) before submitting a PR; one signature covers all future contributions. For the dev environment, the three iron rules (never commit credentials, never swap models on your own, sync both sides when changing decision logic) and commit conventions, see:

→ **[CONTRIBUTING.md](CONTRIBUTING.md)** · **[CLA.md](CLA.md)** · **[CLA Signatures](CLA-SIGNATURES.md)**

**License**: this repository is released under **Apache-2.0** — commercial use and closed-source integration are allowed, with patent grant and trademark terms. Third-party components are listed in [NOTICE](NOTICE).

One boundary worth stating clearly: Apache-2.0 covers only **the code in this repository**. Ultralytics weights such as `yolo11n` / `yolo11s` / `yolov8n-pose` are **AGPL-3.0** and are not included here; obtaining and using them yourself means complying with Ultralytics' license (commercial use usually requires their Enterprise License). This is a separate matter from "whether this project is open source".

---

*BossMonitor · Open-source client. Deploy it on its own to view video, change settings and send pushes; for 24/7 monitoring and remote control, deploy the analysis engine separately.*
