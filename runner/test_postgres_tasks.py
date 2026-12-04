from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import Mock, patch

from factory import (CONF, WAITING_CI, NativeTasks, advance, comment_id, reply_id,
                     review_id)
from migrate_tasks import convert
from task_store import TaskStoreError


class PostgresTaskFlow(TestCase):
    def setUp(self):
        self.project=next(iter(CONF['projects']))
        self.issue=dict(id='fixture',identifier='FIX-1',title='Test task',description='Task requirements',
                        url='',native=True,createdAt='2026-12-03T08:00:00Z',updatedAt='2026-12-03T08:00:00Z',
                        state={'name':'Awaiting Approval'},comments={'nodes':[]},
                        labels={'nodes':[]},inverseRelations={'nodes':[]})
        self.run=dict(key='run',stage='Awaiting Approval',round=1,sha='abc',
                      pr='https://github.com/org/repo/pull/1',branch='factory/fixture',
                      after='2026-12-03T08:00:00Z',proof='Proof')
        self.run['proof_id']=comment_id(self.run,'Awaiting Approval/abc')
        self.issue['comments']['nodes'].append(dict(id=self.run['proof_id'],body='Proof',
                                                    createdAt=self.run['after'],user={'name':'Factory'}))
        self.record=dict(issue=self.issue,run=self.run,project=self.project,commands={})
        self.command=dict(id='command',action='approve',taskId=self.issue['id'],reviewId=review_id(self.run),
                          createdAt='2026-12-03T08:01:00Z')
        self.pr=dict(state='OPEN',headRefOid='abc',mergedAt=None,mergeable='MERGEABLE',number=1,
                     statusCheckRollup=[{'name':'test','conclusion':'SUCCESS'}])

    def test_short_identifiers_are_persisted_and_continue_after_restart(self):
        early=deepcopy(self.record)
        late=deepcopy(self.record)
        early['issue'].update(id='early', identifier='FACTORY-AAAAAAAA')
        late['issue'].update(id='late', identifier='FACTORY-BBBBBBBB',createdAt='2026-12-04T08:00:00Z')
        early['task']={'id':'early'}
        late['task']={'id':'late'}
        rows=[dict(version=1,record=late),dict(version=1,record=early)]

        with patch.object(NativeTasks,'list',return_value=rows), \
                patch.object(NativeTasks,'save',return_value=2) as save:
            NativeTasks('https://factory.test/api/snapshot','token')
            self.assertEqual([call.args[0]['task']['shortIdentifier'] for call in save.call_args_list],
                             ['F-1','F-2'])
            save.reset_mock()
            restarted=NativeTasks('https://factory.test/api/snapshot','token')
            save.assert_not_called()
            fresh={'identifier':'FACTORY-CCCCCCCC'}
            restarted.assign_short_identifier(fresh)
            self.assertEqual(fresh['shortIdentifier'],'F-3')

    def test_approval_without_visual_proof_returns_to_build(self):
        self.run['dashboard_approval']=review_id(self.run)
        self.issue['state']['name']=WAITING_CI
        project={'repo':'org/repo','branch':'main'}
        with TemporaryDirectory() as directory:
            home=Path(directory)
            worktree=home/'trees'/self.run['key']
            worktree.mkdir(parents=True)
            with patch('factory.HOME',home), patch('factory.ghpr',return_value=self.pr), \
                    patch('factory.cmd',return_value='M\tcomponents/Settings.tsx') as cmd:
                advance(self.issue,self.run,project,Mock(),{})
            cmd.assert_called_once()
        self.assertEqual(self.run['stage'],'build')
        self.assertEqual(self.issue['state']['name'],'In Progress')
        self.assertEqual(self.run['round'],2)
        self.assertNotIn('dashboard_approval',self.run)

    def test_visual_proof_requires_both_sides_for_existing_ui(self):
        from proof import missing_visual_proof
        with TemporaryDirectory() as directory:
            root=Path(directory)
            (root/'after.png').write_bytes(b'evidence')
            (root/'before-settings.png').write_bytes(b'evidence')
            changed='M\tcomponents/Settings.tsx'
            self.assertIsNotNone(missing_visual_proof(root,'Observed settings',['after.png'],changed))
            self.assertIsNone(missing_visual_proof(root,'Observed settings',['after.png','before-settings.png'],changed))
            self.assertIsNone(missing_visual_proof(root,'Observed API response',[],'M\tapp/api/status/route.ts'))

    def test_transient_failure_keeps_task_active_until_retry_succeeds(self):
        from factory import advance_with_recovery, dashboard_task
        self.run['stage']='build'
        self.issue['state']['name']='In Progress'
        advance_args=(self.issue,self.run,{}, {}, {})
        with patch('factory.advance',side_effect=[RuntimeError('network details'),None]) as step:
            with patch('factory.time.time',return_value=100):
                advance_with_recovery(*advance_args,cooldowns={},checkpoint=Mock())
                advance_with_recovery(*advance_args,cooldowns={},checkpoint=Mock())
            step.assert_called_once()
            self.assertTrue(dashboard_task(self.issue,self.run,{'name':'Example'}, {})['runnerRetrying'])
            self.assertEqual(self.issue['comments']['nodes'][-1]['body'],'Proof')
            with patch('factory.time.time',return_value=120):
                advance_with_recovery(*advance_args,cooldowns={},checkpoint=Mock())
        self.assertNotIn('runner_retry',self.run)

    def test_approved_conflict_queues_repair_and_requires_new_approval(self):
        from factory import dashboard_task
        self.issue['state']['name']=WAITING_CI
        self.run['dashboard_approval']=review_id(self.run)
        with patch('factory.ghpr',return_value=dict(self.pr,mergeable='CONFLICTING')), \
                patch('factory.cmd') as cmd:
            advance(self.issue,self.run,{'repo':'org/repo'},Mock(),{})
        cmd.assert_not_called()
        self.assertEqual(self.run['merge_repair']['head'],'abc')
        self.assertNotIn('dashboard_approval',self.run)
        task=dashboard_task(self.issue,self.run,{'name':'Example'}, {})
        self.assertEqual(task['status'],'In Progress')
        self.assertNotIn('review',task)

    def test_legacy_github_timeout_restores_the_existing_review(self):
        self.issue['state']['name']='Blocked'
        self.run['stage']='Blocked'
        self.run['prompt_id']=comment_id(self.run,'Blocked')
        self.issue['comments']['nodes'].append(dict(
            id=self.run['prompt_id'],body='Runner needs attention. https://api.github.com read timed out'))
        with patch('factory.ghpr',return_value=self.pr), patch('factory.t3') as t3:
            advance(self.issue,self.run,{'repo':'org/repo'},Mock(),{})
        t3.assert_not_called()
        self.assertEqual((self.run['stage'],self.run['round']),('Awaiting Approval',1))
        self.assertEqual(self.issue['state']['name'],'Awaiting Approval')
        self.assertNotIn('dashboard_approval',self.run)

    def test_legacy_missing_proof_retries_once_with_previous_evidence(self):
        self.issue['state']['name']='Blocked'
        self.run.update(stage='Blocked',proof_retried=True)
        self.run['prompt_id']=comment_id(self.run,'Blocked')
        self.issue['comments']['nodes'].append(dict(
            id=self.run['prompt_id'],body='Evidence is still missing. Capture the changed UI.'))
        with patch('factory.ghpr',return_value=self.pr):
            advance(self.issue,self.run,{'repo':'org/repo'},Mock(),{})
        self.assertEqual((self.run['stage'],self.run['round']),('build',2))
        self.assertIn('Capture the changed UI.', self.run['feedback'])
        self.assertIn('/evidence/run/1', self.run['feedback'])

    def test_receipt_and_review_survive_runner_restart(self):
        with patch.object(NativeTasks,'list',return_value=[{'record':self.record,'version':1}]):
            client=NativeTasks('https://factory.test/api/snapshot','token')
        with patch.object(client,'save',return_value=2) as save:
            client.record_command(client.entries['fixture'],self.command,{})
        saved=deepcopy(save.call_args.args[0])
        self.assertEqual(saved['task']['status'],WAITING_CI)
        self.assertTrue(saved['commands']['command']['applied'])
        with patch.object(NativeTasks,'list',return_value=[{'record':saved,'version':2}]):
            restarted=NativeTasks('https://factory.test/api/snapshot','token')
        with patch.object(restarted,'save') as save:
            restarted.record_command(restarted.entries['fixture'],self.command,{})
            save.assert_not_called()

    def test_reply_retries_the_waiting_stage_once(self):
        self.issue['state']['name']='Needs Input'
        self.run.update(stage='Needs Input',retry_stage='review')
        reply=dict(self.command,action='comment',note='Clarification',reviewId=reply_id(self.run,'Needs Input'))
        with patch.object(NativeTasks,'list',return_value=[{'record':self.record,'version':1}]):
            client=NativeTasks('https://factory.test/api/snapshot','token')
        entry=client.entries['fixture']
        with patch.object(client,'save',return_value=2) as save:
            client.record_command(entry,reply,{})
            client.record_command(entry,reply,{})
            save.assert_called_once()
        self.assertEqual((self.run['stage'],self.run['round'],self.run['feedback']),('review',2,'Clarification'))
        self.assertEqual([message['id'] for message in self.issue['comments']['nodes']].count(reply['id']),1)

    @patch('factory.cmd')
    @patch('factory.ghpr')
    def test_merge_requires_stored_current_approval_and_ci(self,ghpr,cmd):
        self.issue['state']['name']=WAITING_CI
        self.run['dashboard_approval']=review_id(self.run)
        store=Mock()
        store.read.return_value={'record':{'run':{'dashboard_approval':'stale'},'task':{'status':WAITING_CI}}}
        ghpr.return_value=self.pr
        with self.assertRaises(TaskStoreError):
            advance(self.issue,self.run,{'repo':'org/repo'},store,{})
        cmd.assert_not_called()
        store.read.return_value['record']['run']['dashboard_approval']=review_id(self.run)
        ghpr.return_value=dict(self.pr,statusCheckRollup=[{'name':'test','conclusion':'FAILURE'}])
        advance(self.issue,self.run,{'repo':'org/repo'},store,{})
        cmd.assert_not_called()
        ghpr.return_value=self.pr
        cmd.return_value='{"merged":true}'
        advance(self.issue,self.run,{'repo':'org/repo'},store,{})
        cmd.assert_called_once_with('gh','api','--method','PUT','repos/org/repo/pulls/1/merge',
                                    '-f','merge_method=squash','-f','sha=abc')
        cmd.reset_mock()
        ghpr.return_value=dict(self.pr,headRefOid='changed')
        advance(self.issue,self.run,{'repo':'org/repo'},store,{})
        self.assertEqual(self.issue['state']['name'],'Blocked')
        cmd.assert_not_called()

    def test_import_requires_fresh_approval_for_an_unverifiable_linear_label(self):
        self.issue['state']['name']=WAITING_CI
        self.issue['url']='https://linear.app/example'
        migrated=convert(self.issue,self.project,self.run)
        self.assertEqual(migrated['task']['status'],'Awaiting Approval')
        self.assertEqual(migrated['task']['review']['sha'],'abc')
        self.assertEqual(migrated['task']['review']['proof'],'Proof')
        self.assertNotIn('dashboard_approval',migrated['run'])
