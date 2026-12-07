import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from release_guard import inspect, check_tasks, check_receipt

class ReleaseGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.git('init', '-q')
        self.git('config', 'user.name', 'Local release test')
        self.git('config', 'user.email', 'release@example.invalid')
        self.git('config', 'commit.gpgsign', 'false')
        self.git('config', 'core.hooksPath', str(self.root / 'no-hooks'))
        self.git('remote', 'add', 'origin', 'https://github.com/lmcorredor0221/danielaFrontEnd.git')
        (self.root / 'index.html').write_text('original', encoding='utf-8')
        self.first = self.commit()

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.root), *args], stderr=subprocess.STDOUT).decode().strip()

    def commit(self):
        self.git('add', '.')
        self.git('commit', '-qm', 'fixture')
        return self.git('rev-parse', 'HEAD')

    def test_same_sha_does_not_deploy(self):
        r = inspect(self.root, 'frontend', self.first, self.first)
        self.assertEqual(r['decision'], 'no-op')
        self.assertEqual(r['changedPaths'], [])

    def test_frontend_requires_integrated_api_release(self):
        (self.root / 'index.html').write_text('new page', encoding='utf-8')
        second = self.commit()
        r = inspect(self.root, 'frontend', second, self.first)
        self.assertEqual(r['decision'], 'integrated-api-release')
        self.assertEqual(r['changedPaths'], ['index.html'])

    def test_dirty_tree_blocks(self):
        (self.root / 'index.html').write_text('uncommitted', encoding='utf-8')
        self.assertIn('dirty-checkout', inspect(self.root, 'frontend', self.first)['blockers'])

    def test_docs_only_does_not_deploy(self):
        (self.root / 'docs').mkdir()
        (self.root / 'docs' / 'plan.md').write_text('documentation', encoding='utf-8')
        second = self.commit()
        self.assertEqual(inspect(self.root, 'frontend', second, self.first)['decision'], 'no-op')

    def test_wrong_repository_rejected(self):
        with self.assertRaisesRegex(ValueError, 'mismatch'):
            inspect(self.root, 'ruwa', self.first)

    def test_branch_is_not_immutable_candidate(self):
        with self.assertRaisesRegex(ValueError, 'full lowercase'):
            inspect(self.root, 'frontend', 'HEAD')

    def test_migrations_require_review(self):
        (self.root / 'db' / 'migrations').mkdir(parents=True)
        (self.root / 'db' / 'migrations' / '001.sql').write_text('SELECT 1;', encoding='utf-8')
        second = self.commit()
        self.assertIn('database-compatibility-and-recovery', inspect(self.root, 'frontend', second, self.first)['riskReview'])

    def test_task_dependency_cycle_rejected(self):
        required = dict(package='P', objective='x', prerequisites=[], action='x', readSet=[], writeSet=[], acceptance=['x'], evidence=['x'], rollback='x', stopOn=[], effects='local', authorization=[], maxMinutes=1, status='PENDING')
        tasks = [dict(required, id='A', dependsOn=['B']), dict(required, id='B', dependsOn=['A'])]
        path = self.root / 'tasks.jsonl'
        path.write_text('\n'.join(json.dumps(t) for t in tasks), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'cycle'):
            check_tasks(path)

    def test_incomplete_verified_receipt_rejected(self):
        path = self.root / 'receipt.json'
        path.write_text(json.dumps(dict(schemaVersion=1, status='VERIFIED', component='ruwa', environment='prod', releaseId='x')), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'source SHA'):
            check_receipt(path)

    def verified_receipt(self):
        return dict(schemaVersion=1, status='VERIFIED', component='ruwa', environment='prod', releaseId='x',
                    sources={'ruwa': self.first}, environmentMapSha256='a'*64, baselineEvidence='baseline.json',
                    units=[{'name':'swa','action':'update'}], artifacts=[{'sha256':'b'*64,'sourceRun':'run1'}],
                    authorization={'reference':'user-message','scope':['deploy-ruwa']},before=[],after=[{'name':'swa'}],
                    deploymentRun='run2', checks=[{'required':True,'result':'PASS','evidence':'check.json','at':'2026-12-07','artifactSha256':'b'*64}])

    def test_verified_receipt_requires_same_tested_artifact(self):
        receipt=self.verified_receipt()
        receipt['checks'][0]['artifactSha256']='c'*64
        path=self.root/'receipt.json'
        path.write_text(json.dumps(receipt),encoding='utf-8')
        with self.assertRaisesRegex(ValueError,'another artifact'):
            check_receipt(path)

    def test_structurally_valid_receipt_is_not_authorization(self):
        path=self.root/'receipt.json'
        path.write_text(json.dumps(self.verified_receipt()),encoding='utf-8')
        result=check_receipt(path)
        self.assertTrue(result['valid'])
        self.assertFalse(result['deployAuthorizedByValidator'])

if __name__ == '__main__':
    unittest.main()
