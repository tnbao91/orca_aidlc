# Playable Ads Standard

- **Version:** `v0.1` (draft for review)
- **Scope:** HTML5 playable ads, including interactive end cards, for AppLovin, Unity Ads, Meta, Mintegral, Google Ads, TikTok, Liftoff and Moloco.
- **Status:** Rules and checks are agreed here first. The gate code that enforces them comes in a later ticket.

Network requirements were checked on 2026-12-22. Where a requirement comes only from a third-party page, the table in [Per-network requirements](#per-network-requirements) says so.

## 1. Build model

One **core build** is produced per playable, then wrapped by a **network adapter** for each network:

```
src/  ->  core: index.html (single file, everything inlined, no network)
          ├─ applovin/index.html     (MRAID 2.0 adapter)
          ├─ unity/index.html        (MRAID 3.0 adapter)
          ├─ liftoff/index.html      (MRAID adapter)
          ├─ meta/index.html         (FbPlayableAd adapter)
          ├─ moloco/index.html       (FbPlayableAd adapter, no mraid.js)
          ├─ mintegral/<name>.zip    (window.install / gameReady / gameEnd adapter)
          ├─ google/<name>.zip       (ExitApi adapter + orientation meta)
          └─ tiktok/<name>.zip       (playable SDK adapter + config.json)
```

The game code never calls a network API directly. It calls a small bridge, and each adapter implements the bridge for its network:

| Bridge call | Meaning |
| --- | --- |
| `bridge.onStart(fn)` | Run `fn` when the ad may start: after the network's ready signal and when the ad is viewable |
| `bridge.onPause(fn)` / `bridge.onResume(fn)` | Hidden / visible again (viewability, page visibility, network close) |
| `bridge.cta()` | Open the store. The only way to leave the ad |
| `bridge.gameEnd()` | The player reached a win or lose screen (needed by Mintegral; no-op elsewhere) |

## 2. Rules

Each rule has an ID, the requirement, and the automated check that will enforce it. **Fail** stops the build. **Warn** is reported but does not stop it.

### R1. Single file, nothing external

The core build is one `index.html`. Every image, audio, font and script is inlined (data URIs or inline `<script>`/`<style>`). At runtime the ad makes no network request of any kind.

- **Check (static):** In the HTML, every `src`, `href`, `srcset`, CSS `url()` and `@import` is a `data:` URI. In the JS, `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`, dynamic `import()`, `importScripts`, `new Worker(<url>)` and `<iframe>` must not appear. Any hit fails.
- **Check (runtime):** Headless Chrome intercepts every request after the HTML document. The count must be 0. The only exceptions are each adapter's allowlisted SDK URL (R1a). Anything else fails.
- **R1a. Allowlisted SDK scripts:** These are the only external URLs allowed, and only in that network's package:
  - TikTok: its playable SDK script.
  - Google: its `exitapi.js` script.

  Unity, AppLovin and Liftoff inject MRAID themselves, so no `mraid.js` tag is added. Moloco forbids `mraid.js`.

### R2. Size budget

- **Core `index.html`:** at most **2 MB** (fail), with a warning at **1.5 MB**. 2 MB is Meta's limit for a single HTML file, the strictest of the eight networks.
- **Each network package:** at most **5 MB** (fail). For ZIP packages this is the compressed ZIP size (Google, TikTok, Mintegral). Meta's ZIP may hold at most 100 files and Google's at most 512.
- **Base64:** inlined assets grow about 33%, so budget source assets at roughly 1.1 MB in total.
- **Check:** byte size of each artifact after build. Report the five largest inlined assets.

### R3. Engine allowlist and rendering mode

Use plain HTML/JS (Canvas 2D, DOM, CSS) by default. A library is allowed only when the ticket needs it, and only one of:

| Engine | Use for |
| --- | --- |
| None (vanilla Canvas 2D / DOM) | Default for every 2D playable |
| LittleJS | 2D games that need sprites, physics or tile maps |
| PixiJS | 2D with many sprites or effects |
| three.js | 3D only |

Each ticket declares `RENDER: CANVAS2D` (default), `RENDER: WEBGL2D` (PixiJS or LittleJS WebGL path) or `RENDER: 3D` (three.js).

- **Check (static):** The bundle is fingerprinted for known engines. Any engine outside the table fails. three.js fails unless `RENDER: 3D`.
- **Check (runtime):** `HTMLCanvasElement.prototype.getContext` is instrumented. With `CANVAS2D`, any `webgl`/`webgl2` context fails. With `WEBGL2D`, a three.js renderer fails.

### R4. Strip what is not used

The bundle is built with tree-shaking and minification (esbuild or equivalent), targeting the oldest supported browsers (R13). Only the engine modules the game imports may ship: no full builds, loaders, physics or post-processing unless the code uses them.

- **Check:** The build runs in minify + tree-shake mode, and the bundler's metafile is kept. The gate fails if any input module is on the ticket's banned list. The default list for `CANVAS2D` and `WEBGL2D` is three.js and any `*Loader` module. It warns when one module is over 25% of the JS size.
- **Check:** whitespace ratio of the inline JS (Unity requires minified code). Fail if not minified.

### R5. Load time and frame rate

- **Load:** first rendered frame in under **2 s** (warn from 2 s, fail over 3 s).
- **Frame rate:** average **30 FPS or more** during a scripted 10 s interaction.
- **Check:** Headless Chrome with 4x CPU throttling and Fast 4G emulation (network is irrelevant because nothing is fetched). Load time is measured from navigation start to the first `requestAnimationFrame` that draws. Frame rate is sampled from `requestAnimationFrame` timestamps. Runs at 390x844 (portrait) and 844x390 (landscape).

### R6. Lifecycle: start only when ready and viewable

- **MRAID networks** (AppLovin, Unity Ads, Liftoff):
  - If `mraid.getState() === "loading"`, wait for `ready`.
  - Then start only if `mraid.isViewable()` (or `mraid.viewable`) is true, because some exchanges never fire `viewableChange` for an ad that is already visible.
  - Listen to `viewableChange` once: pause and mute when it is false, resume when it is true.
- **Mintegral:**
  - Call `window.gameReady()` when loading is done.
  - Start when Mintegral calls `gameStart()`.
  - Stop everything when it calls `gameClose()`.
  - Call `window.gameEnd()` on the win or lose screen.
- **Meta, Moloco, Google, TikTok:** start after the document has loaded.
- **All networks:** pause and mute on `document.visibilitychange` to hidden.
- **Check (runtime):** A mock MRAID starts in `loading`, fires `ready` with `isViewable() === false`, and later flips to viewable. The check fails if any game frame is drawn, or audio plays, before viewable. It then sets the ad non-viewable and fails unless the game loop stops and audio is suspended within 200 ms. A mock Mintegral host checks `gameReady`, `gameStart`, `gameClose` and `gameEnd` the same way.

### R7. One CTA, the right call per network

`bridge.cta()` is the only exit. Each adapter maps it to the network's call:

| Network | `bridge.cta()` calls |
| --- | --- |
| AppLovin, Unity Ads, Liftoff | `mraid.open(storeUrl)`, with `storeUrl` chosen from the user agent (Android: Google Play; anything else: App Store) |
| Meta, Moloco | `FbPlayableAd.onCTAClick()` with no arguments |
| Mintegral | `window.install()` |
| Google | `ExitApi.exit()` |
| TikTok | `window.openAppStore()` |

- **Check (static):** The game code must not contain `window.open`, `location.href`, `location.assign`, `location.replace`, `top.location`, a navigating `<a href>`, or `<form action>`. Store URLs may appear only in the MRAID adapters. Any hit fails.
- **Check (runtime):** Each adapter's mock records CTA calls. Exactly the mapped call is made when the CTA is tapped.

### R8. No auto-redirect, no first-tap redirect

The store opens only from a player tap on the CTA, and only after the player has interacted with the gameplay. The first tap never opens the store. Nothing opens the store without a tap, and no gameplay element secretly acts as a CTA.

- **Check (runtime):**
  - With no input for 30 s, there must be 0 CTA calls.
  - Tapping the CTA's area as the very first input must make 0 CTA calls.
  - Taps spread over the gameplay area before the CTA shows must make 0 CTA calls.
  - After one gameplay interaction, a tap on the CTA must make exactly 1 call.

### R9. Responsive, safe-area layout

- **Orientation:** one build that works in portrait and landscape and re-lays out on `resize` and orientation change. There is no single-orientation build. Unity is deprecating them, and Liftoff, Mintegral and Moloco expect both.
- **Reserved areas:** networks draw their own controls, such as close, countdown and privacy, in the top and bottom bands (Unity) and the top corners (Liftoff: 50x50 px each). Text, buttons and the CTA must stay inside a **safe zone**, set out below as a working proposal.
- **Safe zone:**
  - Inside `env(safe-area-inset-*)`.
  - Below the top 15% of the viewport.
  - Above the bottom 10%.
  - Outside a 60x60 px square in each top corner.
- **Check (runtime):** The game reports its interactive rects through `window.__playable.uiRects()`, in CSS pixels, for both canvas-drawn and DOM UI. At 390x844, 844x390, 768x1024 and 1024x768, every rect must sit inside the safe zone. Screenshots of each viewport are saved for review.

### R10. No fake or custom close UI

No custom or fake close button, fake system dialog, fake notification, false progress bar or misleading countdown. Networks supply close, skip and loading UI.

- **Check:** a review item for the auditor, using the screenshots from R9. The static check warns on a visible element or drawn label whose text is `×`, `X`, `Close` or `Skip`.

### R11. Audio

- **Muted by default:** no sound until the player's first touch.
- **Audio path:** Web Audio API, so the iOS mute switch is respected. `HTMLAudioElement` is used only as a fallback.
- **When hidden:** sound stops at once when the ad is hidden, non-viewable or closed (R6).
- **Encoding:** audio is encoded mono, 32–64 kbps.
- **Check (runtime):**
  - No `AudioContext` is created, or it stays `suspended`, until the first input event.
  - No media element plays before then.
  - Sound is suspended within 200 ms of a hide or non-viewable event.

### R12. Assets

- **Images:** WebP, falling back to PNG only where WebP is not decoded. Sized to their largest display size at 2x, and packed into atlases where there are many.
- **Video:** avoid it. If used, hide native controls (`video::-webkit-media-controls { display: none !important; }`).
- **Fonts:** system fonts by default. An embedded font is subset to the glyphs used.
- **Check:** an inventory of every inlined asset with its type and size. Fail on an image wider than 2048 px, uncompressed WAV audio or an unsubset font over 50 KB. Warn on PNG or JPEG images over 100 KB.

### R13. Compatibility

The ad runs on Android 5+ WebView and iOS 13+ Safari WebView, which is Unity's stated minimum and covers the others.

- **Check:** JS is transpiled to ES2018, verified with a syntax check (for example `es-check es2018`). The runtime checks in R5 to R11 run in Chromium plus WebKit (Playwright), portrait and landscape.

### R14. Robustness

- If WebGL is used, handle a failed context and `webglcontextlost` by showing a static fallback with the CTA. AppLovin requires a fallback.
- Do not override `console` methods (Mintegral).
- Do not fire attribution or tracking events. The networks attribute clicks server-side (Unity).
- Do not use `localStorage`/`sessionStorage` for anything the ad needs to work.
- **Check:** In the runtime check, forcing `getContext("webgl")` to return `null` must still show a CTA. A static scan for `console.<method> =`, `localStorage` and `sessionStorage` fails on any hit.

### R15. Optional content (per ticket)

An end card, a tutorial hand, a fail/retry loop and a timer are added only when the ticket asks for them. When present:

- the end card shows the CTA;
- Mintegral's `gameEnd()` is called when it appears;
- a timer starts only after the first interaction (AppLovin).

## 3. Per-network requirements

Source key: **O** = official network documentation; **T** = third-party documentation only (Admiral Media, Luna, Segwise). Confirm T items with the network's test tool before relying on them.

| Network | Package | Max size | Lifecycle | CTA | Extra requirements | Source |
| --- | --- | --- | --- | --- | --- | --- |
| AppLovin | Single HTML, assets base64 or base122 | 5 MB | MRAID 2.0; wait for `ready` or state not `loading` | `mraid.open()` | No external resources; no store redirect on first tap; no auto-redirect; audio muted until first interaction and stopped when hidden; timer starts after first interaction; WebGL fallback | O |
| Unity Ads | Single minified `index.html`, all assets base64 | < 5 MB | MRAID 3.0, injected (no script tag); start after `ready` and only when viewable; pause on `viewableChange` false | `mraid.open()` after gameplay and a CTA tap | Full-screen only (no `expand`, `resize`, custom close, `sms`, `tel`, `calendar`, `storePicture`); one responsive build; keep UI out of top/bottom control bands; Web Audio for iOS mute switch; hide video controls; no network requests; no own attribution; Android 5+, iOS 13+ | O |
| Liftoff | Single HTML (a ZIP with one folder is also accepted) | HTML 5 MB | MRAID: check `getState()`, wait for `ready`, then check `mraid.viewable` at once; `viewableChange` registered once | `mraid.open()` (or `window.Liftoff.open()` inside `Liftoff.ready`) | No `window.location`; no `<iframe>`; no close button; top 50x50 px corners may be covered; audio only after interaction; no external destination without a deliberate tap; responsive. Playables need account-manager approval on Liftoff Direct | O |
| Meta | Single HTML, or ZIP (≤ 100 files, `index.html` ≤ 2 MB) | HTML 2 MB; ZIP 5 MB | Not documented; start on load | `FbPlayableAd.onCTAClick()` (required, upload fails without it) | No JS redirects; App Installs objective only; lead-in video uploaded separately; passes Meta's virus scan | O (sizes, CTA, redirects); T (lead-in, placements) |
| Moloco | Single `.html`/`.htm`, all assets as data URIs; ZIP rejected | < 5 MB | No MRAID (`mraid.js` banned); start on load | `FbPlayableAd.onCTAClick()` with no parameters | No `XMLHttpRequest`; no external references or dynamic loading; no JS redirects; portrait and landscape; works on phones, tablets, desktop | O |
| Mintegral | ZIP; ZIP, assets folder and HTML share one name (letters, digits, underscores); non-JS/HTML assets base64 | 5 MB | Own API, no MRAID: call `window.gameReady()` when loaded; implement `gameStart()` and `gameClose()`; call `window.gameEnd()` at the end; `window.gameRetry()` if replay exists | `window.install()` | No own close button or loader; no redirect without user action; no `console` overrides; any-time rotation. Official helpcenter only links to a guide | T |
| Google Ads | ZIP, ≤ 512 files, `index.html` with `<!DOCTYPE html>`, `<html>`, `<body>`, explicit end tags | 5 MB | Start on load | `ExitApi.exit()` with `exitapi.js` in `<head>` (otherwise Google adds its own Install button) | `<meta name="ad.orientation" content="portrait,landscape">`; external references blocked except Google-hosted fonts/libraries; no sound before interaction; UTF-8 | O |
| TikTok | ZIP with top-level `index.html` and `config.json` | 5 MB (compressed) | Start on load | `window.openAppStore()` | TikTok playable SDK `<script>` at the bottom of `<body>` before game JS; `config.json` with `"Playable_orientation"` (0 both, 1 portrait, 2 landscape; TikTok's own example has a trailing comma, so emit strict JSON); no MRAID; no dynamic external loading, JS redirects or HTTP requests other than the SDK | O |

Not supported: **ironSource** as an advertiser channel. Unity stopped new ironSource Ads campaigns and creatives on 15 April 2026 and direct demand on 30 April 2026. For Unity inventory, use the Unity Ads package. (T)

## 4. Ticket fields for a playable

A playable ticket's handoff adds:

```
PRESET: playable
RENDER: CANVAS2D | WEBGL2D | 3D
NETWORKS: applovin,unity,liftoff,meta,moloco,mintegral,google,tiktok
OPTIONAL: endcard,tutorial,retry,timer
```

## 5. Sources

- AppLovin: [Best practices & guidelines](https://support.applovin.com/en/growth/promoting-your-apps/creatives/best-practices-and-guidelines)
- Unity Ads: [Playable specifications](https://docs.unity.com/en-us/user-acquisition/creatives/specifications/playable)
- Liftoff: [HTML Ads Integration](https://support.accelerate.liftoff.io/hc/en-us/articles/52724569196699-HTML-Ads-Integration), [Creative Guidelines](https://support.accelerate.liftoff.io/hc/en-us/articles/52123097625499-Creative-Guidelines), [Creative Asset Requirements](https://support.vungle.com/hc/en-us/articles/360057064312)
- Meta: [Playable Ads for Mobile Apps](https://developers.facebook.com/docs/app-ads/formats/playable-ad); third-party summary: [Admiral Media, Meta](https://admiral.media/playable-ads/meta/)
- Moloco: [Playable and Interactive End Card creative guide](https://help.moloco.com/hc/articles/24124525963799)
- Mintegral: [Playable ad guide (links only)](https://helpcenter.mintegral.com/en/docs/playable-ad-guide); third-party: [Admiral Media, Mintegral](https://admiral.media/playable-ads/mintegral/), [Luna, Mintegral](https://docs.lunalabs.io/docs/playable/ad-networks/mintegral)
- Google Ads: [About HTML5 for App campaigns](https://support.google.com/google-ads/answer/7584219)
- TikTok: [About TikTok Playable ads](https://ads.tiktok.com/help/article/playable-ads)
- ironSource status: [Segwise, playable specs by network](https://segwise.ai/blog/playable-ad-specs-by-network)
