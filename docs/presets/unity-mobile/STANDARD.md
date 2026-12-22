# Unity Mobile Game Standard

- **Version:** `v0.2` (Unity 7, URP, Android and iOS, gate on the Mac agreed)
- **Scope:** Mobile games built with the Unity engine for Android and iOS, developed through Express AI-DLC tickets.
- **Status:** Enforced by the preset in `.agents/presets/unity-mobile/` (see its README).
- **Decisions:** Unity 7 (`7000.x`), URP, Android and iOS, minimum Android API set per project, gate runs on the Mac that runs dispatch (no CI).

Store and engine requirements were checked on 2026-12-22. **O** marks an official source (Google, Apple, Unity). **K** marks a long-standing requirement that was not re-checked in this pass.

## 1. Working model

Unity projects mix text code with binary and serialized assets, and the Editor owns much of that state. The preset splits the work like this:

| Kind of file | Who changes it | How |
| --- | --- | --- |
| C# scripts, assembly definitions, tests | Agent | Normal tickets |
| ScriptableObject data assets (`.asset` holding game data) | Agent, when the ticket lists the file | Text YAML, checked by the gate |
| Scenes, prefabs, materials, animations, animator controllers | User by default | The agent may change one only when the ticket lists it (U12) |
| Art, audio, models, fonts | User | Never by the agent |
| `ProjectSettings/`, `Packages/manifest.json` | User | Protected; a ticket must list the file to change it (U2) |

The game logic lives in C# and data, with scenes and prefabs as thin wiring. That keeps most tickets reviewable as text and testable in EditMode.

The gate runs the real Unity Editor in batch mode on the machine that runs dispatch, against the ticket's worktree:

1. Static checks on the diff and project files (U1 to U4, U7 to U13, U16).
2. Script compilation (U5).
3. EditMode tests, plus PlayMode tests when the ticket asks for them (U6).
4. The preset's Editor package (`Packages/com.aidlc.gate`, installed once) scans scenes and prefabs for missing scripts and missing prefabs (U12).
5. A player build, only when the ticket sets `BUILD` (U10, U11).
6. A check that Unity did not rewrite `ProjectSettings/` or the package manifest while the gate ran (U2).

## 2. Rules

Each rule has an ID, the requirement, and the automated check that enforces it. **Fail** stops the ticket. **Warn** is reported but does not stop it.

### U1. Pinned Unity version

The project's Unity version is pinned in `ProjectSettings/ProjectVersion.txt`, and every gate run uses exactly that Editor.

