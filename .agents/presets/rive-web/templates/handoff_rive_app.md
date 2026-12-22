# <TICKET_ID>: <one-line goal for the app>

PRESET: rive-web
RIVE_TICKET: app
RENDERER: canvas-lite
COMPLEXITY: MEDIUM
RISK: LOW
VISUAL_REVIEW: REQUIRED
MAX_NET_LINES: ~400

## Goal
<What the page does and how it drives the scenes.>

## Allowed Files
- `app/src/main.js`
- `app/src/rive/names.js`
- `app/index.html`

## Rules
- Follow `docs/presets/rive-web/STANDARD.md`. The gate below enforces it.
- Plain HTML and JavaScript, bundled by `.agents/presets/rive-web/tools/build.mjs`. No framework.
- Name artboards, state machines, view models and properties only through `app/src/rive/names.js`.
- Prefer data binding (view model properties) to state machine inputs.
- Serve the runtime's WASM yourself: `RuntimeLoader.setWasmUrl('./rive.wasm')`. Load scenes from `./rive/<scene>.riv`.
- Pause rendering when the page is hidden, call `cleanup()` on removed instances, give every canvas `role="img"` and an `aria-label` (or `aria-hidden="true"`), and stop decorative animation under `prefers-reduced-motion: reduce`.
- Use `canvas-lite` unless a scene needs text, layout, audio or scripting; then `canvas` or `webgl2`, changed in `RENDERER` and `app/package.json` together.

## Verification
VERIFY_CMD: node .agents/presets/rive-web/tools/gate.mjs --handoff .agents/handoff_<SESSION_ID>_<TICKET_ID>.md
