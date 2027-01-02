"""scripts/group-logins.sh: one command for a group's data logins, merged into the engine's kubeconfig and checked."""
import os, stat, subprocess, tempfile, unittest
from pathlib import Path

FAKE = r'''#!/usr/bin/env bash
echo "$*" >> "$FAKE_DIR/calls"
case "$*" in
  "--context tgt get namespace new") [ -e "$FAKE_DIR/created-new" ] && exit 0; exit 1;;
  *" get namespace gone") exit 1;;
  "--context src get namespace new -o go-template="*) printf 'kubernetes.io/metadata.name=new\npod-security.kubernetes.io/enforce=baseline\n'; exit 0;;
  *" get namespace "*) exit 0;;
  "--context tgt create namespace new") touch "$FAKE_DIR/created-new"; exit 0;;
  *" label namespace "*) exit 0;;
  *" apply -f -"*) cat >> "$FAKE_DIR/applied.yaml"; exit 0;;
  *"jsonpath={.data.token}"*) printf '%s' "$(printf 'data-token' | base64)"; exit 0;;
  *"jsonpath={.data.ca\.crt}"*) printf 'Q0E='; exit 0;;
  *"config view --minify"*) printf 'https://vks.example:6443'; exit 0;;
  "config view --flatten") [ -e "$FAKE_DIR/empty-merge" ] && exit 0; echo "merged-from: $KUBECONFIG"; for f in ${KUBECONFIG//:/ }; do grep -h '^  - name: .*-data-' "$f" || true; done; exit 0;;
  *" delete "*) [ -e "$FAKE_DIR/deny-delete" ] && exit 1; exit 0;;
  "config delete-context "*|"config delete-user "*|"config delete-cluster "*) sed -i "/^  - name: $3\$/d" "$KUBECONFIG"; exit 0;;
  *" auth can-i patch "*) [ -e "$FAKE_DIR/deny-patch" ] && exit 1; exit 0;;
  *" auth can-i create jobs.batch "*|*" auth can-i create deployments.apps "*) exit 0;;
esac
exit 1
'''

