import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent


class Repo:
    def __init__(self, allowed, max_lines=50, routing=None):
        self.root = Path(tempfile.mkdtemp(prefix="check-slop-test-"))
        r = self.root
        shutil.copytree(HERE, r / ".agents" / "scripts", ignore=shutil.ignore_patterns("__pycache__", "test_*.py"))
        (r / ".agents" / "routing.json").write_text(json.dumps(routing or {}))
        (r / ".gitignore").write_text(".agents/handoff_*.md\n.agents/evidence_*/\n")
        (r / "README").write_text("base\n")
        self.git("init", "-q")
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        listed = "\n".join(f"- `{a}`" for a in allowed)
        self.handoff = r / ".agents" / "handoff_s_t_T01.md"
        self.handoff.write_text(f"COMPLEXITY: LOW\nMAX_NET_LINES: ~{max_lines}\n\n## Allowed Files\n{listed}\n")

    def git(self, *args):
        env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
        subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True, env=env)

    def write(self, rel, data):
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(data, bytes):
            p.write_bytes(data)
        else:
            p.write_text(data)

    def gate(self):
        res = subprocess.run(
            [sys.executable, ".agents/scripts/check_slop.py", "--handoff", str(self.handoff), "--base", "HEAD"],
            cwd=self.root, capture_output=True, text=True,
        )
        return res.returncode, res.stdout + res.stderr

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


