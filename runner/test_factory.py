import unittest
from subprocess import CompletedProcess
from unittest.mock import patch
from factory import approve,checks_pass

class MergeTests(unittest.TestCase):
    def test_sha_is_bound(self):
        self.assertTrue(approve('approve abc','abc'))
        self.assertFalse(approve('approve abc','def'))

    def test_checks_required(self):
        self.assertFalse(checks_pass({'statusCheckRollup':[]}))
        self.assertTrue(checks_pass({'statusCheckRollup':[{'name':'test','conclusion':'SUCCESS'}]}))
        self.assertFalse(checks_pass({'statusCheckRollup':[
            {'name':'test','conclusion':'SUCCESS'},{'name':'test','conclusion':'SKIPPED'}]}))

    @patch('factory.cmd')
    def test_only_the_configured_pr_base_and_same_repository_head_qualify(self,cmd):
        import json
        from factory import ghpr
        project={'repo':'org/repo','branch':'main'}
        branch='factory/change'
        pr={'url':'https://github.com/org/repo/pull/3','state':'OPEN',
            'headRefName':branch,'baseRefName':'main','isCrossRepository':False}
        wrong_repo=dict(pr,isCrossRepository=True)
        wrong_base=dict(pr,baseRefName='another-branch')
        cmd.return_value=json.dumps([wrong_repo,wrong_base,pr])
        self.assertEqual(ghpr(project,branch),pr)
        cmd.return_value=json.dumps(wrong_base)
        self.assertIsNone(ghpr(project,branch,pr['url']))
        self.assertEqual(cmd.call_args.args[:6],('gh','pr','view','3','--repo','org/repo'))
        cmd.reset_mock()
        self.assertIsNone(ghpr(project,branch,'https://github.com/other/repo/pull/3'))
        cmd.assert_not_called()

from factory import advance

class VerificationRetryTests(unittest.TestCase):
    worker_error = ('Error: [vitest-pool]: Worker forks emitted error.\n'
                    'Caused by: Error: Worker exited unexpectedly with exit code 1 during starting state')

    @patch('factory.subprocess.run')
    def test_retries_a_worker_startup_error_once(self, run):
        from factory import cmd
        run.side_effect = [CompletedProcess([],1,'',self.worker_error),
                           CompletedProcess([],0,'Tests 199 passed','')]
        self.assertEqual(cmd('npm','test',retry_vitest_worker=True),'Tests 199 passed')
        self.assertEqual(run.call_count,2)

    @patch('factory.subprocess.run')
    def test_assertion_failure_takes_precedence_over_worker_startup_error(self, run):
        from factory import cmd
        run.return_value = CompletedProcess([],1,'\x1b[31mFAIL\x1b[0m suite.test.ts',self.worker_error)
        with self.assertRaises(RuntimeError):
            cmd('npm','test',retry_vitest_worker=True)
        run.assert_called_once()

    @patch('factory.subprocess.run')
    def test_a_second_worker_startup_error_still_blocks(self, run):
        from factory import cmd
        run.return_value = CompletedProcess([],1,'',self.worker_error)
        with self.assertRaisesRegex(RuntimeError,'during starting state'):
            cmd('npm','test',retry_vitest_worker=True)
        self.assertEqual(run.call_count,2)