class GroupLogins(unittest.TestCase):
    def run_script(self, *args, prepare=None):
        d = tempfile.mkdtemp(); fake = Path(d, 'kubectl'); fake.write_text(FAKE); fake.chmod(0o755)
        cfg = Path(d, 'engine.kubeconfig'); cfg.write_text('apiVersion: v1\nkind: Config\n'); cfg.chmod(0o640)
        if prepare: prepare(Path(d))
        env = {**os.environ, 'PATH': d + os.pathsep + os.environ['PATH'], 'FAKE_DIR': d, 'TMPDIR': d}
        r = subprocess.run(['bash', 'scripts/group-logins.sh', *args, '--engine-kubeconfig', str(cfg)], env=env, capture_output=True, text=True)
        calls = Path(d, 'calls').read_text().splitlines() if Path(d, 'calls').exists() else []
        return r, Path(d), cfg, calls

    def test_creates_both_logins_of_every_namespace_merges_them_and_checks_them(self):
        r, d, cfg, calls = self.run_script('src', 'tgt', 'app,db', '--allow-pod-security')
        self.assertEqual(r.returncode, 0, r.stderr)
        merged = cfg.read_text()
        # The new logins come first in the merge, so they replace entries of the same name.
        first = merged.splitlines()[0]
        self.assertTrue(first.startswith('merged-from: ') and first.endswith(':' + str(cfg)), first)
        for login in ('src-data-app', 'tgt-data-app', 'src-data-db', 'tgt-data-db'):
            self.assertIn(login, merged); self.assertIn(f'Login {login} ', r.stdout)
        self.assertEqual(stat.S_IMODE(cfg.stat().st_mode), 0o600)
        self.assertEqual(cfg.stat().st_uid, os.getuid(), 'the file keeps its owner')
        self.assertEqual(Path(str(cfg) + '.before-logins').read_text(), 'apiVersion: v1\nkind: Config\n')
        # The token files do not stay behind, and the rights are asked with the engine's own kubeconfig.
        self.assertEqual([p.name for p in d.rglob('*-data-*.kubeconfig')], [])
        self.assertIn('--context tgt-data-db auth can-i patch namespace/db', calls)
        self.assertIn('--context src-data-app auth can-i create jobs.batch -n app', calls)
        self.assertIn('--context tgt-data-app auth can-i create deployments.apps -n app', calls)
        self.assertIn('pod-security', Path(d, 'applied.yaml').read_text())
        self.assertIn('All 4 logins answer', r.stdout)
        self.assertNotIn('create namespace', ' '.join(calls))

    def test_without_the_pod_security_right_it_is_neither_granted_nor_asked(self):
        r, d, cfg, calls = self.run_script('src', 'tgt', 'app')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn('pod-security', Path(d, 'applied.yaml').read_text())
        self.assertFalse([c for c in calls if 'can-i patch' in c])

    def test_a_namespace_missing_on_the_target_stops_it_before_anything_is_created(self):
        r, d, cfg, calls = self.run_script('src', 'tgt', 'app,new')
        self.assertEqual(r.returncode, 1)
        self.assertIn('Not on the target (tgt) yet: new.', r.stderr); self.assertIn('--create-target-namespaces', r.stderr); self.assertIn('Nothing was changed.', r.stderr)
        self.assertFalse([c for c in calls if ' apply ' in c or ' create ' in c]); self.assertEqual(cfg.read_text(), 'apiVersion: v1\nkind: Config\n')
        # Asked for, it is created with the source's Pod Security labels and nothing else.
        r, d, cfg, calls = self.run_script('src', 'tgt', 'new', '--create-target-namespaces')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('--context tgt create namespace new', calls)
        self.assertIn('--context tgt label namespace new pod-security.kubernetes.io/enforce=baseline', calls)
        self.assertIn('tgt-data-new', cfg.read_text())

    def test_refuses_what_it_cannot_do_safely(self):
        r, d, cfg, calls = self.run_script('src', 'tgt', 'gone')
        self.assertEqual(r.returncode, 1); self.assertIn('Namespace gone does not exist on the source (src).', r.stderr)
        r, d, cfg, calls = self.run_script('src', 'tgt', 'Bad_Name')
        self.assertEqual(r.returncode, 1); self.assertIn("is not a valid namespace name", r.stderr); self.assertEqual(calls, [])
        r, d, cfg, calls = self.run_script('src', 'tgt')
        self.assertEqual(r.returncode, 1); self.assertIn('Usage:', r.stderr)
        # An empty merge never replaces the engine's kubeconfig.
        r, d, cfg, calls = self.run_script('src', 'tgt', 'app', prepare=lambda d: Path(d, 'empty-merge').touch())
        self.assertEqual(r.returncode, 1); self.assertIn('was left as it was', r.stderr); self.assertEqual(cfg.read_text(), 'apiVersion: v1\nkind: Config\n')
        # A login that may not do what was asked for is said, after it was added.
        r, d, cfg, calls = self.run_script('src', 'tgt', 'app', '--allow-pod-security', prepare=lambda d: Path(d, 'deny-patch').touch())
        self.assertEqual(r.returncode, 1); self.assertIn('src-data-app may not relax Pod Security on app.', r.stderr); self.assertIn('src-data-app', cfg.read_text())

    def test_a_kubeconfig_that_is_not_there_is_not_created(self):
        d = tempfile.mkdtemp()
        r = subprocess.run(['bash', 'scripts/group-logins.sh', 'src', 'tgt', 'app', '--engine-kubeconfig', str(Path(d, 'nope'))], capture_output=True, text=True)
        self.assertEqual(r.returncode, 1); self.assertIn('does not exist', r.stderr); self.assertFalse(Path(d, 'nope').exists())

    def test_remove_takes_the_logins_away_on_both_clusters_and_from_the_engine_kubeconfig(self):
        def with_logins(d):
            Path(d, 'engine.kubeconfig').write_text('apiVersion: v1\nkind: Config\ncontexts:\n  - name: src-data-app\n  - name: tgt-data-app\n  - name: tgt-data-other\n  - name: collector\n')
        r, d, cfg, calls = self.run_script('src', 'tgt', 'app,gone', '--remove', prepare=with_logins)
        self.assertEqual(r.returncode, 0, r.stderr)
        left = cfg.read_text()
        self.assertNotIn('src-data-app', left); self.assertNotIn('tgt-data-app', left)
        self.assertIn('tgt-data-other', left); self.assertIn('collector', left)
        self.assertEqual(stat.S_IMODE(cfg.stat().st_mode), 0o600)
        self.assertIn('src-data-app', Path(str(cfg) + '.before-logins').read_text())
        for ctx in ('src', 'tgt'):
            self.assertIn(f'--context {ctx} -n app delete rolebinding,role vks-migration-studio-data-app --ignore-not-found', calls)
            self.assertIn(f'--context {ctx} delete clusterrolebinding vks-migration-studio-data-app vks-migration-studio-data-app-pod-security --ignore-not-found', calls)
            self.assertIn(f'--context {ctx} -n vks-migration-studio-data delete secret/vks-migration-studio-data-app-token serviceaccount/vks-migration-studio-data-app --ignore-not-found', calls)
            # A namespace that is gone took its rights with it: nothing is asked of it.
            self.assertFalse([c for c in calls if c.startswith(f'--context {ctx} -n gone delete')])
        # Only what the login script created is deleted: no namespace, no workload, no volume, and not the shared role.
        deleted = ' '.join(c for c in calls if ' delete ' in c and not c.startswith('config '))
        for word in ('namespace/', 'delete namespace', 'pvc', 'deployment', 'clusterrole vks-migration-studio-data '):
            self.assertNotIn(word, deleted)
        self.assertNotIn(' apply ', ' '.join(calls)); self.assertNotIn(' create ', ' '.join(calls))

    def test_remove_says_when_a_cluster_refused_and_takes_no_other_option(self):
        r, d, cfg, calls = self.run_script('src', 'tgt', 'app', '--remove', prepare=lambda d: Path(d, 'deny-delete').touch())
        self.assertEqual(r.returncode, 1); self.assertIn('Not everything could be removed', r.stderr)
        r, d, cfg, calls = self.run_script('src', 'tgt', 'app', '--remove', '--allow-pod-security')
        self.assertEqual(r.returncode, 1); self.assertIn('--remove takes no other option', r.stderr); self.assertEqual(calls, [])

if __name__ == '__main__':
    unittest.main()
