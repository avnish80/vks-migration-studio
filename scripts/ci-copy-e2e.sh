#!/usr/bin/env bash
# End-to-end volume copy between two real clusters (kind-source, kind-target), driven only through
# the engine API: decision, copy while the application runs, refused final copy, final copy. Used by CI.
set -euo pipefail
cd "$(dirname "$0")/.."
work="${COPY_E2E_WORK:-$(mktemp -d)}"; mkdir -p "$work"
TOKEN=$(printf 'e%.0s' $(seq 1 40)); A="Authorization: Bearer $TOKEN"; J='content-type: application/json'; U=http://127.0.0.1:18091/api
py() { python3 -c "import json,sys; d=json.load(sys.stdin); $1"; }
api() { local method=$1 path=$2; shift 2; curl -fsS -X "$method" -H "$A" -H "$J" "$U$path" "$@"; }
trap 'status=$?; if [ $status -ne 0 ]; then
  [ -n "${copy:-}" ] && api GET "/copies/$copy" | py "print(\"COPY\", d[\"state\"], d.get(\"detail\")); [print(\"ATTEMPT\", h[\"n\"], h[\"phase\"], h[\"status\"], h.get(\"reason\")) for h in d[\"history\"]]; [print(\"LOG\", l) for l in d[\"log\"][-25:]]" || true
  tail -5 "$work/engine.log" 2>/dev/null || true
  for c in kind-source kind-target; do kubectl --context $c -n app get pods,pvc,svc,jobs 2>&1 | tail -15 || true; done
fi' EXIT
wait_copy() {   # wait until the copy leaves its busy state; print the state
  for _ in $(seq 1 300); do
    s=$(api GET "/copies/$1" | py 'print(d["state"])')
    case "$s" in Seeding|Finalizing|Verifying) sleep 2;; *) echo "$s"; return;; esac
  done
  echo timeout
}
expect_copy() { local got; got=$(wait_copy "$1"); [ "$got" = "$2" ] || { echo "Expected $2, got $got"; exit 1; }; echo "copy: $2"; }
# The files in the target claim, read by a short-lived Pod (removed again, so the claim is free).
target_files() {
  kubectl --context kind-target -n app delete pod check --ignore-not-found --wait=true >/dev/null
  kubectl --context kind-target -n app run check --image=busybox:1.36 --restart=Never --overrides='{"spec":{"containers":[{"name":"check","image":"busybox:1.36","command":["sh","-c","cd /data && for f in $(find . -type f | sort); do echo \"$f=$(cat $f)\"; done"],"volumeMounts":[{"name":"d","mountPath":"/data"}]}],"volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"data"}}]}}' >/dev/null
  kubectl --context kind-target -n app wait --for=jsonpath='{.status.phase}'=Succeeded pod/check --timeout=180s >/dev/null
  kubectl --context kind-target -n app logs check
  kubectl --context kind-target -n app delete pod check --wait=true >/dev/null
}

echo "== Source application with a volume"
kubectl --context kind-source create namespace app
kubectl --context kind-target create namespace app
kubectl --context kind-source -n app apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: data }
spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: writer }
spec:
  replicas: 1
  selector: { matchLabels: { app: writer } }
  template:
    metadata: { labels: { app: writer } }
    spec:
      terminationGracePeriodSeconds: 1
      containers:
        - name: writer
          image: busybox:1.36
          command: [sh, -c, "mkdir -p /data/dir && echo one > /data/first.txt && echo old > /data/gone.txt && echo nested > /data/dir/n.txt && mkdir -m 700 /data/lost+found && sleep 86400"]
          volumeMounts: [{ name: d, mountPath: /data }]
      volumes: [{ name: d, persistentVolumeClaim: { claimName: data } }]
YAML
kubectl --context kind-source -n app rollout status deploy/writer --timeout=180s

