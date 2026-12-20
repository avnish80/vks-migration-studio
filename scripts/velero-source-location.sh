#!/usr/bin/env bash
# One-time setup per pair of clusters: gives the TARGET a read-only view of the SOURCE's Velero
# backups, so the target can restore what the source backed up. It creates one extra, read-only
# BackupStorageLocation on the target that points at the source's bucket and prefix and reuses the
# credentials of a backup location the target already has. Nothing is changed on the source, and the
# target's own backup location is left as it is.
#
# Usage:  scripts/velero-source-location.sh <source-context> <target-context> [name] [velero-namespace]
# Run it with administrator contexts. Both clusters must reach the same S3 store with the same
# credentials (as when both were connected to one bucket).
set -euo pipefail
usage="Usage: $0 <source-context> <target-context> [name] [velero-namespace]"
src="${1:?$usage}"; dst="${2:?$usage}"; name="${3:-studio-source}"; vns="${4:-velero}"
py() { python3 -c "import json,sys; $1" "${@:2}"; }
pick='d=json.load(sys.stdin)["items"]; a=[b for b in d if b.get("status",{}).get("phase")=="Available" and b.get("spec",{}).get("accessMode","ReadWrite")!="ReadOnly"]; a=[b for b in a if b["spec"].get("default")] or a
if len(a)!=1: sys.exit("Expected one writable, Available backup location, found %d: %s" % (len(a), ", ".join(b["metadata"]["name"] for b in a)))
print(json.dumps(a[0]))'
source_bsl=$(kubectl --context "$src" -n "$vns" get backupstoragelocations.velero.io -o json | py "$pick") || { echo "Source ($src): could not choose a backup location." >&2; exit 1; }
target_bsl=$(kubectl --context "$dst" -n "$vns" get backupstoragelocations.velero.io -o json | py "$pick") || { echo "Target ($dst): could not choose a backup location to take credentials from." >&2; exit 1; }
manifest=$(py '
s=json.loads(sys.argv[1]); t=json.loads(sys.argv[2])
if s["spec"].get("provider")!=t["spec"].get("provider"): sys.exit("Source and target use different providers.")
spec={"provider":s["spec"]["provider"],"objectStorage":s["spec"]["objectStorage"],"config":s["spec"].get("config") or {},"accessMode":"ReadOnly"}
for k in ("credential",):
    if t["spec"].get(k): spec[k]=t["spec"][k]
# The CA certificate for the S3 address, when one is set, comes with the source location.
print(json.dumps({"apiVersion":"velero.io/v1","kind":"BackupStorageLocation","metadata":{"name":sys.argv[3],"namespace":sys.argv[4],"labels":{"app.kubernetes.io/managed-by":"vks-migration-studio"}},"spec":spec}))
' "$source_bsl" "$target_bsl" "$name" "$vns")
echo "Source backups: $(printf '%s' "$source_bsl" | py 'd=json.load(sys.stdin)["spec"]; print("bucket", d["objectStorage"].get("bucket"), "prefix", d["objectStorage"].get("prefix") or "(none)")')"
printf '%s\n' "$manifest" | kubectl --context "$dst" apply -f -
echo "Waiting for the target to validate $name…"
for _ in $(seq 1 30); do
  phase=$(kubectl --context "$dst" -n "$vns" get backupstoragelocations.velero.io "$name" -o jsonpath='{.status.phase}' 2>/dev/null || true)
  [ "$phase" = Available ] && { echo "$name is Available on $dst (read-only). Backups made on $src will appear there within a minute or two."; exit 0; }
  sleep 4
done
echo "$name was created on $dst but is '$phase', not Available. Check that the target's credentials can read the source's bucket and prefix:" >&2
echo "  kubectl --context $dst -n $vns describe backupstoragelocations.velero.io $name" >&2
echo "Remove it with: kubectl --context $dst -n $vns delete backupstoragelocations.velero.io $name" >&2
exit 1
