# <TICKET_ID>: <one-line goal>

PRESET: unity-mobile
PLATFORMS: android,ios
TESTS: EDITMODE
BUILD: none
ASSETS: none
COMPLEXITY: MEDIUM
RISK: LOW
MAX_NET_LINES: ~400

## Goal
<What the player or the system should be able to do when this is done.>

## Allowed Files
- `Assets/Game/Scripts/<Feature>.cs`
- `Assets/Game/Tests/EditMode/<Feature>Tests.cs`

Each listed asset's `.meta` file is allowed with it; do not list `.meta` files. Scenes and prefabs only when the ticket needs them; never art, audio or models.

## Rules
- Follow `docs/presets/unity-mobile/STANDARD.md`. The gate below enforces it.
- Keep logic in plain C# classes and ScriptableObjects, so EditMode tests can cover it. Add or update tests for every runtime change.
- New code goes in an existing assembly definition. Runtime code must not use `UnityEditor` outside `#if UNITY_EDITOR`.
- Create new assets with their `.meta` file and a fresh GUID; never change an existing GUID.
- Do not edit `ProjectSettings/`, `Packages/` or anything this list does not name.
- Do not open the project in the Unity Editor yourself; the gate runs Unity in batch mode.

## Existing Helpers to Reuse
- <classes, ScriptableObjects and test helpers this ticket should build on>

## Verification
VERIFY_CMD: python3 .agents/presets/unity-mobile/tools/gate.py --handoff .agents/handoff_<SESSION_ID>_<TICKET_ID>.md