echo "== Logins"
scripts/collector-kubeconfig.sh kind-source "$work/source.kc"
scripts/collector-kubeconfig.sh kind-target "$work/target.kc"
scripts/data-kubeconfig.sh kind-source app source "$work/source-data.kc" --allow-pod-security
scripts/data-kubeconfig.sh kind-target app target "$work/target-data.kc" --allow-pod-security
# The label permission covers this namespace only.
if kubectl --kubeconfig "$work/source-data.kc" auth can-i patch namespace/default -q; then echo "data login can patch another namespace"; exit 1; fi
kubectl --kubeconfig "$work/source-data.kc" auth can-i patch namespace/app -q || { echo "data login cannot patch its namespace"; exit 1; }
# The source data login must not be able to create claims or change workloads.
for verb in "create persistentvolumeclaims" "delete persistentvolumeclaims" "patch deployments.apps" "create deployments.apps" "create services" "delete pods" "create pods" "patch statefulsets.apps" "list nodes"; do
  if kubectl --kubeconfig "$work/source-data.kc" -n app auth can-i $verb -q; then echo "source data login can $verb"; exit 1; fi
done
for verb in "delete persistentvolumeclaims" "delete pods" "create pods"; do
  if kubectl --kubeconfig "$work/target-data.kc" -n app auth can-i $verb -q; then echo "target data login can $verb"; exit 1; fi
done
(umask 077; KUBECONFIG="$work/source.kc:$work/target.kc:$work/source-data.kc:$work/target-data.kc" kubectl config view --flatten > "$work/studio.kc")

echo "== Engine"
pv-migrate --version
KUBECONFIG="$work/studio.kc" STUDIO_DATA_DIR="$work/data" STUDIO_PORT=18091 STUDIO_TOKEN="$TOKEN" node engine/build/server.js > "$work/engine.log" 2>&1 &
for _ in $(seq 1 30); do curl -fsS $U/health >/dev/null 2>&1 && break; sleep 1; done
src=$(api POST /clusters -d '{"contextName":"kind-source","role":"source"}' | py 'print(d["id"])')
tgt=$(api POST /clusters -d '{"contextName":"kind-target","role":"target"}' | py 'print(d["id"])')
pid=$(api POST /projects -d '{"name":"copy-e2e"}' | py 'print(d["id"])')
api PATCH "/projects/$pid/clusters" -d "{\"sourceClusterId\":\"$src\",\"targetClusterId\":\"$tgt\"}" >/dev/null
for side in source target; do
  job=$(api POST "/projects/$pid/collect" -d "{\"side\":\"$side\"}" | py 'print(d["jobId"])')
  for _ in $(seq 1 120); do s=$(api GET "/jobs/$job" | py 'print(d["state"], d.get("error") or "")'); case "$s" in Succeeded*) break;; Failed*) echo "$side collection: $s"; exit 1;; esac; sleep 2; done
  echo "collected $side"
done

echo "== Decision and copy"
claim=app/PersistentVolumeClaim/data
api GET "/projects/$pid/storage" | py "r=next(x for x in d['rows'] if x['id']=='$claim'); print('recommended:', r['method']); sys.exit(0 if r['method']=='rsync-copy' else 1)"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "$A" -H "$J" "$U/projects/$pid/copies" -d "{\"claimId\":\"$claim\"}")
[ "$code" = 409 ] || { echo "a copy without a recorded decision was not refused ($code)"; exit 1; }
api PUT "/projects/$pid/storage" -d "{\"claimId\":\"$claim\",\"decision\":{\"targetClass\":\"standard\",\"strategy\":\"Rsync volume copy\"}}" >/dev/null
copy=$(api POST "/projects/$pid/copies" -d "{\"claimId\":\"$claim\",\"strategy\":\"nodeport\"}" | py 'print(d["id"])')