- **Check:** read `m_EditorVersion`, find that Editor (Unity Hub's default install path, or `UNITY_EDITOR` if set). Fail if it is missing, or if the file changed in the ticket without being listed.
- **Check:** fail if the version is below the floor for Google Play's 16 KB page size support (U10): 6000.0.38f1 on Unity 6.0, any 6000.1 or later, or 2022.3.56f1 on 2022.3. (O, Unity)
- **Check:** warn when the Editor is an alpha or beta. Unity 7 (`7000.0`) is in public alpha and due for release in early 2027, so store builds wait for its full release. (O, Unity)

### U2. Protected and generated files

- **Protected, change only when listed in Allowed Files:** everything under `ProjectSettings/`, `Packages/manifest.json`, `Packages/packages-lock.json`, `Assets/csc.rsp`, `.gitattributes`.
- **Never committed:** `Library/`, `Temp/`, `Obj/`, `Logs/`, `UserSettings/`, `Build/`, `Builds/`, `*.csproj`, `*.sln`, `.vs/`, `.idea/`.
- **Check:** the preset's `slop_rules.json` protects the first list. The gate fails if any path from the second list is tracked, or is not ignored by `.gitignore`.
- **Check:** Unity sometimes rewrites settings when it opens a project. The gate hashes `ProjectSettings/`, `Packages/manifest.json` and `Packages/packages-lock.json` before running Unity and fails if they change, so those edits are committed on purpose, outside a ticket.

### U3. Meta files

Every asset under `Assets/` has exactly one `.meta` file, and its GUID never changes, because other assets reference it by GUID.

- **Check:**
  - An added asset needs its added `.meta`. A deleted asset needs its deleted `.meta`. A rename moves both.
  - Fail on an orphan `.meta`, a missing `.meta`, a duplicate GUID anywhere in the project, or a changed `guid:` line in an existing `.meta`.
  - A `.meta` counts as allowed when its asset is in Allowed Files, so tickets list only the asset.

### U4. Text serialization

Assets are serialized as text and meta files are visible, so diffs are reviewable and merges work.

- **Check:** `ProjectSettings/EditorSettings.asset` has `m_SerializationMode: 2` (Force Text) and visible meta files. Fail otherwise.

### U5. Clean compile

All scripts compile with no errors. New code adds no compiler or analyzer warnings in the project's own assemblies.

- **Check:**
  - Unity runs in batch mode on the worktree (`-batchmode -nographics -projectPath <worktree> -logFile <file> -quit`).
  - Fail on any `error CS` line or "Scripts have compiler errors" in the log.
  - Fail on any compiler or analyzer warning that points at a line the ticket added.
  - Recommended project setup, not enforced: add Microsoft's Unity analyzers (`Microsoft.Unity.Analyzers`) as a Roslyn analyzer, so Unity-specific mistakes show up as warnings the gate then catches.

### U6. Tests

Every ticket that changes runtime code adds or updates tests for it. All tests pass.

- **EditMode by default:** game logic in plain C# classes and ScriptableObjects is tested in EditMode, which is fast and needs no scene.
- **PlayMode on request:** a ticket that sets `TESTS: EDITMODE,PLAYMODE` also runs PlayMode tests.
- **Check:**
  - Run `-runTests -testPlatform EditMode -testResults <file>` (and `PlayMode` when asked), without `-quit`, which the Test Framework does not support. (O, Unity)
  - Read the NUnit XML. Fail if a test fails, if nothing ran, or if a test is skipped or ignored.
  - Fail if runtime code changed but no test file changed (Warn when the ticket is `COMPLEXITY: LOW`).
  - `check_slop.py` bans `[Ignore]`, `Assert.Ignore` and `Assert.Inconclusive` in tests.

### U7. Assembly layout

- Game code lives in assembly definitions: one or more runtime assemblies, an Editor assembly, and test assemblies that reference them.
- Runtime assemblies never use `UnityEditor`, except inside `#if UNITY_EDITOR`.
- **Check:** every `.cs` file under `Assets/` (excluding third-party folders the project lists) belongs to an `.asmdef`. Fail on `using UnityEditor` or `UnityEditor.` outside an Editor assembly or `Editor/` folder, unless the whole use sits inside `#if UNITY_EDITOR`.

### U8. C# rules

Added lines in `Assets/` C# files are checked by `check_slop.py` with the preset's rules:

| Banned | Why |
| --- | --- |
| `GameObject.Find`, `FindObjectOfType`, `FindObjectsOfType`, `SendMessage`, `BroadcastMessage` | Slow string or scene-wide lookups; use references or `FindAnyObjectByType` once at setup |
| `async void` (outside event handlers marked as such) | Exceptions are lost |
| `.Result`, `.Wait()`, `Thread.Sleep` on Unity code paths | Blocks the main thread |
| `#pragma warning disable` | Hides U5 warnings |
| `Debug.Break`, `EditorApplication.isPaused` in runtime code | Debug leftovers |
| `PlayerPrefs.DeleteAll` | Wipes player data |
| `Resources.Load` | Only when the ticket's `ASSETS` field allows it |

Per-frame costs (`GetComponent` or `Camera.main` in `Update`, allocations in hot loops) are hard to catch line by line. The analyzers in U5 catch some of them, and the auditor checks the rest.

### U9. Data-driven tuning

Gameplay numbers, such as speeds, costs, timers and level layouts, live in ScriptableObjects or data files, not as literals spread across scripts.

- **Check:** a review item for the auditor. The gate warns when a ticket adds more than 10 numeric literals, other than 0, 1 and -1, to runtime code.

### U10. Android build settings

| Setting | Value | Source |
| --- | --- | --- |
| Package format | Android App Bundle (`.aab`) for Play | K |
| Scripting backend | IL2CPP | K |
| Target architectures | ARM64 (64-bit required) | K |
| Target API level | 36 or higher, set explicitly, not "highest installed" | O, Google Play: required for new apps and updates since 31 August 2026 |
| Minimum API level | Set per project, explicitly (not 0), and at least what the Unity version supports (Unity 6.7: API 26) | O, Unity |
| 16 KB page size | Every `.so` in the bundle aligned to 16 KB | O, Google Play: required since 1 November 2025 for apps targeting Android 15+ |
| Managed stripping | Medium or higher | Proposal |
| Development build | Off for release builds | Proposal |

- **Check (static):** read `ProjectSettings/ProjectSettings.asset` and fail on a wrong scripting backend, architecture, target or minimum API.
- **Check (build, when `BUILD: android`):** build the `.aab` in batch mode through the preset's build script, then read every `lib/arm64-v8a/*.so` and fail if any ELF load segment is aligned below 16 KB. This catches third-party SDKs with native code, such as ad mediation, that are not 16 KB ready.

### U11. iOS build settings

| Setting | Value | Source |
| --- | --- | --- |
| Minimum iOS version | 15.0 (App Store accepts 13.0 or later since 9 September 2026, and 15.0 or later from April 2027) | O, Apple |
| Xcode and SDK for upload | Xcode 26 or later with the iOS 26 SDK, since 28 April 2026 | O, Apple |
| Architecture | ARM64 | K |

- **Check (static):** fail when the minimum iOS version in `ProjectSettings.asset` is below 15.0.
- **Check (build, when `BUILD: ios`):** export the Xcode project in batch mode and check that it builds. Archiving and uploading with Xcode 26 stays manual (section 4).

### U12. Scenes, prefabs and references

- The agent changes a scene, prefab, material, animation or animator controller only when the ticket lists it in Allowed Files. Binary art is never changed.
- After any change, no scene or prefab may have a missing script or a broken reference.
- **Check:**
  - The preset's Editor package runs with `-executeMethod`. It opens every enabled scene in Build Settings and every prefab under `Assets/`, and fails on a missing script or a missing prefab.
  - In every changed scene, prefab or other YAML asset, each `guid:` reference must point to an asset the project, its packages or the Editor knows. A reference to a deleted script or asset fails.
  - Changed `.unity`, `.prefab` and other YAML assets must be text YAML.
  - A changed binary file (`.png`, `.psd`, `.fbx`, `.wav` and similar) fails, because art stays with the user.

### U13. Packages and SDKs

- Packages come from the Unity registry, or from scoped registries already listed in `manifest.json`. No new registry, git URL or local path without a ticket that lists `Packages/manifest.json`.
- Third-party SDKs with native code (ads, analytics, attribution) must state 16 KB support; U10's build check enforces it.
- **Check:** fail on a new `scopedRegistries` entry or a git or `file:` dependency added without the file being listed.

### U14. Performance budgets

Budgets for a mid-range device, measured on a real device:

- **Frame rate:** 60 FPS target, 30 FPS floor during gameplay.
- **Memory:** under 1 GB resident on a 4 GB Android device.
- **Size:** Play base module under 200 MB download.
- **Load:** first interactive screen in under 5 s from a cold start.

The gate cannot measure these without a device, so they are manual pre-release checks (section 4). The build check in U10 reports the `.aab` size and warns above 150 MB.

### U15. Worktrees and the Editor

- Each Orca worktree has its own `Library/`, so the first gate run in a new worktree re-imports the whole project, which can take many minutes. A Unity Accelerator (cache server) shortens it.
- Unity cannot open one project twice. The gate fails with a clear message when `Temp/UnityLockfile` shows that an Editor already has the worktree open. Keep your own Editor on a different worktree than the one tickets run in.

### U16. Render pipeline

The project uses URP.

- **Check:** `Packages/manifest.json` depends on `com.unity.render-pipelines.universal`, and a pipeline asset is assigned in Graphics Settings or a Quality level. Fail otherwise.

## 3. Ticket fields

A Unity ticket's handoff adds (template: `.agents/presets/unity-mobile/templates/handoff_unity.md`):

```
PRESET: unity-mobile
PLATFORMS: android,ios
TESTS: EDITMODE | EDITMODE,PLAYMODE
BUILD: none | android | ios
ASSETS: none | resources | addressables
```

`BUILD` defaults to `none`, because a player build takes minutes. The Lead sets it on tickets that touch build settings, packages, native plugins or SDKs, and on the last ticket of a batch.

## 4. Manual checks before release

- **Real devices:** play on at least one mid-range Android phone and one iPhone. Check U14's budgets with the Unity Profiler.
- **Store tools:** upload the `.aab` to a Play internal testing track, and archive with Xcode 26 and upload to TestFlight.
- **Privacy forms:** fill in Play's Data safety form and Apple's privacy details, and the App Tracking Transparency prompt if the game tracks.

## 5. Open questions

1. **Unity 7 is a pre-release:** the preset's Editor package and batch-mode calls are written against Unity APIs that have been stable for years, but Unity 7 is in alpha and nothing here has run on it yet. Run `gate.py --selftest` on the Mac once (see the preset README); it creates a throwaway project, compiles the package, runs a test and checks the scan. Fix anything it reports before the first ticket.

## 6. Sources

- Google Play target API: [Meet Google Play's target API level requirement](https://developer.android.com/google/play/requirements/target-sdk)
- Google Play 16 KB page size: [Prepare your apps for Google Play's 16 KB page size compatibility requirement](https://android-developers.googleblog.com/2025/05/prepare-play-apps-for-devices-with-16kb-page-size.html)
- Unity 16 KB support by version: [Unity Engine support for 16 KB memory page sizes](https://discussions.unity.com/t/info-unity-engine-support-for-16-kb-memory-page-sizes-android-15/1589588)
- Unity Android requirements: [Android requirements and compatibility](https://docs.unity.com/en-us/engine/6000.7/manual/platform-specific/android/introducing/requirements-and-compatibility)
- Apple: [Upcoming requirements](https://developer.apple.com/news/upcoming-requirements/?id=04282026a)
- Unity Test Framework command line: [Reference: command line](https://docs.unity.com/en-us/engine/6000.3/manual/programming-environment/test-framework-introduction/reference-command-line)
- Unity 7: [Unity 7 is here (public alpha)](https://discussions.unity.com/t/unity-7-is-here/1738415), [Unity 6.7 LTS is now available](https://unity.com/blog/unity-6.7-lts-is-now-available) (Unity 7 expected early 2027)
