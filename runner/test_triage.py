import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import factory
from limits import capacity_budget, capacity_check
from routing import classify, jev_key
from triage import reservations


class TriageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.run = dict(key='task', branch='factory/task', stage='build', round=1)
        self.issue = dict(id='id', identifier='F-1', title='Update the menu', description='Add Settings',
                          url='', createdAt='2026-11-01', updatedAt='2026-11-01', native=True, state={'name': 'Ready for AI'},
                          labels={'nodes': []}, comments={'nodes': []}, inverseRelations={'nodes': []})
        self.project = dict(branch='main', name='Demo')
        self.config = dict(triageMode='enforce', interactiveReservePercent=15, providers={'codex': 'standard'})
        self.state = patch.multiple(factory, CONF=self.config, HOME=self.root, LOCAL=True)
        self.state.start()
        self.addCleanup(self.state.stop)

    def readings(self, short, weekly):
        return {'codex': {'windows': [
            {'name': '5 hour', 'used': short, 'reset': 1600},
            {'name': 'weekly', 'used': weekly, 'reset': 3000}]}}

    def advance(self, runs=()):
        factory.advance(self.issue, self.run, self.project, {}, {}, runs=runs)

    @patch('factory.time.time', return_value=1000)
    @patch('triage.classify', return_value={'effort': 'large', 'tier': 'complex', 'source': 'Jev'})
    @patch('factory.prepare', return_value='/fixture/worktree')
    @patch('factory.t3')
    @patch('factory.sample')
    def test_wait_survives_restart_refreshes_both_windows_and_dispatches_once(self, sample, t3, prepare, classify_task, _):
        sample.return_value = self.readings(75, 90)
        self.advance()
        task = factory.dashboard_task(self.issue, self.run, self.project, {})
        self.assertEqual(task['capacityWait']['retryAt'], 3060)
        self.assertEqual(task['capacityWait']['windows'], ['5 hour', 'weekly'])
        self.assertTrue(task['capacityWait']['canOverride'])
        t3.assert_not_called()
        prepare.assert_not_called()

        self.run = json.loads(json.dumps(self.run))
        sample.return_value = self.readings(0, 90)
        self.advance()
        t3.assert_not_called()

        sample.return_value = self.readings(15, 0)
        active = {'run': {'runId': 'new', 'status': 'running'}, 'steps': [{'threadId': 'worker'}]}
        t3.side_effect = [{'run': {'runId': 'new'}}, active, active]
        self.advance()
        self.advance()
        starts = [call.args for call in t3.call_args_list if call.args[0] == 'start']
        self.assertEqual(len(starts), 1)
        self.assertEqual(json.loads(starts[0][-1])['model'], 'gpt-6.2-astra')
        self.assertEqual(self.run['routes']['build-1']['triage']['effort'], 'large')
        self.assertNotIn('capacity_wait', self.run)
        classify_task.assert_called_once()

    @patch('factory.time.time', return_value=1000)
    @patch('triage.classify', return_value={'effort': 'large', 'tier': 'complex', 'source': 'Jev'})
    @patch('factory.prepare', return_value='/fixture/worktree')
    @patch('factory.t3')
    @patch('factory.sample')
    def test_run_now_matches_the_wait_and_never_bypasses_a_hard_limit(self, sample, t3, prepare, classify_task, _):
        sample.return_value = self.readings(75, 90)
        self.advance()
        wait_id = self.run['capacity_wait']['id']
        command = dict(action='run-now', capacityId=wait_id)
        entry = {'issue': self.issue, 'run': self.run}
        self.assertFalse(factory.apply_task_command(dict(command, capacityId='old wait'), entry, None))
        self.issue['description'] = 'Add Billing'
        self.assertFalse(factory.apply_task_command(command, entry, None))
        self.issue['description'] = 'Add Settings'
        self.assertTrue(factory.apply_task_command(command, entry, None))
        self.assertTrue(factory.dashboard_task(self.issue, self.run, self.project, {})['capacityWait']['overrideQueued'])

        sample.return_value = self.readings(75, 100)
        self.advance()
        self.assertFalse(self.run['capacity_wait']['canOverride'])
        t3.assert_not_called()
        prepare.assert_not_called()
        sample.return_value = self.readings(75, 90)
        t3.side_effect = [{'run': {'runId': 'new'}},
                          {'run': {'runId': 'new', 'status': 'running'}, 'steps': []}]
        self.advance()
        self.assertEqual(self.run['routes']['build-1']['triage']['capacity'], 'overridden')
        self.assertNotIn('capacity_override', self.run)

    @patch('triage.classify', return_value={'readiness': 'behavior', 'effort': 'medium', 'source': 'Jev'})
    @patch('factory.prepare', return_value='/fixture/worktree')
    @patch('factory.sample', return_value={'codex': {'windows': [{'used': 0}]}})
    @patch('factory.t3')
    def test_design_answer_reaches_the_build_and_gets_assessed_again(self, t3, sample, prepare, classify_task):
        self.advance()
        self.assertEqual(self.issue['state']['name'], 'Needs Input')
        t3.assert_not_called()
        prepare.assert_not_called()
        task = factory.dashboard_task(self.issue, self.run, self.project, {})
        note = 'Only show Settings to workspace admins.'
        command = dict(action='comment', id='reply', createdAt='2026-11-02',
                       reviewId=task['replyId'], note=note)
        self.assertTrue(factory.apply_task_command(command, {'issue': self.issue, 'run': self.run}, None))
        classify_task.return_value = {'readiness': 'ready', 'effort': 'small', 'source': 'Jev'}
        t3.side_effect = [{'run': {'runId': 'new'}},
                          {'run': {'runId': 'new', 'status': 'running'}, 'steps': []}]
        self.advance()
        self.assertEqual(classify_task.call_args.args[0]['feedback'], note)
        start = t3.call_args_list[0].args
        self.assertIn(note, json.loads(start[-1])['brief'])

    @patch('triage.classify', return_value={'readiness': 'investigate', 'effort': 'medium', 'source': 'Jev'})
    @patch('factory.prepare', return_value='/fixture/worktree')
    @patch('factory.sample', return_value={'codex': {'windows': [{'used': 0}]}})
    @patch('factory.t3')
    @patch('factory.cmd', side_effect=['', 'same', '', 'same'])
    def test_investigation_result_informs_build_without_repeating(self, git, t3, sample, prepare, classify_task):
        finding = 'The admin menu is built in menu.ts.'
        t3.side_effect = [
            {'run': {'runId': 'probe'}},
            {'run': {'status': 'completed', 'result': {'answer': {'verdict': 'ready', 'message': finding}}}, 'steps': []},
            {'run': {'runId': 'build'}},
            {'run': {'runId': 'build', 'status': 'running'}, 'steps': []}
        ]
        self.advance()
        self.assertIsNone(self.run.get('pr'))
        self.assertEqual(self.run['stage'], 'build')
        self.advance()
        starts = [call.args for call in t3.call_args_list if call.args[0] == 'start']
        inspection = json.loads(starts[0][-1])
        self.assertTrue(inspection['inspection'])
        self.assertIn('read-only repository inspection', inspection['brief'])
        self.assertIn(finding, json.loads(starts[1][-1])['brief'])
        self.assertEqual(classify_task.call_args.args[0]['inspection'], finding)
        self.assertEqual([call.args[:2] for call in git.call_args_list],
                         [('git', 'status'), ('git', 'rev-parse'), ('git', 'status'), ('git', 'rev-parse')])

    @patch('triage.classify', return_value={'readiness': 'scope', 'effort': 'large', 'tier': 'complex', 'source': 'Jev'})
    @patch('factory.prepare', return_value='/fixture/worktree')
    @patch('factory.t3')
    @patch('factory.sample')
    @patch('factory.usage', return_value=[{'id': 'turn', 'tokens': 123}])
    def test_shadow_does_not_hold_and_records_usage(self, usage, sample, t3, prepare, classify_task):
        self.config['triageMode'] = 'shadow'
        sample.return_value = self.readings(80, 90)
        t3.side_effect = [
            {'run': {'runId': 'new'}},
            {'run': {'status': 'completed', 'updatedAt': '2026-11-01',
                     'result': {'answer': {'verdict': 'question', 'message': 'Which menu?'}}},
             'steps': [{'threadId': 'worker'}]}
        ]
        self.advance()
        self.assertEqual(json.loads(t3.call_args_list[0].args[-1])['model'], 'standard')
        prediction = self.run['routes']['build-1']['triage']
        self.assertEqual((prediction['capacity'], prediction['observedTokens']), ('would_wait', 123))