echo "== First copy, application running"
api POST "/copies/$copy/seed" -d '{}' >/dev/null
expect_copy "$copy" Seeded
label=$(kubectl --context kind-target -n app get pvc data -o jsonpath='{.metadata.labels.vks-migration-studio\.io/copy}')
[ "$label" = "$copy" ] || { echo "target claim label ($label) is not the copy id"; exit 1; }
files=$(target_files); echo "$files"
[ "$files" = "./dir/n.txt=nested
./first.txt=one
./gone.txt=old" ] || { echo "unexpected files after the first copy"; exit 1; }
for c in kind-source kind-target; do   # pv-migrate removed its temporary objects
  left=$(kubectl --context $c -n app get secrets,jobs,deployments,services -l app.kubernetes.io/name=pv-migrate -o name)
  [ -z "$left" ] || { echo "pv-migrate objects left on $c: $left"; exit 1; }
done

echo "== Changes on the source, then a final copy"
pod=$(kubectl --context kind-source -n app get pods -l app=writer -o jsonpath='{.items[0].metadata.name}')
kubectl --context kind-source -n app exec "$pod" -- sh -c 'echo two > /data/second.txt && rm /data/gone.txt && echo changed > /data/first.txt'
# While the application runs, the final copy is refused and nothing changes.
api POST "/copies/$copy/final" -d '{"confirmTarget":"app/data","writersStopped":true}' >/dev/null
expect_copy "$copy" Seeded
api GET "/copies/$copy" | py 'print("refused:", d["detail"]); sys.exit(0 if "Scale the application to zero" in (d["detail"] or "") else 1)'
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "$A" -H "$J" "$U/copies/$copy/final" -d '{"confirmTarget":"app/wrong","writersStopped":true}')
[ "$code" = 400 ] || { echo "a wrong confirmation was not refused ($code)"; exit 1; }
kubectl --context kind-source -n app scale deploy/writer --replicas=0
for _ in $(seq 1 60); do [ -z "$(kubectl --context kind-source -n app get pods -l app=writer -o name)" ] && break; sleep 2; done
api POST "/copies/$copy/final" -d '{"confirmTarget":"app/data","writersStopped":true}' >/dev/null
expect_copy "$copy" Copied
files=$(target_files); echo "$files"
[ "$files" = "./dir/n.txt=nested
./first.txt=changed
./second.txt=two" ] || { echo "unexpected files after the final copy"; exit 1; }
# The source is untouched: same claim, still Bound, the Deployment still there at zero.
[ "$(kubectl --context kind-source -n app get pvc data -o jsonpath='{.status.phase}')" = Bound ] || { echo "source claim is not Bound"; exit 1; }
api GET "/copies/$copy" | py '[print(h["n"], h["phase"], h["status"], h.get("seconds")) for h in reversed(d["history"])]'

echo "== Compare source and target: equal after the final copy, different after the target is changed"
api POST "/copies/$copy/verify" -d '{}' >/dev/null
expect_copy "$copy" Copied
api GET "/copies/$copy" | py 'v=d["verification"]; print("verify:", v["status"], v.get("source"), v.get("target"), v.get("reason")); sys.exit(0 if v["status"]=="Passed" and v["contentMatches"] and v["ownershipMatches"] and v["source"]["files"]==3 and v["unreadable"]==0 else 1)'
kubectl --context kind-target -n app run tamper --image=busybox:1.36 --restart=Never --overrides='{"spec":{"containers":[{"name":"tamper","image":"busybox:1.36","command":["sh","-c","echo tampered > /data/first.txt"],"volumeMounts":[{"name":"d","mountPath":"/data"}]}],"volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"data"}}]}}' >/dev/null
kubectl --context kind-target -n app wait --for=jsonpath='{.status.phase}'=Succeeded pod/tamper --timeout=180s >/dev/null
kubectl --context kind-target -n app delete pod tamper --wait=true >/dev/null
api POST "/copies/$copy/verify" -d '{}' >/dev/null
expect_copy "$copy" Copied
api GET "/copies/$copy" | py 'v=d["verification"]; print("verify after change:", v["status"], v.get("reason")); sys.exit(0 if v["status"]=="Failed" and v["contentMatches"] is False and "contents differ" in v["reason"] else 1)'
for c in kind-source kind-target; do
  left=$(kubectl --context $c -n app get jobs,pods -l app.kubernetes.io/name=studio-verify -o name)
  [ -z "$left" ] || { echo "comparison objects left on $c: $left"; exit 1; }
done
[ "$(kubectl --context kind-source -n app get pvc data -o jsonpath='{.status.phase}')" = Bound ] || { echo "source claim is not Bound"; exit 1; }

echo "== A second copy without root: the root-only lost+found on the source must not fail it"
copy=$(api POST "/projects/$pid/copies" -d "{\"claimId\":\"$claim\",\"strategy\":\"nodeport\",\"nonRoot\":true}" | py 'print(d["id"])')
api POST "/copies/$copy/seed" -d '{}' >/dev/null
expect_copy "$copy" Seeded

echo "== A root copy in restricted namespaces: refused as is, then run with Pod Security relaxed and put back"
kubectl --context kind-source label namespace app pod-security.kubernetes.io/enforce=restricted
kubectl --context kind-target label namespace app pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted
api POST "/copies/$copy/discard" -d '{}' >/dev/null
copy=$(api POST "/projects/$pid/copies" -d "{\"claimId\":\"$claim\",\"strategy\":\"nodeport\"}" | py 'print(d["id"])')
api POST "/copies/$copy/seed" -d '{}' >/dev/null
expect_copy "$copy" Ready
api GET "/copies/$copy" | py 'sys.exit(0 if "restricted Pod Security Standard" in (d["detail"] or "") else 1)'
api POST "/copies/$copy/discard" -d '{}' >/dev/null
copy=$(api POST "/projects/$pid/copies" -d "{\"claimId\":\"$claim\",\"strategy\":\"nodeport\",\"relaxPodSecurity\":true}" | py 'print(d["id"])')
api POST "/copies/$copy/seed" -d '{}' >/dev/null
expect_copy "$copy" Seeded
api GET "/copies/$copy" | py 'p=d["history"][0]["podSecurity"]; print(p); sys.exit(0 if len(p)==2 and all(x["restored"] and x["from"]=="restricted" for x in p) else 1)'
for c in kind-source kind-target; do
  level=$(kubectl --context $c get namespace app -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}')
  [ "$level" = restricted ] || { echo "Pod Security on $c is \"$level\" after the copy, not restricted"; exit 1; }
done
[ "$(kubectl --context kind-target get namespace app -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/warn}')" = restricted ] || { echo "another label of the namespace was changed"; exit 1; }

echo "== The same claim through its application group: final copy for the group"
gid=$(api POST "/projects/$pid/groups" -d '{"name":"writer","scope":"namespace","namespace":"app","members":["app/Deployment/writer"]}' | py 'print(d["id"])')
api POST "/groups/$gid/copies/prepare" -d '{"relaxPodSecurity":true}' | py 'print("prepare:", [(i["claim"], i["outcome"]) for i in d["items"]]); sys.exit(0 if d["items"] and d["items"][0]["outcome"]=="skipped" else 1)'
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "$A" -H "$J" "$U/groups/$gid/copies/final" -d '{"confirmGroup":"wrong","writersStopped":true}')
[ "$code" = 400 ] || { echo "a wrong group confirmation was not refused ($code)"; exit 1; }
api POST "/groups/$gid/copies/final" -d '{"confirmGroup":"writer","writersStopped":true}' >/dev/null
for _ in $(seq 1 90); do
  state=$(api GET "/projects/$pid/groups" | py 'print(d["items"][0]["lastAction"]["state"])')
  [ "$state" = Running ] || break; sleep 2
