#!/usr/bin/env node
// Test double for "python3 pilot-runner.py MODE ...": writes the receipt the real runner would,
// following <dirname KUBECONFIG>/scenario.json, and logs its arguments to calls.log.
const fs = require('node:fs'), path = require('node:path');
const dir = path.dirname(process.env.KUBECONFIG);
const args = process.argv.slice(2).filter(a => a !== '-I' && a !== '-B');
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(args) + '\n');
const [script, mode, ...rest] = args;
if (script.endsWith('velero-runner.py')) {
  // Test double for the Velero runner: scenario.velero is 'Refused' or 'Failed'; anything else passes.
  const o = k => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  const sc = fs.existsSync(path.join(dir, 'scenario.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8')) : {};
  const request = JSON.parse(fs.readFileSync(o('--request'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'velero-request.json'), JSON.stringify(request));
  const want = sc.velero === 'Refused' || sc.velero === 'Failed' ? sc.velero : 'Passed';
  fs.writeFileSync(o('--progress'), 'Backup InProgress');
  fs.writeFileSync(o('--out'), JSON.stringify({ kind: 'VeleroMoveResult', status: want, backup: request.name, ...(want === 'Passed' ? { restore: request.name } : { reason: want === 'Refused' ? 'Pods in namespace app on the source still use the claims: web-0.' : 'The restore ended as PartiallyFailed.' }),
    claims: request.claims.map(c => ({ ...c, uid: 's-' + c.name, ...(want === 'Passed' ? { targetUid: 't-' + c.name, outcome: 'restored' } : want === 'Failed' ? { outcome: 'missing' } : {}) })) }));
  process.exit(want === 'Passed' ? 0 : 1);
}
if (script.endsWith('cutover-runner.py')) {
  // Test double for the cutover runner: scenario.cutover maps a step to 'Refused' or 'Failed'; anything else passes.
  const o = k => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  const sc = fs.existsSync(path.join(dir, 'scenario.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8')) : {};
  const request = JSON.parse(fs.readFileSync(o('--request'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'cutover-' + mode + '-request.json'), JSON.stringify(request));
  const bad = (sc.cutover || {})[mode], want = bad === 'Refused' || bad === 'Failed' ? bad : 'Passed', ok = want === 'Passed';
  const restore = request.name + '-up-' + request.attempt;
  const reasons = { capture: 'The target has no backup location for the source\'s backups.', frozen: '2 Pods still run on the source: app/web-1, app/web-2.', bringup: 'The restore of the objects ended as PartiallyFailed (2 errors).', check: 'Not ready yet on the target: app/Deployment/web (0 of 1 ready).' };
  const receipt = { kind: 'CutoverResult', command: mode, status: want, ...(ok ? {} : { reason: reasons[mode] }),
    ...(mode === 'capture' && ok ? { backup: request.name + '-objects', items: 17, replicas: request.workloads.filter(w => w.kind !== 'CronJob' && w.kind !== 'DaemonSet').map(w => ({ ...w, replicas: 2 })) } : {}),
    ...(mode === 'bringup' && (ok || want === 'Failed') ? { restore, restoreWarnings: 1 } : {}),
    ...(mode === 'check' && ok ? { workloads: request.workloads.map(w => ({ ...w, desired: 2, ready: 2, expected: true })), targetClaims: request.claims.map(c => ({ ...c, phase: 'Bound' })), addresses: [{ namespace: request.namespaces[0], kind: 'Service', name: 'web', hosts: [], addresses: ['192.0.2.50'], ports: [443] }] } : {}) };
  fs.writeFileSync(o('--out'), JSON.stringify(receipt));
  process.exit(ok ? 0 : 1);
}
if (script.endsWith('rehearsal-runner.py')) {
  // Test double for the rehearsal runner: scenario.rehearsal maps a step to 'Refused', 'Failed' or (for up and check) 'NotReady'; anything else passes.
  const o = k => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  const sc = fs.existsSync(path.join(dir, 'scenario.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8')) : {};
  const request = JSON.parse(fs.readFileSync(o('--request'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'rehearsal-' + mode + '-request.json'), JSON.stringify(request));
  const bad = (sc.rehearsal || {})[mode], want = bad === 'Refused' || bad === 'Failed' ? bad : 'Passed', ok = want === 'Passed', ready = ok && bad !== 'NotReady';
  const sides = request.namespaces.map(n => n + '-rehearsal');
  const reasons = { up: want === 'Failed' ? 'Copy of the claims into app-rehearsal ended as PartiallyFailed (2 errors).' : 'Namespace app-rehearsal already exists on the target.', check: 'The cluster did not answer.', ended: 'Still on the target: app-rehearsal.' };
  const receipt = { kind: 'RehearsalResult', command: mode, status: want, namespaces: sides, ...(ok ? {} : { reason: reasons[mode] }),
    ...(mode === 'up' && want !== 'Refused' ? { started: true, backup: request.name + '-objects', ...(request.claims.length ? { dataBackup: request.name + '-data' } : {}), restores: [request.name + '-data'].concat(ok ? [request.name + '-up'] : []) } : {}),
    ...(mode !== 'ended' && ok ? { ready, workloads: request.workloads, ...(ready ? (mode === 'up' ? { readySeconds: 130 } : {}) : { waiting: 'Not ready yet in the rehearsal: app-rehearsal/Deployment/web (0 of 1 ready).' }) } : {}) };
  if (o('--progress')) fs.writeFileSync(o('--progress'), 'Snapshot of the claims on the target: in progress');
  fs.writeFileSync(o('--out'), JSON.stringify(receipt));
  process.exit(ok ? 0 : 1);
}
if (script.endsWith('data-runner.py')) {
  // Test double for the volume copy runner: the receipt follows scenario.json's "copy" (a list plays one entry per call).
  const o = k => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  const sc = fs.existsSync(path.join(dir, 'scenario.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8')) : {};
  const request = JSON.parse(fs.readFileSync(o('--request'), 'utf8'));
  if (mode === 'preflight') {
    // scenario.preflight maps a claim name to 'Refused'; everything else passes. Nothing is counted or logged.
    const bad = (sc.preflight || {})[request.source.claim] === 'Refused';
    fs.writeFileSync(o('--out'), JSON.stringify({ kind: 'VolumeCopyResult', phase: request.phase, status: bad ? 'Refused' : 'Passed', ...(bad ? { reason: 'Pods on the source still use the claim: web-0.' } : {}) }));
    process.exit(bad ? 1 : 0);
  }
  if (mode === 'verify') {
    // scenario.verify: 'Failed' makes the comparison differ; anything else matches.
    const bad = sc.verify === 'Failed';
    fs.writeFileSync(o('--out'), JSON.stringify({ kind: 'VolumeCopyResult', phase: 'verify', status: bad ? 'Failed' : 'Passed', ...(bad ? { reason: 'The target does not match the source: the files are the same in number but their contents differ. Run the copy again, then compare.' } : {}),
      verification: { source: { files: 3 }, target: { files: 3 }, contentMatches: !bad, ownershipMatches: bad ? null : true, unreadable: 0 }, checks: [], seconds: 2 }));
    process.exit(bad ? 1 : 0);
  }
  const f = path.join(dir, 'copy.count'), i = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;
  fs.writeFileSync(f, String(i + 1));
  let want = Array.isArray(sc.copy) ? sc.copy[Math.min(i, sc.copy.length - 1)] : sc.copy ?? 'Passed';
  fs.writeFileSync(path.join(dir, 'copy-request.json'), JSON.stringify(request));
  if (want === 'Crash') process.exit(1);
  const warn = want === 'Warn'; if (warn) want = 'Passed';
  fs.writeFileSync(o('--log'), '$ pv-migrate --source ' + request.source.claim + '\ncopied\n');
  fs.writeFileSync(o('--out'), JSON.stringify({ kind: 'VolumeCopyResult', phase: request.phase, status: want, ...(want === 'Passed' ? {} : { reason: want === 'Refused' ? 'Pods on the source still use the claim: web-0.' : 'pv-migrate reported a failure. See the log.' }),
    ...(request.relaxPodSecurity ? { podSecurity: [{ side: 'target', namespace: request.target.namespace, from: 'restricted', to: 'baseline', restored: !warn }] } : {}), ...(warn ? { warning: 'Pod Security was not put back on app (target).' } : {}),
    sourceClaimUid: 'src-claim', targetClaimUid: want === 'Refused' ? null : 'tgt-claim', targetCreated: want !== 'Refused' && !request.expect.targetClaimUid, live: request.phase === 'seed', deletedExtraneous: request.phase === 'final', seconds: 1.5, checks: [{ name: 'writers', ok: true, detail: '' }] }));
  process.exit(want === 'Passed' ? 0 : 1);
}
if (!script.endsWith('pilot-runner.py')) { process.stderr.write('fake python only runs pilot-runner.py'); process.exit(2); }
const opt = k => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
const scenario = fs.existsSync(path.join(dir, 'scenario.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8')) : {};
const plan = JSON.parse(fs.readFileSync(opt('--plan'), 'utf8'));
const receipt = opt('--receipt') ? JSON.parse(fs.readFileSync(opt('--receipt'), 'utf8')) : null;
const base = { schemaVersion: 1, binding: plan.binding, planRevision: plan.planRevision, workload: plan.workload, context: opt('--context'), clusterUID: plan.preflight.expectedClusterUID, observedAt: new Date().toISOString() };
const objects = plan.preflight.manifests.items.map(r => ({ kind: r.kind, name: r.metadata.name, namespace: r.metadata.namespace, uid: r.kind + '-uid' }));
// "Crash": the runner dies before its first save (deploy) or right after creating the empty output file.
if (scenario[mode] === 'Crash') { if (mode !== 'deploy') fs.writeFileSync(opt('--output'), ''); process.exit(1); }
let report;
// A list plays one entry per call, then repeats the last ("Terminating" is an inspection that finds objects still deleting).
const pick = v => { if (!Array.isArray(v)) return v; const f = path.join(dir, mode + '.count'); const i = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; fs.writeFileSync(f, String(i + 1)); return v[Math.min(i, v.length - 1)]; };
const picked = pick(scenario[mode]);
const terminating = picked === 'Terminating', orphaned = picked === 'Orphaned';
const want = terminating || orphaned ? 'ReviewRequired' : picked ?? ({ inspect: 'ReviewRequired', cleanup: 'Absent' }[mode] ?? 'Passed');
if (mode === 'validate' || mode === 'deploy') {
  const runId = receipt?.runId ?? require('node:crypto').randomUUID();
  report = { ...base, kind: 'PilotExecutionResult', runId, mode, status: want === 'Passed' ? 'Passed' : 'Failed', preflightPassed: true, created: [], uncertain: [] };
  if (mode === 'deploy' && want === 'Passed') report.created = objects;
  if (mode === 'deploy' && want === 'FailedCreated') { report.created = objects.slice(0, 1); report.error = 'Rollout failed or timed out'; }
  if (mode === 'deploy' && want === 'Hang') { fs.writeFileSync(opt('--output'), JSON.stringify({ ...report, status: 'Started', created: objects.slice(0, 1) })); setTimeout(() => {}, 1e9); return; }
} else if (mode === 'observe') {
  report = { ...base, kind: 'PilotObservationResult', runId: receipt.runId, status: want };
} else if (mode === 'inspect') {
  report = { ...base, kind: 'PilotInspectionResult', runId: receipt.runId, inspectionId: 'insp-' + Date.now(), status: want, rows: objects.map(o => ({ ...o, state: want === 'Absent' || orphaned ? 'Absent' : terminating ? 'Terminating' : 'Owned' })), dependents: orphaned ? [{ kind: 'Pod', name: 'web-1', state: 'Present' }] : [] };
} else if (mode === 'cleanup') {
  // Like the real runner: the confirmation must be the run ID on the target objects.
  const ok = opt('--confirm-run') === receipt.runId && rest.includes('--ack-external-state');
  report = { ...base, kind: 'PilotCleanupResult', runId: receipt.runId, status: ok ? want : 'Failed', rows: [], actions: ok ? objects.map(o => ({ ...o, outcome: 'Requested' })) : [], ...(ok ? {} : { error: 'Cleanup needs exact --confirm-run' }) };
}
fs.writeFileSync(opt('--output'), JSON.stringify(report));
process.exit(report.status === 'Passed' || report.status === 'Absent' || report.status === 'ReviewRequired' ? 0 : 1);
