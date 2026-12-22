# Rive Web Standard

- **Version:** `v0.3` (checked against the real Rive CLI 1.16.0: it saves a `.riv` only when you publish, so app tickets play published files)
- **Scope:** web apps whose animation and interactive UI are Rive scenes, built 100% by agents: the scenes are written as text with the Rive CLI (RML, Luau scripts, shaders, imported SVG), and the app that loads them is plain web code. No Rive Editor step.
- **Status:** Draft. Nothing enforces it yet; the gate comes after this standard is agreed.

Rive facts below were checked on 2026-12-22 against Rive's own docs, the `@rive-app` packages on npm (version 2.61.0) and Rive CLI 1.16.0 itself, including the documentation it ships. Where a point is not settled by those sources, [Open questions](#7-open-questions) says so.

## 1. Project model

One repository holds the Rive scenes and the web app:

```
rive/<scene>/            Rive CLI project (rive create): rive.yaml, scene.rml, scripts/*.luau,
                         assets/ (SVG, images, subset fonts). Text, reviewed like code.
app/                     the web app (plain HTML, CSS and JavaScript, bundled with esbuild)
                         that loads the built .riv files
app/src/rive/names.js    every artboard, state machine, view model, property path and event
                         name the app uses, in one module
public/rive/<scene>.riv  the shipping file: signed, published by you (see R11)
```

A ticket is one of two kinds, set by its `RIVE_TICKET` tag:

| Kind | The agent edits | The gate checks |
| --- | --- | --- |
| `scene` | `rive/<scene>/` only | R2, R3, R4 (the scene side), R10 |
| `app` | `app/` only | R4 (the app side), R5 to R9, R11 |

A change that needs both is two tickets, scene first, so the app always builds against a scene that already passes. Between them, you look at the scene's screenshots and publish it (R11), because the Rive CLI saves a `.riv` file only when a signed-in user publishes.

## 2. Rules

### R1. Text sources only

- **Agent edits:** RML, Luau, shader sources, `rive.yaml` and files under `assets/`. Complex illustration (characters, detailed art) comes in as SVG rather than being drawn in RML.
- **Never edited by an agent:** `.riv` and `.rev` files. A ticket that changes `public/rive/` fails the gate.
- **Check:** the scope check fails any binary Rive file in the diff, and any `rive login`, `--publish`, `--rev` or `rive push` in scripts, CI or package files.

### R2. The scene compiles and its tests pass

- **Check:** `rive rive/<scene> --verify --format=json` exits 0 with no errors. Warnings are listed.
- **Check:** when the project has `Tests` scripts, `rive rive/<scene> --test --format=json` exits 0.
- These run signed out and offline, so they run on CI.

### R3. The scene is looked at

