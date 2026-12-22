# <TICKET_ID>: <one-line goal>

PRESET: playable
RENDER: CANVAS2D
NETWORKS: applovin,unity,liftoff,meta,moloco,mintegral,google,tiktok
OPTIONAL: endcard
COMPLEXITY: MEDIUM
RISK: LOW
VISUAL_REVIEW: REQUIRED
MAX_NET_LINES: ~400

## Goal
<What the player does, how a round ends, what the end screen says.>

## Allowed Files
- `playable/src/main.js`
- `public/assets/playable/<asset>.webp`

## Rules
- Follow `docs/presets/playable/STANDARD.md`. The gate below enforces it.
- Import the bridge with `import bridge from 'playable:bridge'` and audio with `import { audio } from 'playable:audio'`. Never call a network API (`mraid`, `FbPlayableAd`, `ExitApi`, `openAppStore`, `window.install`, `window.game*`) directly.
- Start the game loop in `bridge.onStart`, stop it in `bridge.onPause`, restart it in `bridge.onResume`.
- Call `bridge.progress()` for every gameplay input the game accepts, `bridge.gameEnd()` when the end screen shows, and `bridge.gameRetry()` when a new round starts.
- Report every button and text block with `bridge.setUiRects(() => [{ role: 'cta' | 'button' | 'text', x, y, w, h }])` in CSS pixels. Use role `cta` for anything that opens the store.
- Show a CTA only after the first gameplay input, and on the end screen. Call `bridge.cta()` inside the tap handler (`pointerup` or `click`), never from a timer. A tap on the play area never calls it.
- Register `bridge.setEndHook(fn)` so the gate can jump to the end screen.
- Keep assets in `public/assets/playable/` and import them from `playable/src`; they are inlined as data URIs at build time.

## Existing Helpers to Reuse
- `playable:bridge`, `playable:audio` (see `.agents/presets/playable/README.md`)
- `.agents/presets/playable/sample/src/main.js` as a reference game

## Verification
VERIFY_CMD: node .agents/presets/playable/tools/gate.mjs --handoff .agents/handoff_<SESSION_ID>_<TICKET_ID>.md
