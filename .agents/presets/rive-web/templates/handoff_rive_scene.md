# <TICKET_ID>: <one-line goal for the scene>

PRESET: rive-web
RIVE_TICKET: scene
RIVE_SCENE: <scene>
VIEWPORTS: 390x844,1280x800
COMPLEXITY: MEDIUM
RISK: LOW
VISUAL_REVIEW: REQUIRED
MAX_NET_LINES: ~400

## Goal
<What the scene shows, how it moves, which states and inputs or view model properties the app drives.>

## Allowed Files
- `rive/<scene>/scene.rml`
- `rive/<scene>/data/view_models.rml`

## Rules
- Follow `docs/presets/rive-web/STANDARD.md`. The gate below enforces it.
- Write the scene as text: RML, Luau and shaders under `rive/<scene>/`. Bring complex art in as SVG under `assets/`.
- Never create or edit `.riv` or `.rev` files, and never run `rive login`, `rive push`, `rive pull`, `--publish` or `--rev`.
- Keep every name that `app/src/rive/names.js` uses for this scene. Renaming one is an app ticket first.
- Check your work with `rive rive/<scene> --verify`, `rive inspect rive/<scene> --summary` and `rive rive/<scene> --screenshot=out.png --advance=1s`.

## Verification
VERIFY_CMD: node .agents/presets/rive-web/tools/gate.mjs --handoff .agents/handoff_<SESSION_ID>_<TICKET_ID>.md
