import json
import os
import platform
import re
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

from unity_checks import finding

ERROR_RE = re.compile(r"error CS\d+|Scripts have compiler errors|error: .*\.cs", re.IGNORECASE)
WARNING_RE = re.compile(r"^(?P<file>[^\n(]+?\.cs)\((?P<line>\d+),\d+\): warning (?P<code>[A-Z]+\d+): (?P<msg>.*)$", re.MULTILINE)
SCAN_METHOD = "Aidlc.Gate.GateScan.Run"
BUILD_METHODS = {"android": ("Android", "Aidlc.Gate.GateBuild.Android"), "ios": ("iOS", "Aidlc.Gate.GateBuild.IOS")}


def editor_candidates(version):
    if os.environ.get("UNITY_EDITOR"):
        return [Path(os.environ["UNITY_EDITOR"])]
    system = platform.system()
    if system == "Darwin":
        return [Path(f"/Applications/Unity/Hub/Editor/{version}/Unity.app/Contents/MacOS/Unity")]
    if system == "Windows":
        return [Path(f"C:/Program Files/Unity/Hub/Editor/{version}/Editor/Unity.exe")]
    return [Path.home() / f"Unity/Hub/Editor/{version}/Editor/Unity"]


def find_editor(version):
    for c in editor_candidates(version):
        if c.exists():
            return c
    return None


def run_unity(editor, project, args, log, timeout):
    cmd = [str(editor), "-batchmode", "-nographics", *(["-projectPath", str(project)] if project else []), "-logFile", str(log), *args]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        rc = res.returncode
    except subprocess.TimeoutExpired:
        rc = None
    text = Path(log).read_text("utf-8", errors="ignore") if Path(log).exists() else ""
    return rc, text


def compile_step(editor, project, work, timeout, added_by_file):
    out = []
    rc, log = run_unity(editor, project, ["-quit"], work / "compile.log", timeout)
    if rc is None:
        return [finding("FAIL", "U5", f"Unity did not finish compiling within {timeout // 60} min")]
    errors = [ln.strip() for ln in log.splitlines() if ERROR_RE.search(ln)]
    if errors:
        for e in errors[:10]:
            out.append(finding("FAIL", "U5", e[:300]))
    elif rc != 0:
        out.append(finding("FAIL", "U5", f"Unity exited with code {rc} while compiling; see {work / 'compile.log'}"))
    seen = set()
    for m in WARNING_RE.finditer(log):
        f = m.group("file").strip().replace("\\", "/")
        key = (f, m.group("line"), m.group("code"))
        if key in seen:
            continue
        seen.add(key)
        if int(m.group("line")) in added_by_file.get(f, set()):
            out.append(finding("FAIL", "U5", f"{f}:{m.group('line')} new warning {m.group('code')}: {m.group('msg')[:200]}"))
    return out


def parse_results(xml_path):
    root = ET.parse(xml_path).getroot()
    run = root if root.tag == "test-run" else root.find(".//test-run")
    if run is None:
        raise ValueError("no <test-run> element")
    counts = {k: int(run.get(k, "0")) for k in ("total", "passed", "failed", "inconclusive", "skipped")}
    failed = []
    skipped = []
    for case in run.iter("test-case"):
        result = case.get("result", "")
        name = case.get("fullname") or case.get("name", "?")
        if result == "Failed":
            msg = case.find("./failure/message")
            failed.append(f"{name}: {(msg.text or '').strip()[:200] if msg is not None else ''}")
        elif result in ("Skipped", "Inconclusive", "Ignored"):
            skipped.append(f"{name} ({result})")
    return counts, failed, skipped


