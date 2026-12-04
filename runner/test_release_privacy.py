from pathlib import Path
import tempfile
from unittest import TestCase

from factory import checks_pass, cmd, publication_title
from proof import collect_evidence, contains_private_history, packet


class ReleasePrivacy(TestCase):
    def test_private_proof_is_available_after_staging_only_code(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            repo=root/'repo'
            repo.mkdir()
            cmd('git','init','-q',cwd=repo)
            (repo/'proof').mkdir()
            (repo/'proof'/'before-task.png').write_bytes(b'private screenshot')
            (repo/'proof'/'after-task.png').write_bytes(b'staged proof')
            cmd('git','add','proof/after-task.png',cwd=repo)
            (repo/'code.txt').write_text('example code\n')
            evidence=root/'evidence'
            evidence.mkdir()
            files=collect_evidence(repo,evidence,['proof/before-task.png'],cmd)
            cmd('git','add','-A',cwd=repo)
            self.assertEqual(cmd('git','diff','--cached','--name-only',cwd=repo),'code.txt')
            seen=[]
            def upload(data,name,content_type):
                seen.append((data,name,content_type))
                return '/api/task-media?path=fixture'
            run=dict(files=files,proof='Private result',sha='abcd',pr='https://github.com/example/repo/pull/1')
            report=packet(None,evidence,run,upload_media=upload)
            self.assertIn('Private result',report)
            self.assertEqual(seen,[(b'private screenshot','before-task.png','image/png')])
            self.assertEqual(publication_title({'identifier':'TASK-1','title':'Private title'},{}),'Factory change · TASK-1')

    def test_required_ci_jobs_are_configurable(self):
        passed={'statusCheckRollup':[{'name':'unit','conclusion':'SUCCESS'},{'context':'lint','state':'SUCCESS'}]}
        self.assertTrue(checks_pass(passed,['unit','lint']))
        self.assertFalse(checks_pass(passed,['unit','browser']))
        self.assertFalse(checks_pass(passed))

    def test_deleted_proof_still_blocks_publishing_commit_history(self):
        with tempfile.TemporaryDirectory() as temp:
            repo=Path(temp)
            def git(*args):
                return cmd('git',*args,cwd=repo)
            git('init','-q')
            git('config','user.name','Factory tests')
            git('config','user.email','factory@example.invalid')
            git('commit','-qm','Base','--allow-empty')
            git('update-ref','refs/remotes/origin/main','HEAD')
            (repo/'proof').mkdir()
            (repo/'proof'/'before.png').write_bytes(b'fixture proof')
            git('add','proof/before.png')
            git('commit','-qm','Temporary proof')
            git('rm','proof/before.png')
            git('commit','-qm','Remove temporary proof')
            self.assertFalse(contains_private_history(repo,'main',dict(sha='origin/main'),cmd))
            self.assertEqual(git('diff','--name-only','origin/main...HEAD'),'')
            self.assertTrue(contains_private_history(repo,'main',dict(sha='HEAD'),cmd))