- **Check:** `rive rive/<scene> --screenshot=<file> --advance=1s` for each viewport in the ticket (default `390x844` and `1280x800`), saved to the ticket's evidence folder. A capture without `--advance` is the rest pose, not what the user sees.
- **Check:** `rive rive/<scene> --bench=600` records frame timing in the evidence. It warns, and does not fail, because CI machines vary.
- Whether the scene looks right is a human review of those screenshots (see [Manual checks](#5-manual-checks-before-release)).

### R4. Scene and app agree on names

- **Contract:** `rive inspect rive/<scene> --json` gives the artboards, state machines, view models and their properties. The gate saves it as the scene's contract in the evidence.
- **App side:** the app names Rive things only through `app/src/rive/names.js`. A string literal passed straight to a Rive API (`artboard:`, `stateMachines:`, `viewModelByName`, property getters such as `.number()`) fails.
- **Check:** every name in `names.js` must exist in the contract of the scene it belongs to. A scene ticket that renames or removes something `names.js` still uses fails, so the app never breaks silently.
- **Driving the scene:** prefer data binding (view models and their properties), which is what Rive documents for the web runtime. State machine inputs are allowed where a scene has no view model.

### R5. One runtime, pinned, chosen by what the scene uses

| Package | JS (minified) | WASM | Use when |
| --- | --- | --- | --- |
| `@rive-app/canvas-lite` | 204 KB | 940 KB | The scene uses no text, layout, audio, scripting or vector feathering |
| `@rive-app/canvas` | 378 KB | 2.44 MB | It needs those, and draws many small canvases |
| `@rive-app/webgl2` | 393 KB | 2.87 MB | It needs those; Rive recommends it, and everything renders as authored |

- **Check:** exactly one `@rive-app/*` runtime, at an exact version (no `^` or `~`). `@rive-app/webgl` is deprecated (no updates after 2.37.0) and fails.
- **Check:** the ticket's `RENDERER` tag matches the package. `canvas-lite` with a scene whose contract shows text, layout, audio or scripts fails, because those parts would not render.
- **Check:** with `webgl2`, more than 8 Rive canvases on one page warns, because browsers cap WebGL contexts.

### R6. The WASM file is served by the app

- By default the runtime downloads its WASM from unpkg. The app instead serves it itself: `RuntimeLoader.setWasmUrl()` to its own versioned path, a matching `<link rel="preload" as="fetch" crossorigin>`, and its own fallback URL (`setWasmFallbackUrl`) or none.
- The served `rive.wasm` must come from the same package version as the JS.
- **Check:** in headless Chromium, the app makes no request to unpkg, jsDelivr or any host other than its own origin.

### R7. Lifecycle

- **Load:** start `RuntimeLoader.awaitInstance()` early on page load.
- **Resize:** call `resizeDrawingSurfaceToCanvas()` on resize so the canvas matches its size and `devicePixelRatio`.
- **Pause:** pause when the tab is hidden or the canvas is off screen, and resume after.
- **Cleanup:** call `cleanup()` on every Rive instance the app removes.
- **Check:** the runtime test hides the page and checks that no frames are drawn, and removes a view and checks that its instance was cleaned up.

### R8. Load time and frame rate

- **Budget:** the first Rive scene renders within 3 seconds on a mid-range phone profile (Chromium, 4x CPU slowdown, Fast 4G: 9 Mbps, 165 ms). On Fast 3G the runtime's WASM alone (940 KB for canvas-lite) takes about 5 seconds to download, so 3G cannot meet any budget a Rive app can reach.
- **Budget:** 30+ FPS on that profile while the scene animates.
- **File size:** each `.riv` warns above 500 KB and fails above 2 MB.

### R9. Accessibility and motion

- **Text alternative:** every Rive canvas has `role="img"` and an `aria-label`, or is marked decorative.
- **Interaction:** anything a user can do by touching a Rive scene can also be done with the keyboard.
- **Reduced motion:** with `prefers-reduced-motion: reduce`, looping or decorative animation stops or is replaced by a still frame.
- **Check:** the runtime test runs with reduced motion on and checks that frames stop after the first render, and fails a canvas with no label or decorative mark.

### R10. Scene assets and scripts

- **Images:** no image wider than 2048 px; PNG or JPEG over 100 KB warns.
- **Fonts:** subset to the glyphs used; an unsubset font over 50 KB fails.
- **Scripts:** Luau scripts may not use Rive's cloud calls unless the ticket allows it.

### R11. Publishing, signing and the Free plan

- **Who publishes:** you, on a signed-in machine: `rive rive/<scene> --publish` writes `rive/<scene>/build/<scene>.riv`, which you commit as `public/rive/<scene>.riv`. Publishing needs a browser sign-in, so it is never a ticket step.
- **Why it matters:** the Rive CLI keeps every other build in memory (`--verify`, `--test`, `--screenshot`); 1.16.0 removed `--once`. So the published file is the only `.riv` there is, and the app's browser test plays it. The web runtime also refuses unsigned scripts, so a scene with Luau scripts plays only once published. A scene with no scripts skips Rive's signing service, but still needs the publish step to be written.
- **Check:** an app ticket fails when a scene that `names.js` uses has no file in `public/rive/`, and warns when `rive/<scene>/` changed after that file was last committed.
- **Free plan:** on Free, exported files carry a Rive splash screen, and the CLI says `--publish` may add a watermark; a clean file needs Cadet or higher. Free allows 50 publishes and pushes a month per Workspace; builds, checks and screenshots do not count.
- **Check:** none can remove or hide the splash, and the agent never tries.

### R12. CI and secrets

- **CI:** the Rive CLI runs on Linux x86_64, and renders screenshots without a GPU through EGL and Mesa. CI installs a pinned version (1.16.0, SHA-256 from Rive's Homebrew cask), turns off its usage analytics (`rive analytics off`) and runs R2, R3 and R4 signed out.
- **Secrets:** no Rive login, session or token in the repository or CI. Rive also accepts a workspace API key (`RIVE_API_KEY`) for publishing from CI; this standard does not use it, because each publish counts against the Free plan's 50 a month.

## 3. Ticket fields

| Tag | Values | Default |
| --- | --- | --- |
| `PRESET` | `rive-web` | |
| `RIVE_TICKET` | `scene`, `app` | |
| `RIVE_SCENE` | the folder name under `rive/` | |
| `RENDERER` | `canvas-lite`, `canvas`, `webgl2` | `canvas-lite` |
| `VIEWPORTS` | comma-separated `WxH` | `390x844,1280x800` |

## 4. What the gate runs

1. Scope and R1 on the diff.
2. Scene ticket: `--verify`, `--test`, `inspect`, screenshots and bench (R2 to R4, R10).
3. App ticket: package and renderer checks (R5), the names check against every scene's contract (R4), the published files (R11), then a runtime test in headless Chromium against those files: no outside requests (R6), lifecycle (R7), load and FPS (R8), accessibility and reduced motion (R9).

## 5. Manual checks before release

- **Look:** review the screenshots in the evidence folder, or run `rive rive/<scene>` for the live preview.
- **Publish:** after each scene ticket, publish the scene (R11) and commit the file, before the app ticket that uses it.
- **Real devices:** open the app on a real phone, especially with `webgl2`.

## 6. Out of scope for v0.1

Platforms other than the web (Unity, iOS, Android, Flutter, React Native), the Rive Editor, UI frameworks and their Rive wrappers (`@rive-app/react-*` and the like): the app is plain HTML and JavaScript, bundled with esbuild as in the playable preset.

## 7. Open questions

None for now. Answered while building the gate:

1. **App stack:** plain HTML and JavaScript, bundled with esbuild.
2. **Unsigned builds in CI:** the CLI saves no `.riv` without publishing, so CI checks scenes from source and app tickets play the published files (R11).
3. **CLI install on CI:** a pinned release from `releases.rive.app`, checked against its SHA-256.

## 8. Sources

- Rive CLI commands: https://rive.app/docs/cli/reference/commands
- Rive CLI getting started: https://rive.app/docs/cli/getting-started.md
- Rive CLI publishing: https://rive.app/docs/cli/publishing.md
- Rive CLI examples (headless and CI): https://rive.app/docs/cli/examples.md
- Rive CLI monthly allowance: https://rive.app/docs/cli/monthly-allowance.md
- Rive CLI with agents: https://rive.app/docs/cli/agents.md
- Rive CLI 1.16.0's own documentation (`rive docs publishing`), and the CLI itself
- Canvas vs WebGL2: https://rive.app/docs/runtimes/web/canvas-vs-webgl
- Preloading WASM: https://rive.app/docs/runtimes/web/preloading-wasm.md
- Web data binding: https://rive.app/docs/runtimes/web/data-binding.md
- Pricing: https://rive.app/docs/account-admin/pricing
- Package sizes: measured from the npm tarballs of `@rive-app/canvas-lite`, `canvas` and `webgl2` 2.61.0 (MIT)