class ApprovalFlow(unittest.TestCase):
    def setUp(self):
        import factory
        self.user=factory.CONF['approver']
        self.r={'stage':'Awaiting Approval','branch':'factory/pilot','after':'2026-11-01','sha':'aabb','round':1,'auto':False,'pr':'https://github.com/org/repo/pull/1'}
        self.i={'state':{'name':'Awaiting Approval'},'labels':{'nodes':[]},'comments':{'nodes':[]},'inverseRelations':{'nodes':[]}}
        self.p={'repo':'org/repo'}
        self.pr={'mergedAt':None,'number':1,'headRefOid':'aabb','state':'OPEN','statusCheckRollup':[{'name':'test','conclusion':'SUCCESS'}]}
    def reply(self,body,author=None):
        self.i['comments']['nodes'].append({'createdAt':'2026-11-02','body':body,'user':{'id':author or self.user}})
    @patch('factory.cmd')
    @patch('factory.ghpr')
    def test_wrong_person_cannot_approve(self,pr,cmd):
        pr.return_value=self.pr
        self.reply('approve aabb','another-person')
        advance(self.i,self.r,self.p,{}, {})
        cmd.assert_not_called()
    @patch('factory.cmd')
    @patch('factory.ghpr')
    def test_shared_identity_cannot_merge(self,pr,cmd):
        pr.return_value=self.pr
        self.reply('approve aabb')
        advance(self.i,self.r,self.p,{}, {})
        cmd.assert_not_called()
    @patch('factory.cmd')
    @patch('factory.ghpr')
    def test_unchecked_auto_merge_waits(self,pr,cmd):
        self.r['auto']=True
        self.i['labels']['nodes']=[{'name':'auto-merge'}]
        self.pr['statusCheckRollup']=[]
        pr.return_value=self.pr
        advance(self.i,self.r,self.p,{}, {})
        cmd.assert_not_called()

    @patch('factory.load',return_value={'actor':'factory-bot'})
    @patch('factory.gql')
    @patch('factory.cmd')
    @patch('factory.ghpr')
    def test_label_requires_fresh_owner_event_and_matching_head(self,pr,cmd,gql,_load):
        from factory import comment_id,CONF
        label=CONF['approvalLabel']
        self.r.update(key='pilot',after='2026-11-01')
        self.r['proof_id']=comment_id(self.r,'Awaiting Approval/aabb')
        self.i.update(id='issue',labels={'nodes':[{'id':label,'name':'approved'}]})
        pr.return_value=self.pr
        e=dict(createdAt='2026-11-02',actorId='bot',botActor=None,addedLabelIds=[label],removedLabelIds=[])
        gql.return_value={'issue':{'history':{'nodes':[e],'pageInfo':{'hasNextPage':False}}}}
        advance(self.i,self.r,self.p,{}, {})
        cmd.assert_not_called()
        e['actorId']=self.user
        e['createdAt']='2026-10-30'
        advance(self.i,self.r,self.p,{}, {})
        cmd.assert_not_called()
        e['createdAt']='2026-11-02'
        cmd.return_value='{"merged":true}'
        advance(self.i,self.r,self.p,{}, {})
        cmd.assert_called_once()
        cmd.reset_mock()
        pr.return_value=dict(self.pr,headRefOid='changed')
        with patch('factory.wait_for') as blocked:
            advance(self.i,self.r,self.p,{}, {})
            blocked.assert_called_once()
        cmd.assert_not_called()

    @patch('factory.comment')
    @patch('factory.set_status')
    @patch('factory.owner_labeled',return_value=True)
    @patch('factory.ghpr')
    def test_approved_issue_waits_for_real_ci(self,pr,owner,status,comment):
        self.pr['statusCheckRollup']=[]
        pr.return_value=self.pr
        advance(self.i,self.r,self.p,{}, {})
        status.assert_called_once_with(self.i,'In Review',{})
        self.assertEqual(self.r['merge_wait'],'checking')
        comment.assert_not_called()