done
api GET "/projects/$pid/groups" | py 'a=d["items"][0]["lastAction"]; print("group final:", a["state"], a["note"], [(i["claim"], i["outcome"], i["message"]) for i in a["items"]]); sys.exit(0 if a["state"]=="Done" and a["items"][0]["outcome"]=="started" else 1)'
expect_copy "$copy" Copied
for c in kind-source kind-target; do
  level=$(kubectl --context $c get namespace app -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}')
  [ "$level" = restricted ] || { echo "Pod Security on $c is \"$level\" after the group copy, not restricted"; exit 1; }
done

echo "== Keep in sync: a running application that keeps replacing its files"
for c in kind-source kind-target; do kubectl --context $c label namespace app pod-security.kubernetes.io/enforce- >/dev/null; done
kubectl --context kind-source -n app apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: busy }
spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: churn }
spec:
  replicas: 1
  selector: { matchLabels: { app: churn } }
  template:
    metadata: { labels: { app: churn } }
    spec:
      terminationGracePeriodSeconds: 1
      containers:
        - name: churn
          image: busybox:1.36
          command: [sh, -c, "mkdir -p /data/parts && echo keep > /data/keep.txt && dd if=/dev/urandom of=/data/big bs=1M count=600 2>/dev/null; for i in $(seq 1 3000); do echo $i > /data/parts/p$i; done; n=3000; while true; do n=$((n+1)); echo $n > /data/parts/p$n; rm -f /data/parts/p$((n-3000)); done"]
          volumeMounts: [{ name: d, mountPath: /data }]
      volumes: [{ name: d, persistentVolumeClaim: { claimName: busy } }]
