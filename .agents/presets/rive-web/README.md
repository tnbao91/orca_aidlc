# Rive web preset

This preset gates web apps whose animation and interactive UI are Rive scenes, with every scene and line of app code written by agents. The rules it enforces are in [`docs/presets/rive-web/STANDARD.md`](../../../docs/presets/rive-web/STANDARD.md).

A ticket opts in with `PRESET: rive-web` and is one of two kinds:

- **`RIVE_TICKET: scene`:** the agent edits one Rive CLI project under `rive/<scene>/` (RML, Luau, shaders, SVG and other assets). The gate runs `rive --verify`, `rive --test`, `rive inspect`, a screenshot per viewport and `rive --bench`.
- **`RIVE_TICKET: app`:** the agent edits `app/`. The gate checks the runtime package, the names the app uses against every scene, and then builds the app and tests it in headless Chromium.

`check_slop.py` loads [`slop_rules.json`](slop_rules.json) for both: no CDN in `app/`, no Rive account commands, and `public/rive/` plus the app's package files are protected.

## Setup

Once per machine (Node.js 20 or newer):

```bash
npm ci --prefix .agents/presets/rive-web
(cd .agents/presets/rive-web && npx playwright install --with-deps chromium)
```

The Rive CLI, from Rive's own installer or Homebrew:

```bash
curl -fsSL https://releases.rive.app/cli/install.sh | sh      # or: brew install --cask rive-app/tap/rive-cli
rive analytics off
```

Building, checking and screenshots work signed out. Only publishing needs `rive login`, and that is your step (see [Publishing](#publishing)).

## Project layout

```
rive/<scene>/            a Rive CLI project (rive create): rive.yaml, scene.rml, scripts/, assets/
app/
  package.json           exactly one @rive-app runtime, pinned (protected)
  index.html             the page; loads ./main.js
  src/main.js            the app, bundled with esbuild
  src/rive/names.js      every artboard, state machine, view model and property name, by scene
  static/                copied as is next to index.html
public/rive/<scene>.riv  the published (signed) scenes you commit
```

`names.js`:

```js
export const rive = {
    hello: {
        artboard: 'Artboard',
        stateMachine: 'State Machine 1',
    },
};
```

The app loads scenes from `./rive/<scene>.riv` and serves the runtime's WASM itself:

```js
RuntimeLoader.setWasmUrl('./rive.wasm');
RuntimeLoader.setWasmFallbackUrl('./rive_fallback.wasm');
```

`tools/build.mjs` builds `app/` into a static folder with `main.js`, `index.html`, `static/`, the runtime's `rive.wasm` and `rive_fallback.wasm`, and `rive/<scene>.riv` from `public/rive/`:

```bash
node .agents/presets/rive-web/tools/build.mjs app app/dist
```

[`sample/`](sample/) is a complete example: one scene and an app that plays it.

## Running the gate

From a ticket, through its `VERIFY_CMD`:

```bash
node .agents/presets/rive-web/tools/gate.mjs --handoff .agents/handoff_<session>_<ticket>.md
```

By hand:

```bash
node .agents/presets/rive-web/tools/gate.mjs --kind scene --scene hello
node .agents/presets/rive-web/tools/gate.mjs --kind app --renderer canvas-lite
node .agents/presets/rive-web/tools/gate.mjs --kind app --static-only   # no build or browser; not a gate pass
```

Evidence (contracts, screenshots, bench output, the built app and `gate-report.json`) goes to the ticket's evidence folder, or `.rive-gate/` by hand.

The Rive CLI saves a `.riv` file only when you publish, and publishing needs your login. So scene tickets are checked from source (verify, tests, inspect, screenshots), and app tickets play the published files in `public/rive/`. An app ticket fails when a scene it names has no published file, and warns when the scene changed after its file was last committed.

## Publishing

Publishing is the step between a scene ticket and the app ticket that uses it. The web runtime also refuses unsigned scripts, so a scene with Luau scripts must be published to play at all. On a signed-in Mac:

```bash
rive login
rive rive/<scene> --publish
```

The file lands in `rive/<scene>/build/<scene>.riv`; commit it as `public/rive/<scene>.riv`. On the Free plan the published file carries Rive's splash or watermark, and each Workspace gets 50 publishes a month.

## Tests

```bash
npm test --prefix .agents/presets/rive-web       # gate tests with a fake Rive CLI
bash .agents/presets/rive-web/test/sample-e2e.sh  # the sample with the real CLI and Chromium
```

CI runs both, with Rive CLI 1.16.0 checked against its published SHA-256. The CLI needs EGL and Mesa on Linux (`libegl1`, `libgles2`, `libgl1-mesa-dri`) to render screenshots without a GPU.
