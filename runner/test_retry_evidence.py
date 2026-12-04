from pathlib import Path
from subprocess import CompletedProcess, TimeoutExpired
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from factory import GitHubUnavailable, advance_with_recovery, cmd
from proof import missing_visual_proof, retain_evidence


class RetryEvidence(unittest.TestCase):
    def test_retry_keeps_before_and_prefers_new_capture_at_same_path(self):
        with TemporaryDirectory() as scratch:
            previous = Path(scratch) / 'previous'
            current = Path(scratch) / 'current'
            previous.mkdir()
            current.mkdir()
            (previous / 'before-settings.png').write_bytes(b'original')
            (previous / 'settings.png').write_bytes(b'old capture')
            (current / 'settings.png').write_bytes(b'new capture')
            files = retain_evidence(previous, current, ['before-settings.png', 'settings.png'], ['settings.png'])
            self.assertEqual(files, ['settings.png', 'before-settings.png'])
            self.assertEqual((current / 'settings.png').read_bytes(), b'new capture')
            self.assertIsNone(missing_visual_proof(current, 'Observed settings', files, 'M\tcomponents/Settings.tsx'))


class GitHubRetries(unittest.TestCase):
    @patch('factory.subprocess.run')
    def test_only_transport_failures_are_classified_as_retryable(self, process):
        process.side_effect = [
            CompletedProcess([], 1, '', 'Post "https://api.github.com/graphql": read: operation timed out'),
            CompletedProcess([], 1, '', 'GraphQL: Resource not accessible by integration'),
            TimeoutExpired(['gh'], 180),
        ]
        with self.assertRaises(GitHubUnavailable):
            cmd('gh', 'pr', 'list')
        with self.assertRaises(RuntimeError) as permanent:
            cmd('gh', 'pr', 'list')
        self.assertNotIsInstance(permanent.exception, GitHubUnavailable)
        with self.assertRaises(GitHubUnavailable):
            cmd('gh', 'pr', 'list')

    @patch('factory.time.time', return_value=100)
    @patch('factory.advance', side_effect=GitHubUnavailable('timed out'))
    def test_github_outage_keeps_review_and_approval_after_retry_budget(self, _advance, _time):
        issue = {'identifier': 'F-4', 'state': {'name': 'In Review'}}
        run = {'stage': 'Awaiting Approval', 'round': 2, 'dashboard_approval': 'revision',
               'runner_retry': {'key': 'Awaiting Approval/2', 'attempt': 3, 'at': 90}}
        advance_with_recovery(issue, run, {}, Mock(), {}, cooldowns={}, checkpoint=Mock())
        self.assertEqual(issue['state']['name'], 'In Review')
        self.assertEqual(run['dashboard_approval'], 'revision')
        self.assertEqual(run['runner_retry']['at'], 160)