YAML
kubectl --context kind-source -n app rollout status deploy/churn --timeout=180s
job=$(api POST "/projects/$pid/collect" -d '{"side":"source"}' | py 'print(d["jobId"])')
for _ in $(seq 1 120); do s=$(api GET "/jobs/$job" | py 'print(d["state"])'); [ "$s" = Succeeded ] && break; sleep 2; done
g2=$(api POST "/projects/$pid/groups" -d '{"name":"churn","scope":"namespace","namespace":"app","members":["app/Deployment/churn"]}' | py 'print(d["id"])')
api POST "/groups/$g2/method" -d '{"method":"rsync-copy","targetClass":"standard"}' >/dev/null
# A node to keep off is passed to the real chart; one that does not exist leaves the Pod free to run anywhere.
api POST "/groups/$g2/sync" -d '{"intervalMinutes":5,"strategy":"nodeport","avoidTargetNodes":["no-such-node"]}' | py 'print("sync:", d["state"], d["held"], d["avoidTargetNodes"])'
sync() { api GET "/projects/$pid/groups" | py "g=next(x for x in d['items'] if x['id']=='$g2'); s=g['sync']; $1"; }
copy=$(api GET "/projects/$pid/copies" | py 'print(next(c["id"] for c in d["items"] if c["claim"]=="busy"))')
wait_pass() {   # wait for a pass that started after the one given; print when the target is from
  for _ in $(seq 1 150); do
    now=$(sync 'print(s["asOf"] or "", int(any(v["running"] for v in s["volumes"])), sum(v["failures"] for v in s["volumes"]))'); set -- "$1" $now
    if [ $# = 4 ] && [ "$2" != "$1" ] && [ "$3" = 0 ]; then echo "$2"; return; fi
    sleep 2
  done
  echo timeout
}
first=$(wait_pass none); echo "first pass: $first"; [ "$first" != timeout ] || { sync 'print(s)'; exit 1; }
sleep 2; api POST "/groups/$g2/sync/resume" -d '{}' >/dev/null   # sync now
second=$(wait_pass "$first"); echo "second pass: $second"; [ "$second" != timeout ] || { sync 'print(s)'; exit 1; }
api GET "/copies/$copy" | py '[print(h["n"], h["phase"], h["status"], h["seconds"], h["deletedExtraneous"]) for h in d["history"]]; print("rsync:", [l for l in d["log"] if "vanish" in l or "code " in l or "total size" in l][-6:]); sys.exit(0 if len(d["history"])>=2 and d["history"][0]["deletedExtraneous"] else 1)'
# What the real copy tool wrote. Where the receiving Pod ran is in every pass's record, a values file for the placement
# was passed, and no key is in a copy's files. A pass that ran long enough for the tool to follow it also has its
# progress reports in the log; whether one did depends on the runner's speed, so that part is shown, not required.
sync 'ps=s["volumes"][0]["passes"]; [print("pass record:", p) for p in ps]; sys.exit(0 if ps and all(p["targetNode"] and p["seconds"] for p in ps if p["status"]=="Passed") else 1)'
for log in "$work"/data/copies/"$copy"/*/copy.log; do
  echo "$log: followed=$(grep -c 'Job pod is running' "$log" || true) progress lines=$(grep -c 'progress.percentage=' "$log" || true)"
  grep -m2 'progress.percentage=' "$log" | cut -c1-300 || true
  grep -q -- '--helm-values' "$log" && ls "$(dirname "$log")"/placement-values.json >/dev/null
done
# The first pass carried the 600 MB file. If the tool followed it, the pass's record has about that amount, not the log's first or last figure.
first_log="$work/data/copies/$copy/1/copy.log"
if [ -f "$first_log" ] && grep -q 'progress.percentage=' "$first_log"; then
  sync 'p=s["volumes"][0]["passes"][-1]; print("first pass amount:", p["bytes"]); sys.exit(0 if p["bytes"] and 300_000_000 <= p["bytes"] <= 700_000_000 else 1)'
fi
if grep -rl 'PRIVATE KEY' "$work/data/copies"; then echo "a private key is in a copy's files"; exit 1; fi
# The files the application replaced must not pile up on the target: about 3000, not every one it ever wrote.
kubectl --context kind-target -n app run count --image=busybox:1.36 --restart=Never --overrides='{"spec":{"containers":[{"name":"count","image":"busybox:1.36","command":["sh","-c","ls /data/parts | wc -l"],"volumeMounts":[{"name":"d","mountPath":"/data"}]}],"volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"busy"}}]}}' >/dev/null
kubectl --context kind-target -n app wait --for=jsonpath='{.status.phase}'=Succeeded pod/count --timeout=180s >/dev/null
parts=$(kubectl --context kind-target -n app logs count | tr -d ' '); kubectl --context kind-target -n app delete pod count --wait=true >/dev/null
echo "files on the target after two passes: $parts"; [ "$parts" -ge 1000 ] && [ "$parts" -le 6000 ] || { echo "the target does not mirror the source"; exit 1; }

echo "== The switch: stop it, one final copy, compare"
api POST "/groups/$g2/sync/pause" -d '{}' >/dev/null
kubectl --context kind-source -n app scale deploy/churn --replicas=0
for _ in $(seq 1 60); do [ -z "$(kubectl --context kind-source -n app get pods -l app=churn -o name)" ] && break; sleep 2; done
api POST "/groups/$g2/copies/final" -d '{"confirmGroup":"churn","writersStopped":true}' >/dev/null
for _ in $(seq 1 90); do s=$(api GET "/copies/$copy" | py 'print(d["state"])'); [ "$s" = Copied ] && break; sleep 2; done
[ "$s" = Copied ] || { echo "the final copy ended as $s"; exit 1; }
api POST "/copies/$copy/verify" -d '{}' >/dev/null
expect_copy "$copy" Copied
api GET "/copies/$copy" | py 'v=d["verification"]; print("verify:", v["status"], v["source"]["files"], v["target"]["files"], v.get("reason")); sys.exit(0 if v["status"]=="Passed" and v["contentMatches"] and v["source"]["files"]>=3000 else 1)'
echo "Volume copy end to end: OK"
