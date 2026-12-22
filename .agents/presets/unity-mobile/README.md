# Unity mobile preset

This preset gates tickets for a Unity mobile game (Android and iOS, URP). The rules are in [`docs/presets/unity-mobile/STANDARD.md`](../../../docs/presets/unity-mobile/STANDARD.md).

A ticket opts in with `PRESET: unity-mobile`. Then:

- `check_slop.py` loads [`slop_rules.json`](slop_rules.json): banned C# patterns under `Assets/`, protected `ProjectSettings/` and `Packages/` files, and `.meta` files allowed together with their asset.
- The ticket's `VERIFY_CMD` runs [`tools/gate.py`](tools/gate.py), which runs static checks and then the real Unity Editor in batch mode.

## Requirements

- The Unity Editor version pinned in `ProjectSettings/ProjectVersion.txt`, installed with Unity Hub (`/Applications/Unity/Hub/Editor/<version>/` on a Mac), with the Android and iOS build modules. Set `UNITY_EDITOR` to the executable if it lives elsewhere.
- Python 3.10 or newer (standard library only) and Git.
- The AI-DLC files at the root of the Unity project's repository, so the Unity project is the repository root.

## Setup (once per project)

```bash
# 1. Check this Mac's Unity against the preset in a throwaway project
python3 .agents/presets/unity-mobile/tools/gate.py --selftest --project .

# 2. Install the gate's Editor package into the project, then commit it
python3 .agents/presets/unity-mobile/tools/gate.py --install --project .
git add Packages/com.aidlc.gate && git commit -m "chore: add the AI-DLC gate package"
```

Also make sure that:

- Asset Serialization is Force Text and Version Control mode is Visible Meta Files.
- URP is installed and its asset is assigned.
- Android target API is 36 or higher, minimum API is set, IL2CPP, ARM64. iOS minimum is 15.0.
- `.gitignore` covers `Library/`, `Temp/`, `Obj/`, `Logs/`, `UserSettings/`, `Build/`, `Builds/`, `*.csproj`, `*.sln`.

The first gate run reports anything missing.

## Writing a ticket

Copy [`templates/handoff_unity.md`](templates/handoff_unity.md). The preset adds these frozen tags:

| Tag | Values |
| --- | --- |
| `PRESET` | `unity-mobile` |
| `PLATFORMS` | `android`, `ios`, or both |
| `TESTS` | `EDITMODE` (default) or `EDITMODE,PLAYMODE` |
| `BUILD` | `none` (default), `android` or `ios`: also build a player and check it |
| `ASSETS` | `none` (default), `resources` (allows `Resources.Load`) or `addressables` |

## What the gate does

1. **Static checks:** Unity version (U1), `.gitignore` and tracked generated files (U2), `.meta` pairing and GUIDs (U3), Force Text (U4), test presence (U6), assembly definitions and `UnityEditor` use (U7), `Resources.Load` (U8), numeric literals (U9), Android and iOS player settings (U10, U11), binary and YAML asset changes (U12), package sources (U13), Editor lock file (U15), URP (U16), and the installed gate package.
2. **Compile** in batch mode (U5): any `error CS`, or a warning on a line the ticket added, fails.
3. **References** (U12): every `guid:` in a changed scene, prefab or YAML asset must resolve.
4. **Tests** (U6): `-runTests -testPlatform EditMode` (and PlayMode when asked); a failed, skipped or missing test fails.
5. **Scan** (U12): `Aidlc.Gate.GateScan.Run` opens every prefab and enabled scene and reports missing scripts and missing prefabs.
6. **Build** (U10, U11), only with `BUILD`: `Aidlc.Gate.GateBuild.Android` builds an `.aab` and the gate checks that every 64-bit `.so` is 16 KB aligned and reports the size; `Aidlc.Gate.GateBuild.IOS` exports the Xcode project.
7. **Settings guard** (U2): if Unity rewrote `ProjectSettings/` or the package manifest during the run, the gate fails.

Logs, test results and the report go to the ticket's evidence folder (`.agents/evidence_<session>_<ticket>/unity/`).

With `--handoff` the gate reads the tags from the dispatcher's frozen spec and refuses `--platforms`, `--tests`, `--build`, `--assets` and `--work`. Without a ticket:

```bash
python3 .agents/presets/unity-mobile/tools/gate.py --project . --platforms android --build android --base main
```

## Worktrees

Each Orca worktree starts with an empty `Library/`, so without help the first gate run in a new worktree re-imports the whole project. Unity cannot open one project twice: keep your own Editor on a different worktree than the one tickets run in, or close it while the gate runs.

### Faster worktrees with uwt (optional)

[unity-worktree-cow](https://github.com/Unity-Technologies/unity-worktree-cow) (`uwt`) is a tool from Unity Technologies that keeps one snapshot of the project and its `Library/` (the golden) and gives each worktree a copy-on-write clone of it. On APFS the clone takes seconds and shares disk blocks until a file changes, and Unity then imports only the few assets that differ. It is not part of this repository and has its own license (Unity Companion License).

When a worktree's `Library/` is empty, the gate runs `uwt hydrate <worktree> --json` before it starts Unity. If uwt is not installed, or `hydrate` fails (no golden yet, an Editor holds the project, another volume), the gate prints a note and Unity imports the project as before; the gate never fails for that. The output goes to `uwt-hydrate.log` in the ticket's evidence folder.

Once per project, on the Mac:

1. Install uwt in the Unity project's repository by following its README (for example `npx skills add Unity-Technologies/unity-worktree-cow`), and commit the skill folder so every worktree has it.
2. Close the Unity Editor, open the project's main checkout, and commit every change, `ProjectSettings/ProjectVersion.txt` included. The project must have been opened once so its `Library/` is imported.
3. Run `uwt doctor` to check that the volume can clone, then `uwt seed` to take the golden. Keep the repository and the Orca worktrees on the same APFS volume.

Re-run `uwt seed` after a Unity upgrade or when the main branch has moved far from the golden. The gate finds uwt in `.agents/skills/`, `.claude/skills/` or `.github/skills/` of the worktree or the main checkout, then `uwt` on `PATH`. Set `UWT` to the script's path to choose one, or `UWT=off` to skip it.

A cloned worktree still compiles every script assembly on its first open (36 to 104 seconds in uwt's own measurements).

## Tests

```bash
python3 .agents/presets/unity-mobile/test/test_gate.py
```

The tests use a fake Unity executable (`test/fake_unity.py`) that writes the logs, test results, scan reports and build outputs the real Editor would, so every rule has a passing and a failing case without Unity installed. `--selftest` covers the real Editor.
