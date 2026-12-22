#!/usr/bin/env python3
import json
import os
import struct
import sys
import zipfile
from pathlib import Path

args = sys.argv[1:]
mode = set(filter(None, os.environ.get("FAKE_UNITY_MODE", "").split(",")))


def arg(name):
    return args[args.index(name) + 1] if name in args else None


def elf(align):
    header = bytearray(64)
    header[0:4] = b"\x7fELF"
    header[4] = 2
    header[5] = 1
    header[6] = 1
    struct.pack_into("<Q", header, 0x20, 64)
    struct.pack_into("<H", header, 0x36, 56)
    struct.pack_into("<H", header, 0x38, 1)
    ph = bytearray(56)
    struct.pack_into("<I", ph, 0, 1)
    struct.pack_into("<Q", ph, 0x30, align)
    return bytes(header + ph)


log = Path(arg("-logFile"))
log.parent.mkdir(parents=True, exist_ok=True)
project = Path(arg("-projectPath")) if arg("-projectPath") else None
lines = ["fake unity start"]
rc = 0

if "rewrite_settings" in mode and project:
    p = project / "ProjectSettings" / "ProjectSettings.asset"
    p.write_text(p.read_text() + "  addedByUnity: 1\n")

if "-runTests" in args:
    xml = Path(arg("-testResults"))
    if "tests_noxml" not in mode:
        cases = ['<test-case name="AddsTwoNumbers" fullname="Game.Tests.ScoreTests.AddsTwoNumbers" result="Passed" />']
        total, passed, failed, skipped = 1, 1, 0, 0
        if "tests_fail" in mode:
            cases.append('<test-case name="Broken" fullname="Game.Tests.ScoreTests.Broken" result="Failed"><failure><message>Expected 5 but was 4</message></failure></test-case>')
            total, failed = 2, 1
        if "tests_skip" in mode:
            cases.append('<test-case name="Later" fullname="Game.Tests.ScoreTests.Later" result="Skipped" />')
            total, skipped = total + 1, 1
        if "tests_none" in mode:
            cases, total, passed = [], 0, 0
        xml.write_text(
            f'<?xml version="1.0"?><test-run total="{total}" passed="{passed}" failed="{failed}" inconclusive="0" skipped="{skipped}" result="{"Failed" if failed else "Passed"}">'
            + "".join(cases)
            + "</test-run>"
        )
elif "-executeMethod" in args and arg("-executeMethod") == "Aidlc.Gate.GateScan.Run":
    problems = [{"kind": "missing-script", "path": "Assets/Level.prefab", "detail": "Root/Enemy"}] if "scan_problem" in mode else []
    Path(arg("-aidlcOut")).write_text(json.dumps({"problems": problems, "scenes": 1, "prefabs": 2}))
elif "-executeMethod" in args and arg("-executeMethod").startswith("Aidlc.Gate.GateBuild."):
    out = Path(arg("-aidlcOut"))
    out.mkdir(parents=True, exist_ok=True)
    if arg("-executeMethod").endswith("Android"):
        aab = out / "game.aab"
        with zipfile.ZipFile(aab, "w") as z:
            z.writestr("base/lib/arm64-v8a/libgame.so", elf(4096 if "build_4k" in mode else 16384))
            z.writestr("base/lib/armeabi-v7a/libold.so", b"\x7fELF\x01")
            z.writestr("base/manifest/AndroidManifest.xml", "<manifest/>")
        result = {"result": "Failed" if "build_fail" in mode else "Succeeded", "output": str(aab), "errors": ["Gradle build failed"] if "build_fail" in mode else []}
    else:
        xcode = out / "xcode"
        xcode.mkdir(exist_ok=True)
        (xcode / "Unity-iPhone.xcodeproj").mkdir(exist_ok=True)
        result = {"result": "Succeeded", "output": str(xcode), "errors": []}
    (out / "result.json").write_text(json.dumps(result))
else:
    if "compile_error" in mode:
        lines.append("Assets/Game/Score.cs(3,10): error CS1002: ; expected")
        lines.append("Scripts have compiler errors.")
        rc = 1
    if "compile_warning_new" in mode:
        lines.append("Assets/Game/Combo.cs(5,13): warning CS0168: The variable 'x' is declared but never used")
    if "compile_warning_old" in mode:
        lines.append("Assets/Game/Score.cs(3,9): warning CS0168: The variable 'y' is declared but never used")

lines.append("fake unity exit")
log.write_text("\n".join(lines) + "\n")
sys.exit(rc)