def tests_step(editor, project, work, timeout, test_platform):
    xml_path = work / f"tests-{test_platform}.xml"
    if xml_path.exists():
        xml_path.unlink()
    rc, _ = run_unity(editor, project, ["-runTests", "-testPlatform", test_platform, "-testResults", str(xml_path)], work / f"tests-{test_platform}.log", timeout)
    if rc is None:
        return [finding("FAIL", "U6", f"{test_platform} tests did not finish within {timeout // 60} min")]
    if not xml_path.exists():
        return [finding("FAIL", "U6", f"{test_platform} tests wrote no results (exit code {rc}); see {work / f'tests-{test_platform}.log'}")]
    try:
        counts, failed, skipped = parse_results(xml_path)
    except (ET.ParseError, ValueError) as err:
        return [finding("FAIL", "U6", f"cannot read {xml_path.name}: {err}")]
    out = []
    if counts["total"] == 0:
        out.append(finding("FAIL", "U6", f"no {test_platform} tests ran"))
    for f in failed[:20]:
        out.append(finding("FAIL", "U6", f"{test_platform} test failed: {f}"))
    if counts["failed"] and not failed:
        out.append(finding("FAIL", "U6", f"{counts['failed']} {test_platform} tests failed"))
    for s in skipped[:20]:
        out.append(finding("FAIL", "U6", f"{test_platform} test not run: {s}"))
    if (counts["skipped"] or counts["inconclusive"]) and not skipped:
        out.append(finding("FAIL", "U6", f"{test_platform} had {counts['skipped']} skipped and {counts['inconclusive']} inconclusive tests"))
    if counts["total"] > 0 and counts["passed"] != counts["total"] and not out:
        out.append(finding("FAIL", "U6", f"{test_platform}: only {counts['passed']}/{counts['total']} tests passed"))
    if not out:
        out.append(finding("INFO", "U6", f"{test_platform}: {counts['passed']}/{counts['total']} tests passed"))
    return out


def scan_step(editor, project, work, timeout):
    report = work / "scan.json"
    if report.exists():
        report.unlink()
    rc, _ = run_unity(editor, project, ["-quit", "-executeMethod", SCAN_METHOD, "-aidlcOut", str(report)], work / "scan.log", timeout)
    if rc is None:
        return [finding("FAIL", "U12", "the scene and prefab scan did not finish in time")]
    if not report.exists():
        return [finding("FAIL", "U12", f"the scene and prefab scan wrote no report (exit code {rc}); is Packages/com.aidlc.gate installed?")]
    try:
        data = json.loads(report.read_text("utf-8"))
    except ValueError as err:
        return [finding("FAIL", "U12", f"cannot read scan report {report.name}: {err}")]
    out = [finding("FAIL", "U12", f"{p.get('kind')}: {p.get('path')} {p.get('detail', '')}".strip()) for p in data.get("problems", [])]
    if not out:
        out.append(finding("INFO", "U12", f"scanned {data.get('scenes', 0)} scenes and {data.get('prefabs', 0)} prefabs"))
    return out


def build_step(editor, project, work, timeout, target):
    from elf16k import check_bundle

    build_target, method = BUILD_METHODS[target]
    out_dir = work / f"build-{target}"
    result_file = out_dir / "result.json"
    if result_file.exists():
        result_file.unlink()
    rule = "U10" if target == "android" else "U11"
    rc, _ = run_unity(editor, project, ["-quit", "-buildTarget", build_target, "-executeMethod", method, "-aidlcOut", str(out_dir)], work / f"build-{target}.log", timeout)
    if rc is None:
        return [finding("FAIL", rule, f"{target} build did not finish in time")]
    if not result_file.exists():
        return [finding("FAIL", rule, f"{target} build wrote no result (exit code {rc}); see {work / f'build-{target}.log'}")]
    try:
        data = json.loads(result_file.read_text("utf-8"))
    except ValueError as err:
        return [finding("FAIL", rule, f"cannot read {target} build result {result_file.name}: {err}")]
    out = []
    if data.get("result") != "Succeeded":
        out.append(finding("FAIL", rule, f"{target} build {data.get('result', 'failed')}"))
        for e in data.get("errors", [])[:10]:
            out.append(finding("FAIL", rule, e[:300]))
        return out
    output = Path(data.get("output", ""))
    if target == "android":
        if output.suffix != ".aab" or not output.exists():
            return [finding("FAIL", rule, f"Android build did not produce an .aab ({output})")]
        size_mb = output.stat().st_size / (1024 * 1024)
        checked, problems = check_bundle(output)
        out += [finding("FAIL", rule, f"16 KB page size: {p}") for p in problems]
        if checked == 0:
            out.append(finding("FAIL", rule, "no 64-bit native libraries found in the .aab"))
        out.append(finding("WARN" if size_mb > 150 else "INFO", "U14", f".aab is {size_mb:.1f} MB"))
    elif not output.exists() or not (output / "Unity-iPhone.xcodeproj").exists():
        out.append(finding("FAIL", rule, f"iOS build did not export an Xcode project ({output})"))
    else:
        out.append(finding("INFO", rule, f"Xcode project exported to {output}; archive with Xcode 26 and upload by hand"))
    return out