class CapacityPolicyTests(unittest.TestCase):
    def test_active_reservations_and_unmeasured_capacity(self):
        other = dict(stage='build', round=1, routes={
            'build-1': {'provider': 'codex', 'runId': 'run', 'triage': {'effort': 'medium'}}
        })
        booked = reservations([other], {})
        readings = {'codex': {'windows': [{'used': 55}]}, 'claude': {'unmeasured': True}}
        scores = {'codex': 55, 'claudeAgent': 50}
        self.assertEqual(capacity_budget('medium', 15, readings, scores, booked), {'codex': 70})
        self.assertEqual(capacity_budget('large', 15, readings, scores, booked), {})
        self.assertIn('claudeAgent', capacity_budget('small', 15, readings, scores, booked))
        self.assertNotIn('claudeAgent', capacity_budget('small', 15, readings, scores, {'claudeAgent': 5}))

    def test_retry_uses_earliest_provider_and_latest_limiting_window(self):
        readings = {'codex': {'windows': [{'name': 'short', 'used': 100, 'reset': 1600},
                                         {'name': 'weekly', 'used': 100, 'reset': 3000}]},
                    'claude': {'windows': [{'name': 'short', 'used': 80, 'reset': 2000}]}}
        self.assertEqual(capacity_check(readings, ['codex', 'claudeAgent'], {}, 55, 1000),
                         (2060, 'claudeAgent', ['short']))


