"""Find the ticket commit that turned a batch branch red.

    python3 .agents/scripts/find_bad_ticket.py --cmd "npm test"
    python3 .agents/scripts/find_bad_ticket.py --base origin/main --setup "npm ci" --cmd "npm run typecheck" --cmd "npm test"

It walks the first-parent commits between the base and HEAD (one commit per closed ticket), checks HEAD fails
and the base passes, then binary-searches for the first commit whose commands fail. Every check runs in a
temporary git worktree, so your worktree, branch and uncommitted files are never touched. Commands run through
the shell, from the worktree root, in order; the first non-zero exit marks the commit bad.

Exit codes: 0 found the first bad commit, 1 error, 2 HEAD passes (nothing to find), 3 the base already fails.
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
TICKET = re.compile(r"\bT-[A-Z0-9]+(?:-\d+)?\b", re.IGNORECASE)


def git(*args: str, cwd: Path | None = None) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)
    if res.returncode != 0:
        raise SystemExit(f"ERROR: git {' '.join(args)} failed: {res.stderr.strip()}")
    return res.stdout


def default_base() -> str:
    for ref in ("origin/main", "main", "origin/master", "master"):
        if subprocess.run(["git", "rev-parse", "--verify", "-q", ref], capture_output=True).returncode == 0:
            return ref
    raise SystemExit("ERROR: no main or master branch found; pass --base.")


class Checker:
    def __init__(self, root: Path, setup: list[str], cmds: list[str], timeout_s: float, runs: int):
        self.tmp = Path(tempfile.mkdtemp(prefix="aidlc-bisect-"))
        self.dir = self.tmp / "wt"
        self.root = root
        self.setup, self.cmds, self.timeout_s, self.runs = setup, cmds, timeout_s, runs
        self.cache: dict[str, tuple[bool, str]] = {}
        git("worktree", "add", "-q", "--detach", str(self.dir), "HEAD", cwd=root)

    def run(self, command: str) -> tuple[int, str]:
        try:
            res = subprocess.run(command, shell=True, cwd=self.dir, capture_output=True, text=True, timeout=self.timeout_s)
        except subprocess.TimeoutExpired:
            return 124, f"$ {command}\nTimed out after {self.timeout_s / 60:g} min."
        tail = "\n".join((res.stdout + res.stderr).strip().splitlines()[-40:])
        return res.returncode, f"$ {command}\nexit {res.returncode}\n{tail}"

    def passes(self, commit: str) -> tuple[bool, str]:
        if commit in self.cache:
            return self.cache[commit]
        git("checkout", "-q", "--detach", "--force", commit, cwd=self.dir)
        git("clean", "-q", "-fdx", "-e", "node_modules", cwd=self.dir)
        for command in self.setup:
            code, out = self.run(command)
            if code != 0:
                raise SystemExit(f"ERROR: setup failed at {commit[:12]}; cannot tell whether this commit is good:\n{out}")
        result = (True, "")
        for _ in range(self.runs):
            for command in self.cmds:
                code, out = self.run(command)
                if code != 0:
                    result = (False, out)
                    break
            if not result[0]:
                break
        self.cache[commit] = result
        return result

    def close(self) -> None:
        subprocess.run(["git", "worktree", "remove", "--force", str(self.dir)], cwd=self.root, capture_output=True)
        shutil.rmtree(self.tmp, ignore_errors=True)
        subprocess.run(["git", "worktree", "prune"], cwd=self.root, capture_output=True)


def describe(commit: str) -> dict:
    subject = git("log", "-1", "--format=%s", commit).strip()
    body = git("log", "-1", "--format=%B", commit)
    tickets = sorted({t.upper() for t in TICKET.findall(body)})
    files = [f for f in git("diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--first-parent", commit).splitlines() if f]
    return {"commit": commit, "subject": subject, "tickets": tickets, "files": files}


def main() -> None:
    parser = argparse.ArgumentParser(description="Find the ticket commit that broke a batch branch")
    parser.add_argument("--cmd", action="append", required=True, help="Command that must pass (repeatable; run through the shell)")
    parser.add_argument("--setup", action="append", default=[], help="Command run before the checks at each commit, e.g. 'npm ci' (repeatable)")
    parser.add_argument("--base", default=None, help="Last known good ref (default: origin/main, main, origin/master or master)")
    parser.add_argument("--timeout-minutes", type=float, default=20, help="Per command (default 20)")
    parser.add_argument("--runs", type=int, default=1, help="Run the commands this many times per commit; any failure marks it bad (for flaky tests)")
    parser.add_argument("--json", action="store_true", help="Print the result as JSON")
    args = parser.parse_args()

    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    if top.returncode != 0:
        raise SystemExit("ERROR: run this inside the project's git repository.")
    root = Path(top.stdout.strip())
    base_ref = args.base or default_base()
    base = git("merge-base", base_ref, "HEAD", cwd=root).strip()
    commits = git("rev-list", "--first-parent", "--reverse", f"{base}..HEAD", cwd=root).split()
    if not commits:
        raise SystemExit(f"ERROR: HEAD has no commits after {base_ref}.")
    print(f"[Bisect] {len(commits)} commit(s) between {base_ref} ({base[:12]}) and HEAD.", file=sys.stderr)

    checker = Checker(root, args.setup, args.cmd, args.timeout_minutes * 60, max(1, args.runs))
    try:
        ok, head_out = checker.passes(commits[-1])
        print(f"[Bisect] HEAD {commits[-1][:12]}: {'pass' if ok else 'FAIL'}", file=sys.stderr)
        if ok:
            print("[Bisect] HEAD passes here, so there is nothing to find. If CI is red, the failure may depend on CI's "
                  "environment or be flaky; try --runs 3 or the exact CI commands.")
            sys.exit(2)
        ok, base_out = checker.passes(base)
        print(f"[Bisect] base {base[:12]}: {'pass' if ok else 'FAIL'}", file=sys.stderr)
        if not ok:
            print(f"[Bisect] The base already fails, so no ticket on this branch introduced it:\n{base_out}")
            sys.exit(3)
        lo, hi = -1, len(commits) - 1
        fail_out = head_out
        while hi - lo > 1:
            mid = (lo + hi) // 2
            ok, out = checker.passes(commits[mid])
            print(f"[Bisect] {commits[mid][:12]} {describe(commits[mid])['subject'][:60]}: {'pass' if ok else 'FAIL'}", file=sys.stderr)
            if ok:
                lo = mid
            else:
                hi, fail_out = mid, out
        found = describe(commits[hi])
        found["output"] = fail_out
        found["steps"] = len(checker.cache)
    finally:
        checker.close()

    if args.json:
        print(json.dumps(found, indent=2))
    else:
        tickets = ", ".join(found["tickets"]) or "no ticket id in the message"
        print(f"First bad commit: {found['commit'][:12]} {found['subject']} ({tickets})")
        print("Files: " + (", ".join(found["files"]) or "none"))
        print(f"Checked {found['steps']} commits. Failing output:\n{found['output']}")
    sys.exit(0)


if __name__ == "__main__":
    main()