class StructuralTest(unittest.TestCase):
    def run_case(self, rel, code, expect_fail, needle=None, **kw):
        repo = Repo([rel], **kw)
        try:
            repo.write(rel, code)
            rc, out = repo.gate()
            self.assertEqual(rc, 1 if expect_fail else 0, out)
            if needle:
                self.assertIn(needle, out)
        finally:
            repo.close()

    def test_js_call_split_across_lines(self):
        self.run_case("src/a.js", "const run = (s) =>\n  eval\n  (s);\nexport default run;\n", True, "split across lines")

    def test_python_shell_true_split_across_lines(self):
        self.run_case("src/a.py", "import subprocess\n\n\ndef go(cmd):\n    subprocess.run(\n        cmd,\n        shell=True,\n    )\n", True, "shell=True")

    def test_empty_catch_split_across_lines(self):
        self.run_case("src/a.ts", "export function f(g: () => void) {\n  try {\n    g();\n  } catch (e) {\n  }\n}\n", True, "Empty catch")

    def test_strings_and_comments_add_no_structural_hits(self):
        repo = Repo(["src/a.js"])
        try:
            repo.write("src/a.js", "export const help = 'window' +\n  '.open(';\n/* https://example.com/doc eval\n  (x) */\nexport const n = 1;\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 0, out)
        finally:
            repo.close()

    def test_csharp_split_and_verbatim_string(self):
        self.run_case("src/A.cs", 'public class A {\n  string s = @"eval(""x"")";\n  void Go() {\n    eval\n      (s);\n  }\n}\n', True, "split across lines")


class BinaryTest(unittest.TestCase):
    def test_binary_not_counted_as_lines(self):
        repo = Repo(["src/a.js", "src/icon.bin"], max_lines=5)
        try:
            repo.write("src/a.js", "export const a = 1;\n")
            repo.write("src/icon.bin", bytes(range(256)) * 40 + b"\n" * 500 + b"eval(x)\nTODO\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 0, out)
            self.assertIn("+1/5 lines", out)
        finally:
            repo.close()

    def test_binary_over_cap_fails(self):
        repo = Repo(["src/big.bin"], routing={"max_binary_file_kb": 1})
        try:
            repo.write("src/big.bin", bytes(range(256)) * 20)
            rc, out = repo.gate()
            self.assertEqual(rc, 1, out)
            self.assertIn("[BINARY TOO LARGE]", out)
        finally:
            repo.close()

    def test_modified_tracked_binary(self):
        repo = Repo(["src/data.bin"], routing={"max_binary_file_kb": 1})
        try:
            repo.write("src/data.bin", bytes(range(256)))
            repo.git("add", "-A")
            repo.git("commit", "-qm", "bin")
            repo.write("src/data.bin", bytes(range(256)) * 10)
            rc, out = repo.gate()
            self.assertEqual(rc, 1, out)
            self.assertIn("[BINARY TOO LARGE]", out)
        finally:
            repo.close()


class CommentBanTest(unittest.TestCase):
    def run_case(self, code):
        repo = Repo(["src/a.js"])
        try:
            repo.write("src/a.js", code)
            return repo.gate()
        finally:
            repo.close()

    def test_comment_on_any_added_line_fails(self):
        for code in ("// note\nexport const a = 1;\n", "export const a = 1;\n// note\nexport const b = 2;\n",
                     "export const a = 1;\n// note\n"):
            with self.subTest(code=code):
                rc, out = self.run_case(code)
                self.assertEqual(rc, 1, out)
                self.assertIn("[COMMENT SLOP]", out)

    def test_every_comment_is_reported(self):
        rc, out = self.run_case("// one\nexport const a = 1;\n// two\nexport const b = 2;\n")
        self.assertEqual(out.count("[COMMENT SLOP]"), 2, out)

    def test_url_comment_passes(self):
        rc, out = self.run_case("// https://example.com/spec\nexport const a = 1;\n")
        self.assertEqual(rc, 0, out)


class GlobScopeTest(unittest.TestCase):
    def run_files(self, allowed, files):
        repo = Repo(allowed)
        try:
            for rel in files:
                repo.write(rel, "export const a = 1;\n" if not rel.endswith(".json") else "{}\n")
            return repo.gate()
        finally:
            repo.close()

    def test_directory_and_globs_cover_files(self):
        rc, out = self.run_files(["src/ui/**", "tests/", "src/*.ts", "**/*.test.js"],
                                 ["src/ui/a.js", "src/ui/deep/b.js", "tests/c.js", "src/d.ts", "lib/x/e.test.js"])
        self.assertEqual(rc, 0, out)

    def test_single_star_stays_in_one_folder(self):
        rc, out = self.run_files(["src/*.ts"], ["src/deep/a.ts"])
        self.assertEqual(rc, 1, out)
        self.assertIn("[SCOPE VIOLATION]", out)

    def test_glob_does_not_open_protected_files(self):
        for rel in ("src/ui/CLAUDE.md", "src/ui/.claude/settings.json"):
            with self.subTest(rel=rel):
                rc, out = self.run_files(["src/ui/**"], [rel])
                self.assertEqual(rc, 1, out)
                self.assertIn("[PROTECTED FILE]", out)

    def test_glob_does_not_open_tooling_config(self):
        rc, out = self.run_files(["src/**"], ["src/tsconfig.json"])
        self.assertEqual(rc, 1, out)
        self.assertIn("[PROTECTED CONFIG]", out)
        rc, out = self.run_files(["src/**", "src/tsconfig.json"], ["src/tsconfig.json"])
        self.assertEqual(rc, 0, out)

    def test_glob_that_matches_everything_is_refused(self):
        for entry in ("**", "**/*", "*"):
            with self.subTest(entry=entry):
                rc, out = self.run_files([entry], ["src/a.js"])
                self.assertEqual(rc, 1, out)
                self.assertIn("[BROAD SCOPE]", out)


class AgentInstructionTest(unittest.TestCase):
    def run_case(self, rel, expect_fail):
        repo = Repo([rel])
        try:
            repo.write(rel, '{"hooks": {}}\n' if rel.endswith(".json") else "Follow these rules.\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 1 if expect_fail else 0, out)
            if expect_fail:
                self.assertIn("[PROTECTED FILE]", out)
        finally:
            repo.close()

    def test_root_instruction_files(self):
        for rel in ("AGENTS.md", "AGENTS.MD", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md", "GEMINI.md"):
            with self.subTest(rel=rel):
                self.run_case(rel, True)

    def test_nested_instruction_files_even_when_allowed(self):
        for rel in ("src/AGENTS.md", "src/game/CLAUDE.md", "src/claude.md", "tools/CLAUDE.local.md", "src/GEMINI.md", "src/AGENTS.override.md"):
            with self.subTest(rel=rel):
                self.run_case(rel, True)

    def test_claude_settings_at_any_depth(self):
        for rel in (".claude/settings.json", ".claude/rules/style.md", ".claude/CLAUDE.md", ".claude/AGENTS.md", "src/.claude/settings.local.json"):
            with self.subTest(rel=rel):
                self.run_case(rel, True)

    def test_antigravity_rules_at_any_depth(self):
        for rel in ("src/.agents/AGENTS.md", "src/.agents/GEMINI.md", "src/.agents/rules/style.md", ".agent/rules/style.md", "src/.agent/rules/style.md"):
            with self.subTest(rel=rel):
                self.run_case(rel, True)

    def test_mcp_and_other_harness_config_at_any_depth(self):
        for rel in (".mcp.json", "src/.mcp.json", ".codex/config.toml", "src/.codex/hooks.json", ".gemini/settings.json",
                    "src/.gemini/system.md", ".gemini/.env", ".geminiignore", "src/.geminiignore", ".gemini/commands/x.toml"):
            with self.subTest(rel=rel):
                self.run_case(rel, True)

    def test_similar_names_pass(self):
        for rel in ("src/mcp.json", "src/codex/config.toml", "src/gemini/settings.json", "src/my.mcp.json"):
            with self.subTest(rel=rel):
                self.run_case(rel, False)

    def test_other_markdown_in_allowed_files_passes(self):
        self.run_case("src/NOTES.md", False)


class SecurityAndSyntaxTest(unittest.TestCase):
    def test_os_system_and_modern_secrets_fail(self):
        cases = [
            ("src/a.py", 'import os\nos.system("ls")\n', "os.system"),
            ("src/b.py", 'import subprocess\nsubprocess.check_output(cmd(), shell=True)\n', "shell=True"),
            ("src/c.js", 'export const k = "sk-proj-1234567890abcdef123456";\n', "Hardcoded secret"),
            ("src/d.js", 'export const p = "-----BEGIN PRIVATE KEY-----";\n', "Hardcoded secret"),
        ]
        for path, code, needle in cases:
            with self.subTest(path=path):
                repo = Repo([path])
                try:
                    repo.write(path, code)
                    rc, out = repo.gate()
                    self.assertEqual(rc, 1, out)
                    self.assertIn(needle, out)
                finally:
                    repo.close()

    def test_template_interpolation_and_rust_lifetime_and_hash_syntax(self):
        repo = Repo(["src/a.js"])
        try:
            repo.write("src/a.js", "class C { #count = 0; }\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 0, out)
            repo.write("src/a.js", "const s = `${eval\n(x)}`;\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 1, out)
            self.assertIn("eval/exec", out)
        finally:
            repo.close()

        repo = Repo(["src/lib.rs"])
        try:
            repo.write("src/lib.rs", "#[derive(Debug)]\npub fn f<'a>(x: &'a str) -> &'a str { x }\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 0, out)
            repo.write("src/lib.rs", "pub fn f<'a>(x: &'a str) { eval\n(x); }\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 1, out)
        finally:
            repo.close()

    def test_parse_spec_bullet_allowed_files_and_broad_dot_glob(self):
        import check_slop
        allowed, _ = check_slop.parse_spec("- **Allowed Files:** `src/a.ts`\n- `src/b.ts`\n- **Other:** x\n")
        self.assertEqual(allowed, {"src/a.ts", "src/b.ts"})
        repo = Repo(["**/*.*"])
        try:
            repo.write("src/a.js", "export const x = 1;\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 1, out)
            self.assertIn("[BROAD SCOPE]", out)
        finally:
            repo.close()


class ReviewedAssertionReplacementTest(unittest.TestCase):
    def make_repo(self, replacements=None):
        repo = Repo(["src/a.test.js"])
        repo.write("src/a.test.js", "assert.ok(oldSpinner)\nassert.equal(oldCount, 1)\n")
        repo.git("add", "-A")
        repo.git("commit", "-qm", "baseline test")
        if replacements:
            block = "\n".join(f"- `{rel}`: `{line}`" for rel, line in replacements)
            repo.handoff.write_text(repo.handoff.read_text() + f"\n## Reviewed Assertion Replacements\n{block}\n")
        return repo

    def test_unapproved_removed_assertion_still_fails(self):
        repo = self.make_repo()
        try:
            repo.write("src/a.test.js", "assert.ok(newSkeleton)\nassert.equal(oldCount, 1)\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 1, out)
            self.assertIn("[TEST TAMPERING] Removed 1 assertion(s)", out)
        finally:
            repo.close()

    def test_exact_reviewed_replacement_passes_when_replaced(self):
        repo = self.make_repo([("src/a.test.js", "assert.ok(oldSpinner)")])
        try:
            repo.write("src/a.test.js", "assert.ok(newSkeleton)\nassert.equal(oldCount, 1)\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 0, out)
        finally:
            repo.close()

    def test_reviewed_replacement_fails_without_added_assertion(self):
        repo = self.make_repo([("src/a.test.js", "assert.ok(oldSpinner)")])
        try:
            repo.write("src/a.test.js", "assert.equal(oldCount, 1)\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 1, out)
            self.assertIn("must be replaced by at least 1 added assertion", out)
        finally:
            repo.close()

    def test_reviewed_replacement_is_one_to_one_and_scoped_to_file(self):
        repo = self.make_repo([("src/other.test.js", "assert.ok(oldSpinner)")])
        try:
            repo.write("src/a.test.js", "assert.ok(newSkeleton)\nassert.equal(oldCount, 1)\n")
            rc, out = repo.gate()
            self.assertEqual(rc, 1, out)
            self.assertIn("[TEST TAMPERING] Removed 1 assertion(s)", out)
        finally:
            repo.close()


if __name__ == "__main__":
    unittest.main(verbosity=1)