class CapacityRecovery(unittest.TestCase):
    def test_reset_or_backoff(self):
        from limits import next_retry
        snapshot={'claude':{'windows':[{'used':100,'reset':2000}]}}
        self.assertEqual(next_retry(snapshot,'claudeAgent',0,1000),2060)
        self.assertEqual(next_retry({},'codex',10,1000),4600)

    def test_capacity_is_required_even_with_label(self):
        from factory import available_providers, choose_provider
        snapshot={'claude':{'windows':[{'used':0},{'used':100}]},
                  'codex':{'windows':[{'used':87}]}}
        scores=available_providers(snapshot,{})
        self.assertEqual(choose_provider('build',{}, {'claude'},scores),'codex')
        self.assertEqual(choose_provider('review',{'builder':'codex'},set(),scores),'codex')
        self.assertEqual(available_providers(dict(snapshot,codex={'windows':[{'used':100}]}),{}),{})
        snapshot['claude']['windows'][1]['used']=95
        self.assertEqual(choose_provider('review',{'builder':'codex'},set(),
                                         available_providers(snapshot,{})),'claudeAgent')
        snapshot['claude']['stale']=True
        self.assertEqual(available_providers(snapshot,{'codex':float('inf')}),{})

    @patch('factory.prepare')
    @patch('factory.t3')
    @patch('factory.sample',return_value={'claude':{'windows':[{'used':100}]}})
    def test_no_capacity_creates_no_workflow(self,sample,t3,prepare):
        issue={'state':{'name':'In Progress'},'inverseRelations':{'nodes':[]}}
        run={'stage':'review','builder':'codex','round':1}
        advance(issue,run,{}, {}, {})
        self.assertTrue(run['capacity_wait'])
        self.assertEqual(run['routes'],{})
        t3.assert_not_called()
        prepare.assert_not_called()

    @patch('factory.comment')
    @patch('factory.prepare',return_value='/existing/tree')
    @patch('routing.select',return_value=('gpt-model','capacity test'))
    @patch('pathlib.Path.is_file',return_value=True)
    @patch('pathlib.Path.read_text',return_value='skill')
    @patch('factory.sample',return_value={'codex':{'windows':[{'used':87}]},
                                          'claude':{'windows':[{'used':100}]}})
    @patch('factory.t3')
    def test_paused_legacy_review_moves_once_to_fresh_session(self,t3,*_):
        import json
        run=dict(key='ticket',builder='codex',stage='review',round=1,sha='abcd',
                 quota_wait=dict(id='old',provider='claudeAgent',retryAt=9999999999),
                 routes={'review-1':{'model':'claude-original'}})
        issue=dict(identifier='T-1',title='Example',description='',url='ticket',
                   state={'name':'In Progress'},labels={'nodes':[]},inverseRelations={'nodes':[]})
        active={'run':{'runId':'new','status':'running'},'steps':[{'threadId':'fresh'}]}
        t3.side_effect=[{'run':{'status':'paused'}},{},{'run':{'status':'cancelled'}},
                        {'run':{'runId':'new'}},active,active]
        for _ in range(2):advance(issue,run,{'branch':'main'},{},{})
        starts=[c.args for c in t3.call_args_list if c.args[0]=='start']
        self.assertEqual(len(starts),1)
        self.assertEqual(starts[0][3],'ticket-review-1-attempt-2')
        payload=json.loads(starts[0][-1])
        self.assertEqual(payload['provider'],'codex')
        self.assertIn('abcd',payload['brief'])
        self.assertEqual(run['active_worker']['threadId'],'fresh')
        self.assertEqual(run['routes']['review-1-attempt-1']['runId'],'old')


class DashboardComment(unittest.TestCase):
    @patch('factory.dashboard_request')
    @patch('factory.gql')
    def test_comment_requeues_matching_review_once_and_returns_queue_receipt(self,gql,request):
        from factory import acknowledge_dashboard_command, apply_review_command, comment_id, review_id
        run=dict(stage='Awaiting Approval',key='test-run',sha='abc',round=1)
        run['proof_id']=comment_id(run,'Awaiting Approval/abc')
        issue={'id':'issue','state':{'name':'Awaiting Approval'}}
        command=dict(action='comment',id='request',reviewId=review_id(run),note='Revise the draft.',receiptHandle='receipt')
        import tempfile
        from pathlib import Path
        from factory import task_conversation
        command['createdAt']='2026-12-02T18:38:21Z'
        issue['comments']={'nodes':[dict(id='proof',body='Prior proof',createdAt='2026-12-02T17:00:00Z')]}
        with tempfile.TemporaryDirectory() as tmp, patch('factory.HOME',Path(tmp)):
            for _ in range(2):
                apply_review_command(command,issue,run,{'In Progress':'in-progress'})
            self.assertEqual([c['body'] for c in task_conversation(issue)],['Prior proof','Revise the draft.'])
        self.assertEqual((run['stage'],run['round'],run['feedback']),('build',2,command['note']))
        gql.assert_called_once()
        acknowledge_dashboard_command('endpoint','token',command)
        request.assert_called_once_with('endpoint','token','PATCH',{'id':'request','receiptHandle':'receipt'},native=False)