class JevTests(unittest.TestCase):
    def test_linux_reads_only_a_private_runner_credential(self):
        with tempfile.TemporaryDirectory() as directory, patch('routing.sys.platform','linux'):
            home=Path(directory)
            secret=home/'jev-token'
            secret.write_text('fixture-key\n')
            with patch('routing.HOME',home):
                secret.chmod(0o644)
                with self.assertRaises(ValueError):
                    jev_key()
                secret.chmod(0o600)
                self.assertEqual(jev_key(),'fixture-key')
                secret.rename(home/'other-file')
                secret.symlink_to(home/'other-file')
                with self.assertRaises(OSError):
                    jev_key()

    @patch('routing.jev_key', return_value='fixture-key')
    @patch('routing.urlopen')
    def test_unknown_and_low_confidence_answers_do_not_hold_a_task(self, open_url, _credential):
        response = open_url.return_value.__enter__.return_value
        response.read.return_value = json.dumps({'answers': [
            {'name': 'effort', 'choice': 'enormous'},
            {'name': 'tier', 'choice': 'routine'},
            {'name': 'readiness', 'choice': 'scope', 'confidence': 0.61}
        ]})
        context = {'stage': 'build', 'title': 'Fixture'}
        self.assertEqual(classify(context), {'tier': 'routine', 'source': 'Jev'})
        request = open_url.call_args.args[0]
        self.assertTrue(request.full_url.endswith('/v1/decisions'))
        payload = json.loads(request.data)
        self.assertEqual(json.loads(payload['input']), context)
        self.assertEqual([q['name'] for q in payload['questions']], ['effort', 'tier', 'readiness'])
