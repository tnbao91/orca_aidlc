"""Tests for the CI Python typecheck step (.github/scripts/py-typecheck.sh).

Run from the repo root: python3 .agents/scripts/test_py_typecheck.py
A fake `mypy` and `pyright` on PATH record how they were called; nothing is installed.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
SCRIPT = Path(__file__).resolve().parents[2] / ".github" / "scripts" / "py-typecheck.sh"
FAKE_TOOL = """#!/usr/bin/env bash
echo "$(basename "$0") $*" >> "$FAKE_LOG"
exit "${FAKE_EXIT:-0}"
"""


class PyTypecheckTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="py-typecheck-test-"))
        self.proj = self.root / "proj"
        self.proj.mkdir()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for tool in ("mypy", "pyright"):
            path = self.bin / tool
            path.write_text(FAKE_TOOL)
            path.chmod(0o755)
        self.log = self.root / "calls.log"

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def run_script(self, *args, **env):
        full = dict(os.environ, PATH=f"{self.bin}{os.pathsep}{os.environ['PATH']}", FAKE_LOG=str(self.log), **env)
        return subprocess.run(["bash", str(SCRIPT), *args], cwd=self.proj, capture_output=True, text=True, env=full)

    def write(self, name, text):
        (self.proj / name).write_text(text)

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def test_detect(self):
        cases = [
            ({}, "none"),
            ({"pyproject.toml": "[project]\nname = 'a'\n[tool.ruff]\nfiles = 1\n"}, "none"),
            ({"pyproject.toml": "[tool.mypy]\nstrict = true\n"}, "mypy"),
            ({"mypy.ini": "[mypy]\nstrict = True\n"}, "mypy"),
            ({"setup.cfg": "[metadata]\nname = a\n[mypy]\nstrict = True\n"}, "mypy"),
            ({"pyrightconfig.json": "{}"}, "pyright"),
            ({"pyproject.toml": "[tool.pyright]\ntypeCheckingMode = 'strict'\n"}, "pyright"),
        ]
        for files, tool in cases:
            with self.subTest(files=files):
                for f in list(self.proj.iterdir()):
                    f.unlink()
                for name, text in files.items():
                    self.write(name, text)
                res = self.run_script("--detect")
                self.assertEqual(res.stdout.strip(), tool, res.stderr)

    def test_no_config_warns_and_passes(self):
        self.write("pyproject.toml", "[project]\nname = 'a'\n")
        res = self.run_script()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("::warning::No Python typecheck is configured", res.stdout)
        self.assertEqual(self.calls(), [])

    def test_mypy_uses_files_from_its_own_section_only(self):
        self.write("pyproject.toml", "[tool.mypy]\nstrict = true\n[tool.other]\nfiles = ['x']\n")
        self.assertEqual(self.run_script().returncode, 0)
        self.write("pyproject.toml", "[tool.mypy]\nstrict = true\nfiles = ['src']\n")
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.calls(), ["mypy .", "mypy "])

    def test_pyright_and_failure_fails_the_step(self):
        self.write("pyrightconfig.json", "{}")
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.calls(), ["pyright "])
        res = self.run_script(FAKE_EXIT="1")
        self.assertNotEqual(res.returncode, 0)


if __name__ == "__main__":
    unittest.main(verbosity=1)
