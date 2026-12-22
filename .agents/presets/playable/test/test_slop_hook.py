import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
REPO = Path(__file__).resolve().parents[4]

def git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True)

def gate(cwd, handoff):
    return subprocess.run(
        [sys.executable, ".agents/scripts/check_slop.py", "--handoff", handoff, "--base", "HEAD"],
        cwd=cwd, capture_output=True, text=True,
    )

def main():
    tmp = Path(tempfile.mkdtemp(prefix="slop-hook-"))
    try:
        (tmp / ".agents/presets/playable").mkdir(parents=True)
        shutil.copytree(REPO / ".agents/scripts", tmp / ".agents/scripts", ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copy(REPO / ".agents/presets/playable/slop_rules.json", tmp / ".agents/presets/playable/slop_rules.json")
        (tmp / ".gitignore").write_text(".agents/handoff_*.md\n")
        (tmp / "playable/src").mkdir(parents=True)
        (tmp / "playable/playable.json").write_text("{}\n")
        git(tmp, "init", "-q")
        git(tmp, "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A")
        git(tmp, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base")
        handoff = ".agents/handoff_s_test_T01.md"
        (tmp / handoff).write_text(
            "PRESET: playable\nRENDER: CANVAS2D\nNETWORKS: meta\nOPTIONAL: endcard\nMAX_NET_LINES: ~100\n\n"
            "## Allowed Files\n- `playable/src/main.js`\n"
        )
        main_js = tmp / "playable/src/main.js"

        main_js.write_text("import bridge from 'playable:bridge';\nbridge.onStart(() => bridge.progress());\n")
        res = gate(tmp, handoff)
        assert res.returncode == 0, f"clean code should pass:\n{res.stdout}{res.stderr}"

        main_js.write_text("import bridge from 'playable:bridge';\nwindow.open('https://example.com');\n")
        res = gate(tmp, handoff)
        assert res.returncode == 1 and "[PRESET PLAYABLE]" in res.stderr and "R7" in res.stderr, res.stderr

        main_js.write_text("import bridge from 'playable:bridge';\nmraid.open('x');\n")
        res = gate(tmp, handoff)
        assert res.returncode == 1 and "network APIs belong" in res.stderr, res.stderr

        main_js.write_text("import bridge from 'playable:bridge';\nbridge.onStart(() => bridge.progress());\n")
        (tmp / "playable/playable.json").write_text('{"storeUrls": {}}\n')
        res = gate(tmp, handoff)
        assert res.returncode == 1 and "[PROTECTED CONFIG]" in res.stderr and "playable.json" in res.stderr, res.stderr
        (tmp / "playable/playable.json").write_text("{}\n")

        (tmp / handoff).write_text((tmp / handoff).read_text().replace("PRESET: playable", "PRESET: nosuch"))
        res = gate(tmp, handoff)
        assert res.returncode == 1 and "[UNKNOWN PRESET]" in res.stderr, res.stderr
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print("check_slop preset hook: ok")

if __name__ == "__main__":
    main()
