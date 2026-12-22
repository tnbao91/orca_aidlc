# Playable ads preset

This preset builds, packages and gates HTML5 playable ads for AppLovin, Unity Ads, Liftoff, Meta, Moloco, Mintegral, Google Ads and TikTok. The rules it enforces are in [`docs/presets/playable/STANDARD.md`](../../../docs/presets/playable/STANDARD.md).

The core workflow stays generic. A ticket opts in with `PRESET: playable` in its handoff, and two things change:

- `check_slop.py` loads [`slop_rules.json`](slop_rules.json): extra banned patterns for `playable/` code and extra protected files (`playable/playable.json`, which holds the store URLs).
- The ticket's `VERIFY_CMD` runs [`tools/gate.mjs`](tools/gate.mjs), which builds every network package and checks it.

## Setup

Run once per machine (Node.js 20 or newer):

```bash
npm ci --prefix .agents/presets/playable
(cd .agents/presets/playable && npx playwright install --with-deps chromium webkit)
```

## Project layout

```
playable/
  playable.json        name, title, entry, store URLs (protected: changing it needs Allowed Files)
  src/main.js          the game
public/assets/playable/  images, audio and fonts, imported from src/ and inlined
```

`playable.json`:

```json
{
  "name": "my_playable",
  "title": "My Playable",
  "entry": "src/main.js",
  "storeUrls": {
    "ios": "https://apps.apple.com/app/id000000000",
    "android": "https://play.google.com/store/apps/details?id=com.example.game"
  }
}
```

`name` may use only letters, digits and underscores, because Mintegral's ZIP, folder and HTML share it.

## Writing a ticket

Copy [`templates/handoff_playable.md`](templates/handoff_playable.md) to `.agents/handoff_<session>_<ticket>.md` and fill it in. The preset adds four tags, all frozen with the spec like the other tags:

| Tag | Values |
| --- | --- |
| `PRESET` | `playable` |
| `RENDER` | `CANVAS2D` (default), `WEBGL2D` (PixiJS or LittleJS WebGL), `3D` (three.js) |
| `NETWORKS` | any of `applovin,unity,liftoff,meta,moloco,mintegral,google,tiktok` |
| `OPTIONAL` | any of `endcard,tutorial,retry,timer`, or `none`. Mintegral needs `endcard` |

## The bridge

The game imports one module and never touches a network API:

```js
import bridge from 'playable:bridge';
import { audio } from 'playable:audio';

bridge.onStart(startLoop);          // after the network's ready and viewable signal
bridge.onPause(stopLoop);           // hidden, not viewable, or closed
bridge.onResume(startLoop);
bridge.progress();                  // call on every gameplay input the game accepts
bridge.cta();                       // inside a tap handler on a CTA, never from a timer
bridge.gameEnd();                   // when the win or lose screen shows
bridge.gameRetry();                 // when a new round starts
bridge.setUiRects(() => rects);     // every button and text block, role 'cta' | 'button' | 'text'
bridge.setEndHook(showEndScreen);   // lets the gate jump to the end screen
audio.tone(440, 0.1);               // Web Audio, unlocked on the first touch, suspended on pause
```

At build time `playable:bridge` resolves to the network's adapter in [`lib/bridge/adapters/`](lib/bridge/adapters):

| Network | Start | CTA | Extra |
| --- | --- | --- | --- |
| AppLovin, Unity, Liftoff | MRAID `ready`, then viewable | `mraid.open(storeUrl)` | Pauses on `viewableChange(false)` |
| Meta, Moloco | Document ready | `FbPlayableAd.onCTAClick()` | No MRAID |
| Mintegral | `gameStart()` after `window.gameReady()` | `window.install()` | Adds the persistent Download button; `gameClose()` stops the ad; `gameEnd()` and `gameRetry()` are forwarded |
| Google | Document ready | `ExitApi.exit()` | `exitapi.js` and `ad.orientation` in `<head>` |
| TikTok | Document ready | `window.openAppStore()` | SDK script before the game; `config.json` |

## Commands

```bash
# Build every package into playable/dist/
node .agents/presets/playable/tools/build.mjs --project playable

# Full gate for a ticket (what VERIFY_CMD runs); writes builds and evidence to .agents/evidence_<ticket>/
node .agents/presets/playable/tools/gate.mjs --handoff .agents/handoff_<session>_<ticket>.md

# Full gate without a ticket
node .agents/presets/playable/tools/gate.mjs --project playable --networks unity,meta --optional endcard

# Static checks only, for a quick look (never counts as a pass)
node .agents/presets/playable/tools/gate.mjs --project playable --static-only
```

With `--handoff` the gate reads `RENDER`, `NETWORKS` and `OPTIONAL` from the dispatcher's frozen spec, and refuses `--render`, `--networks`, `--optional`, `--idle-ms`, `--engines`, `--out` and `--static-only`.

Outputs:

| Network | Package |
| --- | --- |
| AppLovin, Unity, Liftoff, Meta, Moloco | `<network>/index.html` |
| Mintegral | `mintegral/<name>.zip` holding `<name>/<name>.html` |
| Google | `google/<name>.zip` holding `index.html` |
| TikTok | `tiktok/<name>.zip` holding `index.html` and `config.json` |

## What the gate checks

Static checks run on every package: structure and external references (R1), size (R2), engine allowlist (R3), banned modules and minification (R4), CTA wiring and navigation (R7), labels (R10), audio API (R11), asset inventory (R12), ES2018 syntax and pointer input (R13), console, storage and tracking (R14), and network package rules.

Runtime checks load each package in headless Chromium and WebKit, with a mock of the network host, and block every request:

- **R5:** first frame and frame rate of the core build under 4x CPU throttling, portrait and landscape.
- **R6:** nothing draws before MRAID ready and viewable, or before Mintegral's `gameStart()`; drawing stops when hidden, non-viewable or closed.
- **R7/R8:** 30 s with no input opens nothing; taps on the play area open nothing; a CTA tap makes exactly one call to the network's API, during the tap; no CTA before the first gameplay input (Mintegral's Download button excepted).
- **R9:** every UI rect is inside the safe zone at 390x844, 844x390, 768x1024 and 1024x768. Screenshots go to the evidence folder.
- **R11:** no audio before the first input; audio stops within 200 ms of a pause.
- **R13:** the same interaction with a mouse makes progress too.
- **R14/R15:** no runtime errors; with WebGL forced off a CTA still shows (WebGL builds); the end screen shows a CTA and calls `gameEnd()`.

A recording of the core build goes to the evidence folder too, so `VISUAL_REVIEW: REQUIRED` tickets get their screenshots and video from the gate.

Real-device testing and each network's own test tool stay manual (STANDARD.md section 4).

## Tests

```bash
npm test --prefix .agents/presets/playable                 # static and runtime fixtures
node .agents/presets/playable/test/run.mjs --static-only   # without browsers
```

Each rule has a passing case (the sample) and failing fixtures built from the sample with one change.
