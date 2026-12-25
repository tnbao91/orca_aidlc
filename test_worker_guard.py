import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent

FIXTURE = r'''
from functools import partial
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from unittest.mock import patch

sys.path.insert(0, '.agents/scripts')
import dispatch

scenario, mode, *session = sys.argv[1:]
slot = session[0] if session else ''
handoff = Path(f'.agents/handoff_s_{slot or "abcdef"}_T-01.md')
sys.argv = ['dispatch.py', '--role', 'implement', '--handoff', str(handoff)]
if scenario == 'cleanup':
    sys.argv[1:3] = ['--cleanup']
elif scenario == 'abbreviated':
    sys.argv[1:3] = ['--ro=implement']
starts = 0
polls = 0
released = False
now = 0
output = 'You have hit your usage limit. Select an option to continue.'
if scenario in {'ordinary', 'stopped'}:
    output = 'test_login_error: expected codex login hints and HTTP 429 from the fixture'
if scenario == 'screen-auth':
    output = '■ API key expired'
if scenario in {'quiet-test-output', 'stopped-test-output'}:
    output = 'API key expired: expected error from test fixture'
if scenario == 'stopped-quota':
    output = 'HTTP 429: expected error from test fixture'

def advance(seconds):
    global now
    now += seconds

def reply(argv, result, code=0, ok=True):
    return subprocess.CompletedProcess(argv, code, json.dumps({'ok': ok, 'result': result}), '')

def orca(argv, timeout=None):
    global starts, polls, released
    if argv[1:3] == ['account', 'list']:
        return reply(argv, {'accounts': []})
    if argv[1:3] == ['worktree', 'list']:
        return reply(argv, {'worktrees': [{'path': str(Path.cwd()), 'hostId': 'local'}]})
    action = argv[2]
    if action == 'worker-start':
        starts += 1
        print(f'event start {starts}')
        if mode != 'baseline':
            assert argv[argv.index('--worktree') + 1] == f'path:{Path.cwd()}'
            assert 'git rev-parse --show-toplevel' in argv[argv.index('--spec') + 1]
        if scenario == 'missing':
            return reply(argv, {})
        if scenario == 'failed-missing':
            return reply(argv, {'error': 'HTTP 429: usage limit reached'}, 1, False)
        if scenario == 'delayed':
            advance(65)
        if scenario == 'uncertain-start':
            return reply(argv, {'dispatchId': 'ctx_worker1', 'state': 'outcome_unknown', 'terminal': 'term_worker1'}, 1)
        if starts == 1 and scenario == 'start-quota':
            return reply(argv, {'dispatchId': 'ctx_worker1', 'state': 'failed', 'terminal': 'term_worker1',
                                'failureKind': 'usageLimitReached', 'lastError': output}, 1)
        return reply(argv, {'dispatchId': f'ctx_{slot}worker{starts}', 'state': 'ready', 'terminal': f'term_{slot}worker{starts}'})
    worker = f'ctx_{slot}worker{starts}'
    terminal = f'term_{slot}worker{starts}'
    if '--dispatch' in argv:
        assert worker == argv[argv.index('--dispatch') + 1]
    if action == 'check':
        assert '--peek' in argv
        polls += 1
        advance(int(argv[argv.index('--timeout-ms') + 1]) / 1000)
        if scenario in {'idle', 'timeout', 'signal'}:
            return reply(argv, {'messages': []})
        if starts == 1 and scenario in {'fatal-quota-text', 'fatal-auth-text'}:
            error = ('test expected HTTP 429 but received 200' if scenario == 'fatal-quota-text'
                     else 'API key expired: expected error from test fixture')
            return reply(argv, {'messages': [{'type': 'escalation', 'payload': {
                'dispatchId': worker, 'stopReason': 'errored', 'error': error}}]})
        if starts == 1 and (scenario.startswith('quota') or scenario in {'auth', 'auth-kept', 'done-with-escalation'}):
            message = {'type': 'escalation', 'subject': 'Worker hit its usage limit',
                       'payload': {'dispatchId': worker, 'stopReason': 'errored',
                                   'failureKind': 'usageLimitReached', 'error': output}}
            if scenario.startswith('auth'):
                message['payload'].update(failureKind='notSignedIn', error='Please run /login')
            if scenario == 'quota-kind':
                message['payload'] = {'dispatchId': worker, 'failureKind': 'usageLimitReached'}
            messages = [message]
            if scenario == 'done-with-escalation':
                messages.append({'type': 'worker_done', 'payload': {'dispatchId': worker}})
            return reply(argv, {'messages': messages})
        if starts == 1 and polls < 10 and scenario in {
            'healthy', 'question', 'ordinary', 'other-mail', 'other-show', 'unknown', 'screen-auth', 'stopped',
            'stopped-quota', 'stopped-test-output', 'progress', 'stale-screen', 'changing-screen', 'nonfatal-mail',
            'quiet-test-output',
        }:
            messages = []
            if scenario == 'nonfatal-mail':
                messages.append({'type': 'escalation', 'payload': {'dispatchId': worker,
                                 'error': 'test expected HTTP 429 but received 200'}})
            if scenario in {'question', 'other-mail'}:
                messages.append({'type': 'escalation', 'subject': f'Worker {worker} needs input',
                                 'payload': {'dispatchId': worker if scenario == 'question' else 'ctx_unrelated',
                                             'stopReason': 'needs-input' if scenario == 'question' else 'errored',
                                             'error': 'usage limit reached'}})
            return reply(argv, {'messages': messages})
        Path('change.py').write_text('finished = True\n')
        with handoff.open('a') as report:
            report.write('\n## IMPLEMENTATION REPORT\nFixture completed.\n')
        return reply(argv, {'messages': [{'type': 'worker_done', 'payload': {'dispatchId': worker}}]})
    if action == 'worker-show':
        if '--full' not in argv:
            return reply(argv, {'dispatchId': 'ctx_unrelated' if scenario == 'other-show' else worker,
                                'state': 'errored' if scenario in {'other-show', 'stopped', 'stopped-quota', 'stopped-test-output'} else 'ready'})
        gone = scenario in {'quota-released', 'stopped', 'stopped-quota', 'stopped-test-output'} or released
        settled = gone or scenario in {'quota-release', 'quota-release-pending', 'start-quota'}
        show = {'dispatch': {'id': worker, 'status': 'failed' if settled else 'dispatched', 'assigneeHandle': terminal},
                'worker': {'dispatchId': worker, 'state': 'failed' if settled else 'ready', 'agentTerminalHandle': terminal},
                'terminalResource': {'ownershipState': 'owned', 'releaseState': 'released' if gone else 'not_requested',
                                     'retainedReason': None, 'terminalHandle': terminal,
                                     'originDispatchId': worker, 'ownerDispatchId': worker},
                'terminal': None if gone else {'handle': terminal, 'orphaned': False},
                'observation': {'status': 'missing' if gone else 'live', 'exactWorker': True}, 'autoReleaseAt': None}
        if scenario in {'quota-kept', 'auth-kept'}:
            show['terminalResource']['retainedReason'] = 'user_kept_open'
        elif scenario == 'quota-reused':
            show['terminalResource']['originDispatchId'] = 'ctx_unrelated'
        elif scenario == 'quota-other-id':
            show['dispatch']['id'] = 'ctx_unrelated'
        elif scenario == 'quota-other-terminal':
            show['terminal']['handle'] = 'term_unrelated'
        elif scenario == 'quota-no-retention':
            del show['terminalResource']['retainedReason']
        elif scenario in {'question', 'uncertain-start'}:
            show['observation']['agentWait'] = {'kind': 'approval'}
        elif scenario == 'unknown':
            show['observation'].update(status='unverifiable', exactWorker=False)
        return reply(argv, show)
    if action == 'worker-read':
        if scenario == 'signal':
            os.kill(os.getpid(), signal.SIGTERM)
        tail = output
        if scenario == 'progress':
            tail = ['API key expired: expected error from test fixture', 'test passed', f'progress {polls}']
        if scenario == 'stale-screen':
            tail = ['■ API key expired', 'test passed']
        if scenario == 'changing-screen':
            tail = [f'progress {polls}', '■ API key expired']
        return reply(argv, {'dispatchId': worker, 'source': 'terminal', 'terminal': {'tail': tail}})
    if action == 'worker-stop':
        print(f'event stop {starts}')
        if scenario in {'quota-stop-unknown', 'quota-recheck'}:
            released = scenario == 'quota-recheck'
            return reply(argv, {'dispatchId': worker, 'state': 'stop_unknown'}, 1)
        if scenario in {'quota-wrong-stop', 'quota-wrong-stop-terminal'}:
            released = True
            wrong_id = 'ctx_unrelated' if scenario == 'quota-wrong-stop' else worker
            wrong_terminal = 'term_unrelated' if scenario == 'quota-wrong-stop-terminal' else terminal
            return reply(argv, {'dispatchId': wrong_id, 'state': 'stopped',
                                'processAction': 'closed_agent_terminal', 'close': {'handle': wrong_terminal, 'ptyKilled': True}})
        released = True
        return reply(argv, {'dispatchId': worker, 'state': 'stopped', 'alreadySettled': False,
                            'processAction': 'closed_agent_terminal', 'close': {'handle': terminal, 'ptyKilled': True}})
    if action == 'worker-release':
        print(f'event release {starts}')
        state = 'release_pending' if scenario == 'quota-release-pending' else 'already_released'
        return reply(argv, {'dispatchId': worker, 'state': state, 'processAction': 'none'})
    raise AssertionError(argv[:3])

subprocess_run = subprocess.run
load_routing = dispatch.load_routing

def routing():
    config = load_routing()
    if scenario == 'idle':
        config['worker_idle_minutes'] = 0.5
    if scenario == 'timeout':
        config['worker_timeout_minutes'] = 0.5
    return config

def run(argv, *args, **kwargs):
    if argv[:3] == ['orca', 'worktree', 'list']:
        assert scenario != 'cleanup'
        return orca(argv)
    return subprocess_run(argv, *args, **kwargs)

with patch.object(dispatch.orca_record, 'run', orca), patch.object(time, 'monotonic', lambda: now), \
        patch.object(time, 'sleep', advance), patch.object(subprocess, 'run', run), \
        patch.object(dispatch, 'load_routing', routing), \
        patch.object(dispatch.worker_health, 'WorkerWatch', partial(dispatch.worker_health.WorkerWatch, clock=lambda: now)):
    if mode == 'scheduler':
        from scheduler_core import run_dispatch
        sys.exit(run_dispatch(Path.cwd(), Path('.git/fixture-receipt.json'), sys.argv[1:]))
    if mode == 'guarded':
        import worker_guard
        worker_guard.main()
    else:
        dispatch.main()
'''


class WorkerGuardTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="worker guard ")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        shutil.copytree(ROOT / ".agents/scripts", self.root / ".agents/scripts",
                        ignore=shutil.ignore_patterns("__pycache__", "test_*.py"))
        shutil.copytree(ROOT / ".orca", self.root / ".orca")
        routing = json.loads((ROOT / ".agents/routing.json").read_text())
        routing.update(orca_usage=False, auth_settle_seconds=30, spec_review={}, catalog=[
            {"agent": "opus", "provider": "anthropic", "tier": 2},
            {"agent": "sol", "provider": "openai", "tier": 2},
        ])
        (self.root / ".agents/routing.json").write_text(json.dumps(routing))
        self.handoff = self.root / ".agents/handoff_s_abcdef_T-01.md"
        self.handoff.write_text("# Fixture\nCOMPLEXITY: HIGH\n\n## Allowed Files\n- `change.py`\n"
                                "\n## Verification\nVERIFY_CMD: git diff --check\n")
        (self.root / ".gitignore").write_text(".agents/handoff_*.md\n__pycache__/\n")
        (self.root / "fixture.py").write_text(FIXTURE)
        for name in ("scheduler_core.py", "worker_guard.py"):
            shutil.copyfile(ROOT / name, self.root / name)
        self.git("init", "-q", "-b", "fixture")
        self.git("add", ".")
        self.git("add", "-f", "--", ".orca/config.json")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Fixture")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)

    def run_scenario(self, scenario, mode="guarded"):
        return subprocess.run([sys.executable, "fixture.py", scenario, mode], cwd=self.root, text=True,
                              capture_output=True, timeout=20)

    def expect(self, scenario, code, actions, mode="guarded"):
        result = self.run_scenario(scenario, mode)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        events = [line for line in result.stdout.splitlines() if line.startswith("event ")]
        self.assertEqual(events, [f"event {action}" for action in actions], result.stdout + result.stderr)
        return result

    def test_quota_stops_owned_worker_before_starting_next_provider(self):
        result = self.expect("quota", 0, ["start 1", "stop 1", "start 2"])
        self.assertIn("ctx_worker1: worker-stop confirmed", result.stdout)
        self.assertNotIn("after 60s", result.stdout)

    def test_scheduler_applies_the_same_guard(self):
        self.expect("quota", 0, ["start 1", "stop 1", "start 2"], mode="scheduler")
        self.assertEqual(json.loads((self.root / ".git/fixture-receipt.json").read_text()), {"code": 0})

    def test_structured_quota_alone_still_triggers_immediate_fallback(self):
        result = self.expect("quota-kind", 0, ["start 1", "stop 1", "start 2"])
        self.assertNotIn("after 60s", result.stdout)
        usage = json.loads((self.root / ".git/aidlc-state/usage.json").read_text())
        self.assertIn("quota_until", usage["providers"]["anthropic"])

    def test_auth_fallback_does_not_stop_twice(self):
        result = self.expect("auth", 0, ["start 1", "stop 1", "start 2"])
        self.assertNotIn("after 60s", result.stdout)
        usage = json.loads((self.root / ".git/aidlc-state/usage.json").read_text())
        self.assertIn("auth_until", usage["providers"]["anthropic"])

    def test_unconfirmed_screen_auth_allows_completion(self):
        self.expect("screen-auth", 0, ["start 1"])

    def test_quiet_test_output_with_credential_words_allows_completion(self):
        result = self.expect("quiet-test-output", 0, ["start 1"])
        self.assertIn("ctx_worker1 after 60s: working", result.stdout)

    def test_old_auth_error_does_not_stop_progress(self):
        self.expect("progress", 0, ["start 1"])

    def test_auth_error_followed_by_success_is_stale_even_when_quiet(self):
        self.expect("stale-screen", 0, ["start 1"])

    def test_changing_output_resets_auth_settle_period(self):
        self.expect("changing-screen", 0, ["start 1"])

    def test_nonfatal_escalation_mentioning_http_429_allows_completion(self):
        self.expect("nonfatal-mail", 0, ["start 1"])

    def assert_generic_fatal_stop(self, scenario):
        result = self.expect(scenario, 1, ["start 1", "stop 1"])
        self.assertIn("Orca reports the worker stopped (escalation errored)", result.stderr)
        usage = json.loads((self.root / ".git/aidlc-state/usage.json").read_text())
        self.assertNotIn("quota_until", usage["providers"]["anthropic"])
        self.assertNotIn("auth_until", usage["providers"]["anthropic"])

    def test_fatal_escalation_with_http_429_test_text_does_not_trigger_fallback(self):
        self.assert_generic_fatal_stop("fatal-quota-text")

    def test_fatal_escalation_with_expired_key_test_text_does_not_trigger_fallback(self):
        self.assert_generic_fatal_stop("fatal-auth-text")

    def test_unconfirmed_auth_stop_blocks_fallback(self):
        result = self.expect("auth-kept", 1, ["start 1"])
        self.assertIn("the terminal is kept open", result.stderr)

    def test_unknown_stop_fails_closed(self):
        result = self.expect("quota-stop-unknown", 1, ["start 1", "stop 1"])
        self.assertIn("stop did not confirm cleanup", result.stderr)

    def test_wrong_stop_identity_fails_closed(self):
        for scenario in ("quota-wrong-stop", "quota-wrong-stop-terminal"):
            with self.subTest(scenario=scenario):
                self.expect(scenario, 1, ["start 1", "stop 1"])

    def test_unknown_stop_with_exact_release_evidence_can_fall_back(self):
        self.expect("quota-recheck", 0, ["start 1", "stop 1", "start 2"])

    def test_releases_settled_worker_once(self):
        self.expect("quota-release", 0, ["start 1", "release 1", "start 2"])

    def test_pending_release_fails_closed(self):
        self.expect("quota-release-pending", 1, ["start 1", "release 1"])

    def test_already_released_worker_needs_no_cleanup(self):
        self.expect("quota-released", 0, ["start 1", "start 2"])

    def test_orca_reported_stop_does_not_retry_based_on_read_output(self):
        self.expect("stopped", 1, ["start 1"])

    def test_orca_reported_stop_does_not_infer_credentials_from_test_output(self):
        self.expect("stopped-test-output", 1, ["start 1"])

    def test_orca_reported_stop_does_not_infer_quota_from_test_output(self):
        result = self.expect("stopped-quota", 1, ["start 1"])
        self.assertIn("Orca reports the worker stopped", result.stderr)
        usage = json.loads((self.root / ".git/aidlc-state/usage.json").read_text())
        self.assertNotIn("quota_until", usage["providers"]["anthropic"])

    def test_done_without_report_takes_precedence_over_escalation(self):
        self.expect("done-with-escalation", 1, ["start 1"])

    def test_protected_or_mismatched_terminal_never_receives_cleanup(self):
        for scenario in ("quota-kept", "quota-reused", "quota-other-id", "quota-other-terminal", "quota-no-retention"):
            with self.subTest(scenario=scenario):
                result = self.expect(scenario, 1, ["start 1"])
                self.assertIn("worker-show --dispatch ctx_worker1 --full --json", result.stderr)

    def test_missing_start_receipts_do_not_route_or_stop(self):
        for scenario in ("missing", "failed-missing"):
            with self.subTest(scenario=scenario):
                result = self.expect(scenario, 1, ["start 1"])
                self.assertIn("Worker start could not be confirmed", result.stderr)

    def test_slow_start_only_emits_diagnostic(self):
        result = self.expect("delayed", 0, ["start 1"])
        self.assertIn("ctx_worker1: worker-start took 65s", result.stdout)

    def test_failed_start_releases_before_fallback(self):
        self.expect("start-quota", 0, ["start 1", "release 1", "start 2"])

    def test_uncertain_start_leaves_waiting_worker_alone_and_does_not_fall_back(self):
        result = self.expect("uncertain-start", 1, ["start 1"])
        self.assertIn("worker-show --dispatch ctx_worker1 --full --json", result.stderr)

    def test_normal_idle_timeout_and_signal_use_exact_owned_stop(self):
        for scenario, code in (("idle", 1), ("timeout", 1), ("signal", 143)):
            with self.subTest(scenario=scenario):
                self.expect(scenario, code, ["start 1", "stop 1"])

    def test_cleanup_and_abbreviated_role_keep_native_parser_behavior(self):
        self.expect("cleanup", 0, [])
        self.expect("abbreviated", 0, ["start 1"])

    def test_simultaneous_sessions_touch_only_their_own_dispatch(self):
        with tempfile.TemporaryDirectory(prefix="guard parallel ") as directory:
            second = Path(directory).resolve() / "checkout"
            self.git("worktree", "add", "-qb", "parallel", str(second))
            shutil.copyfile(self.handoff, second / ".agents/handoff_s_123def_T-01.md")
            first_cmd = [sys.executable, "fixture.py", "quota", "guarded"]
            with subprocess.Popen(first_cmd, cwd=self.root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as first:
                other = subprocess.run([*first_cmd, "123def"], cwd=second, capture_output=True, text=True, timeout=20)
                stdout, stderr = first.communicate(timeout=20)
            self.assertEqual(first.returncode, 0, stdout + stderr)
            self.assertEqual(other.returncode, 0, other.stdout + other.stderr)
            self.assertIn("ctx_worker1: worker-stop confirmed", stdout)
            self.assertIn("ctx_123defworker1: worker-stop confirmed", other.stdout)
            self.assertNotIn("ctx_123defworker1", stdout)
            self.assertNotIn("ctx_worker1", other.stdout)

    def test_poll_checkpoint_once_without_acting_on_health_alone(self):
        for scenario, status in (("healthy", "working"), ("question", "waiting"), ("unknown", "unknown"),
                                 ("ordinary", "working"), ("other-mail", "working"), ("other-show", "working")):
            with self.subTest(scenario=scenario):
                result = self.expect(scenario, 0, ["start 1"])
                self.assertEqual(result.stdout.count("[Worker health] ctx_worker1 after 60s:"), 1)
                self.assertIn(f"after 60s: {status}", result.stdout)
                self.git("clean", "-f", "--", "change.py")

    def test_exhausted_provider_status_codes_stay_intact(self):
        routing = self.root / ".agents/routing.json"
        config = json.loads(routing.read_text())
        config["providers"]["openai"] = False
        routing.write_text(json.dumps(config))
        self.git("add", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Single provider")
        for scenario, code in (("quota", 2), ("auth", 9)):
            with self.subTest(scenario=scenario):
                self.expect(scenario, code, ["start 1", "stop 1"])
