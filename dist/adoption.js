(function(root){
'use strict';
/*
 * Assisted zero-copy adoption of a VKS volume by another VKS cluster in the SAME Supervisor namespace
 * (VKS validated migration playbook, VKS-to-VKS, scenario 1). Read-only: this module writes a runbook
 * script for one claim from the source inventory. The operator runs the script, one stage at a time,
 * with their own kubeconfig; the Studio's engine changes nothing on any cluster.
 *
 * The disk stays where it is. The Supervisor claim behind the source volume is protected with a
 * Supervisor VolumeSnapshot, the source VKS claim and PersistentVolume are removed, and a static
 * PersistentVolume in the target cluster then points at the same Supervisor claim.
 *
 * Not covered here (the playbook's other scenarios need vCenter access): a target cluster in another
 * Supervisor namespace, another Supervisor or vCenter, and sources that are not VKS clusters.
 */
const E=root.MigrationEngine||(typeof require!=='undefined'?require('./engine.js'):null);
const S=root.MigrationStorage||(typeof require!=='undefined'?require('./storage.js'):null);
const D=root.MigrationDataMover||(typeof require!=='undefined'?require('./datamover.js'):null);

const REFERENCE='https://github.com/vmware/vks-validated-solutions/blob/main/VKS-Migrations/VKS-to-VKS/examples/1-same-supervisor-and-namespace.md';
const STRATEGY='vSphere volume adoption (FCD)';
const VSPHERE='csi.vsphere.vmware.com';
const FCD_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME=/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
// A kubeconfig context name is written into the script only when it cannot change the script's meaning.
const CONTEXT=/^[A-Za-z0-9][A-Za-z0-9_.@:\/-]{0,199}$/;
const FSTYPE=/^[a-z0-9]{1,16}$/;
const MODES=['ReadWriteOnce','ReadWriteOncePod','ReadOnlyMany','ReadWriteMany'];
const list=v=>Array.isArray(v)?v:[];
const text=(v,re)=>typeof v==='string'&&re.test(v)?v:'';

const STAGES=[
 ['discover','Read the volume\'s chain and check it','Reads the source claim, its PersistentVolume, the Supervisor claim behind it and the disk ID, and stops if they differ from the inventory, if the Supervisor claim is not in the Supervisor namespace you gave, or if the target already has the claim. Changes nothing.'],
 ['snapshot','Protect the Supervisor claim with a snapshot','Run after the application is stopped. Checks that no Pod uses the claim and the volume is detached, then creates a Supervisor VolumeSnapshot and waits until it is ready.'],
 ['remove-source','Remove the source claim and its PersistentVolume','The only stage that deletes anything on the source. It asks you to type the claim\'s name, then deletes the source VKS claim and PersistentVolume and checks that the Supervisor claim and disk are still there and not being deleted.'],
 ['adopt','Create the claim on the target','Creates a static PersistentVolume in the target cluster that points at the same Supervisor claim, and the claim bound to it, and waits until it is Bound.'],
 ['verify','Look at the data on the target','Starts a Pod on the target that mounts the claim read-only and lists its files.'],
 ['cleanup','Remove the reader Pod','Deletes the reader Pod. Start the application on the target after this.'],
 ['release-snapshot','Delete the snapshot when rollback is no longer needed','Asks you to type the claim\'s name, checks that no delete of the original source volume is pending, then deletes the Supervisor snapshot.'],
 ['restore-source','Rollback: give the volume back to the source cluster','For use instead of "adopt", or after deleting the target claim: creates the static PersistentVolume and claim in the source cluster again. Refuses while the target still has the claim.'],
];

function refusal(reasons,facts){return {ok:false,reasons,facts:facts||null,reference:REFERENCE,strategy:STRATEGY};}

/**
 * The runbook for one claim. options: sourceContext, targetContext (kubeconfig context names on the
 * operator's machine), supervisorContext, supervisorNamespace (may be left for the operator to set),
 * snapshotClass, targetNamespace, targetClaim.
 */
function runbook(sourceRaw,claimId,options={}){
 const src=E.normalize(sourceRaw),items=src.items;
 const c=S.catalog(src).find(x=>x.id===claimId);
 if(!c)return refusal(['This claim is not in the latest source inventory. Collect the source again.']);
 if(c.kind!=='PersistentVolumeClaim')return refusal(['A runbook is written per bound claim, not for a StatefulSet\'s claim template. Open one of its claims.']);
 const rec=D.recommend(src,null,{}).rows.find(r=>r.id===claimId)||{};
 const pv=items.find(r=>r.kind==='PersistentVolume'&&r.metadata.name===c.sourceVolume);
 const driver=pv?.spec?.csi?.driver||null,handle=pv?.spec?.csi?.volumeHandle||null;
 const modes=list(pv?.spec?.accessModes).length?list(pv.spec.accessModes):list(c.accessModes);
 const facts={namespace:c.namespace,claim:c.name,volume:c.sourceVolume||null,driver,supervisorClaim:null,size:pv?.spec?.capacity?.storage||c.request||null,
  accessModes:modes,volumeMode:pv?.spec?.volumeMode||c.volumeMode||'Filesystem',fsType:pv?.spec?.csi?.fsType||'ext4',reclaimPolicy:pv?.spec?.persistentVolumeReclaimPolicy||null,consumers:list(rec.consumers)};
 const reasons=[];
 if(!pv)reasons.push('The claim\'s PersistentVolume is not in the inventory, so the Supervisor claim behind it is not known. Collect the source with a login that can read PersistentVolumes.');
 else if(driver!==VSPHERE)reasons.push(`The volume is not a vSphere CSI volume (driver: ${driver||'unknown'}). There is no vSphere disk to adopt; copy the data instead.`);
 else if(typeof handle!=='string'||!handle)reasons.push('The PersistentVolume has no volume handle.');
 else if(handle.startsWith('file:'))reasons.push('This is a vSAN file share, not a disk. Adoption does not apply; copy the files.');
 else if(FCD_ID.test(handle))reasons.push('The source is not a VKS cluster: its PersistentVolume names a vSphere disk directly. That is a different procedure (registering the disk with the target Supervisor), which this release does not write a runbook for.');
 else if(!NAME.test(handle))reasons.push('The Supervisor claim name read from the PersistentVolume is not a valid object name.');
 else facts.supervisorClaim=handle;
 if(pv&&facts.volumeMode!=='Filesystem')reasons.push('Raw block volume: the validated procedure covers file system volumes only.');
 if(modes.some(m=>m==='ReadWriteMany'||m==='ReadOnlyMany'))reasons.push('Shared volume (ReadWriteMany or ReadOnlyMany): the validated procedure covers single-writer disks only.');
 if(modes.some(m=>!MODES.includes(m)))reasons.push('The volume has an access mode this runbook does not know.');
 if(!NAME.test(c.namespace)||!NAME.test(c.name)||(c.sourceVolume&&!NAME.test(c.sourceVolume)))reasons.push('The claim, namespace or volume name is not a valid object name.');
 if(!FSTYPE.test(facts.fsType))reasons.push('The volume\'s file system type could not be read.');
 const targetNamespace=options.targetNamespace||c.namespace,targetClaim=options.targetClaim||c.name;
 if(!NAME.test(targetNamespace)||!NAME.test(targetClaim))reasons.push('The target namespace or claim name is not a valid object name.');
 const snapshotClass=options.snapshotClass||'volumesnapshotclass-delete';
 if(!NAME.test(snapshotClass))reasons.push('The snapshot class name is not a valid object name.');
 if(options.supervisorNamespace&&!NAME.test(options.supervisorNamespace))reasons.push('The Supervisor namespace is not a valid namespace name.');
 for(const k of ['sourceContext','targetContext','supervisorContext'])if(options[k]&&!CONTEXT.test(options[k]))reasons.push(`The ${k==='sourceContext'?'source':k==='targetContext'?'target':'Supervisor'} context name has characters that cannot be written into the script. Leave it empty and set it when you run the script.`);
 if(reasons.length)return refusal(reasons,facts);

 const v={ns:c.namespace,claim:c.name,pv:c.sourceVolume,sup:handle,dstNs:targetNamespace,dstClaim:targetClaim,
  src:text(options.sourceContext,CONTEXT),dst:text(options.targetContext,CONTEXT),supCtx:text(options.supervisorContext,CONTEXT),supNs:text(options.supervisorNamespace,NAME),
  snapClass:snapshotClass,fsType:facts.fsType,modes};
 const base=`adopt-${v.ns}-${v.claim}`.slice(0,120);
 const cautions=[
  'Use this only when the source and target clusters are in the same Supervisor namespace. The "discover" stage stops if the Supervisor claim is not in the namespace you give, and lists the clusters of that namespace so you can confirm both are there.',
  'The stage "remove-source" deletes the source claim and its PersistentVolume. The disk is kept by the Supervisor claim and the snapshot taken in the stage before.',
  'There is no second copy of the data. Take an independent, application-consistent backup first.',
  'The playbook describes this procedure as a proof of concept. Rehearse it with a disposable volume on your versions before using it for real data.',
  'Never remove finalizers or delete the snapshot to make a stage finish. If a stage stops, read its message and leave things as they are.',
 ];
 if(facts.consumers.length)cautions.push(`Stop these first and keep them stopped on the source: ${facts.consumers.join(', ')}. Both clusters must never mount the disk at once.`);
 return {ok:true,reasons:[],facts,reference:REFERENCE,strategy:STRATEGY,filename:base+'.sh',cautions,
  settings:{sourceContext:v.src||null,targetContext:v.dst||null,supervisorContext:v.supCtx||null,supervisorNamespace:v.supNs||null,snapshotClass:v.snapClass,targetNamespace:v.dstNs,targetClaim:v.dstClaim},
  stages:STAGES.map(([stage,title,detail])=>({stage,title,detail,command:`bash ${base}.sh ${stage}`})),
  script:script(v,base)};
}

function script(v,base){
 const snapshot=`${v.sup}-studio-adopt`.slice(0,253),dstPv=`studio-adopted-${v.dstNs}-${v.dstClaim}`.slice(0,253),srcPv=`studio-restored-${v.ns}-${v.claim}`.slice(0,253);
 const modes=v.modes.map(m=>`    - ${m}`).join('\n');
 // The static PersistentVolume and its claim, as in the validated example: no StorageClass, reclaim
 // policy Retain (deleting it later must never delete the Supervisor claim), handle = Supervisor claim.
 const volume=(pv,ns,claim)=>`apiVersion: v1
kind: PersistentVolume
metadata:
  name: ${pv}
  annotations:
    migration-studio.openai/adopted-from: "${v.ns}/${v.claim}"
spec:
  capacity:
    storage: \${SIZE}
  volumeMode: Filesystem
  accessModes:
${modes}
  persistentVolumeReclaimPolicy: Retain
  storageClassName: ""
  claimRef:
    namespace: ${ns}
    name: ${claim}
  csi:
    driver: ${VSPHERE}
    fsType: ${v.fsType}
    volumeHandle: "${v.sup}"
    volumeAttributes:
      type: "vSphere CNS Block Volume"
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${claim}
  namespace: ${ns}
  annotations:
    migration-studio.openai/adopted-from: "${v.ns}/${v.claim}"
spec:
  volumeMode: Filesystem
  accessModes:
${modes}
  storageClassName: ""
  volumeName: ${pv}
  resources:
    requests:
      storage: \${SIZE}`;
 return `#!/usr/bin/env bash
# Zero-copy adoption of ${v.ns}/${v.claim} by a VKS cluster in the SAME Supervisor namespace.
# Written by VKS Migration Studio from the source inventory. You run it; the Studio changes nothing.
# Procedure: ${REFERENCE}
#
# Run one stage at a time, in this order, and read what each prints:
#   bash ${base}.sh discover          reads and checks, changes nothing
#   (stop the application on the source and keep it stopped)
#   bash ${base}.sh snapshot          Supervisor snapshot that protects the disk
#   bash ${base}.sh remove-source     DELETES the source claim and PersistentVolume (asks first)
#   bash ${base}.sh adopt             creates the claim on the target
#   bash ${base}.sh verify            lists the files from a read-only Pod on the target
#   bash ${base}.sh cleanup           removes that Pod; then start the application on the target
#   bash ${base}.sh release-snapshot  only when rollback is no longer needed (asks first)
# Rollback, instead of "adopt" or after deleting the target claim:
#   bash ${base}.sh restore-source
#
# Never remove finalizers and never delete the snapshot to make a stage finish.
set -euo pipefail

# ---- Set these (or export them before running) ----------------------------------------------
SRC_CONTEXT="\${SRC_CONTEXT:-${v.src}}"        # kubeconfig context of the source VKS cluster
DST_CONTEXT="\${DST_CONTEXT:-${v.dst}}"        # kubeconfig context of the target VKS cluster
SUP_CONTEXT="\${SUP_CONTEXT:-${v.supCtx}}"        # kubeconfig context of the Supervisor
SUP_NS="\${SUP_NS:-${v.supNs}}"                  # the Supervisor namespace that holds BOTH clusters
SNAPSHOT_CLASS="\${SNAPSHOT_CLASS:-${v.snapClass}}"
READER_UID="\${READER_UID:-1000}"                 # user the reader Pod runs as; must be able to list the data
READER_IMAGE="\${READER_IMAGE:-busybox:1.36}"

# ---- Recorded from the inventory; the script stops if the clusters no longer match ----------
NS='${v.ns}'
CLAIM='${v.claim}'
EXPECT_PV='${v.pv}'
SUP_PVC='${v.sup}'
DST_NS='${v.dstNs}'
DST_CLAIM='${v.dstClaim}'
DST_PV='${dstPv}'
RESTORED_PV='${srcPv}'
SNAPSHOT='${snapshot}'
READER='studio-adoption-reader'
STATE="\${STATE:-./${base}.state}"

die() { echo "STOP: $*" >&2; exit 1; }
say() { echo "== $*"; }
src() { kubectl --context "$SRC_CONTEXT" "$@"; }
dst() { kubectl --context "$DST_CONTEXT" "$@"; }
sup() { kubectl --context "$SUP_CONTEXT" "$@"; }

settings() {
  command -v kubectl >/dev/null || die "kubectl is not installed."
  [ -n "$SRC_CONTEXT" ] && [ -n "$DST_CONTEXT" ] || die "Set SRC_CONTEXT and DST_CONTEXT."
  [ -n "$SUP_CONTEXT" ] && [ -n "$SUP_NS" ] || die "Set SUP_CONTEXT (the Supervisor's kubeconfig context) and SUP_NS (the Supervisor namespace of both clusters)."
  [ "$SRC_CONTEXT" != "$DST_CONTEXT" ] || die "Source and target contexts are the same."
  case "$READER_UID" in ''|*[!0-9]*) die "READER_UID must be a number." ;; esac
  [ "$READER_UID" -gt 0 ] || die "READER_UID must not be 0: the reader Pod does not run as root."
}

# Values found by "discover" are kept in a small file next to the script, so later stages use the
# same disk and Supervisor PersistentVolume that were checked.
load_state() {
  [ -f "$STATE" ] || die "Run the discover stage first ($STATE is missing)."
  SUP_PV=$(sed -n 's/^SUP_PV=//p' "$STATE"); FCD=$(sed -n 's/^FCD=//p' "$STATE"); SIZE=$(sed -n 's/^SIZE=//p' "$STATE")
  [ -n "$SUP_PV" ] && [ -n "$FCD" ] && [ -n "$SIZE" ] || die "$STATE is incomplete. Run the discover stage again."
  case "$SIZE" in *[!0-9A-Za-z.]*) die "$STATE holds an unexpected size." ;; esac
}

# The name of an object, or nothing when it does not exist. A failed query stops the script:
# an error is never read as "not there".
name_of() { local out; out=$("$@" --ignore-not-found -o name) || die "Could not query: $*"; printf '%s' "$out"; }

source_chain() {
  local pv handle
  pv=$(src -n "$NS" get pvc "$CLAIM" -o jsonpath='{.spec.volumeName}') || die "Could not read claim $NS/$CLAIM on the source."
  [ "$pv" = "$EXPECT_PV" ] || die "Claim $NS/$CLAIM is bound to '$pv', not $EXPECT_PV as in the inventory. Collect the source again and download a new runbook."
  handle=$(src get pv "$EXPECT_PV" -o jsonpath='{.spec.csi.volumeHandle}') || die "Could not read PersistentVolume $EXPECT_PV on the source."
  [ "$handle" = "$SUP_PVC" ] || die "PersistentVolume $EXPECT_PV points at '$handle', not $SUP_PVC as in the inventory."
}

supervisor_chain() {
  local phase pv deleting handle pvdeleting
  phase=$(sup -n "$SUP_NS" get pvc "$SUP_PVC" -o jsonpath='{.status.phase}') || die "Supervisor claim $SUP_NS/$SUP_PVC could not be read. If it is not in $SUP_NS, the clusters are not in the same Supervisor namespace and this procedure does not apply."
  pv=$(sup -n "$SUP_NS" get pvc "$SUP_PVC" -o jsonpath='{.spec.volumeName}') || die "Supervisor claim $SUP_NS/$SUP_PVC could not be read."
  deleting=$(sup -n "$SUP_NS" get pvc "$SUP_PVC" -o jsonpath='{.metadata.deletionTimestamp}') || die "Supervisor claim $SUP_NS/$SUP_PVC could not be read."
  [ "$phase" = "Bound" ] || die "Supervisor claim $SUP_NS/$SUP_PVC is $phase, not Bound."
  [ -z "$deleting" ] || die "Supervisor claim $SUP_NS/$SUP_PVC is being deleted. It cannot be reused. Do not remove finalizers."
  [ -z "\${SUP_PV:-}" ] || [ "$pv" = "$SUP_PV" ] || die "Supervisor claim is bound to '$pv', not $SUP_PV as first recorded."
  handle=$(sup get pv "$pv" -o jsonpath='{.spec.csi.volumeHandle}') || die "Supervisor PersistentVolume $pv could not be read (the login needs to read PersistentVolumes on the Supervisor)."
  pvdeleting=$(sup get pv "$pv" -o jsonpath='{.metadata.deletionTimestamp}') || die "Supervisor PersistentVolume $pv could not be read."
  [ -n "$handle" ] || die "Supervisor PersistentVolume $pv has no disk ID."
  [ -z "\${FCD:-}" ] || [ "$handle" = "$FCD" ] || die "Supervisor PersistentVolume $pv names disk '$handle', not $FCD as first recorded."
  [ -z "$pvdeleting" ] || die "Supervisor PersistentVolume $pv is being deleted. Do not remove finalizers."
  FOUND_SUP_PV="$pv"; FOUND_FCD="$handle"
}

stopped() {
  local users attached
  users=$(src -n "$NS" get pods -o jsonpath='{range .items[*]}{.metadata.name}{"="}{range .spec.volumes[*]}{.persistentVolumeClaim.claimName}{","}{end}{"\\n"}{end}') || die "Could not list Pods in $NS on the source."
  users=$(printf '%s\\n' "$users" | awk -F= -v c="$CLAIM" '{n=split($2,a,","); for(i=1;i<=n;i++) if(a[i]==c){print $1; break}}')
  [ -z "$users" ] || die "Pods still use claim $NS/$CLAIM on the source: $(echo $users). Stop the application first."
  attached=$(src get volumeattachments -o jsonpath='{range .items[*]}{.spec.source.persistentVolumeName}{"\\n"}{end}') || die "Could not list volume attachments on the source."
  if printf '%s\\n' "$attached" | grep -Fxq "$EXPECT_PV"; then die "The volume is still attached to a node on the source. Wait and run this stage again."; fi
}

target_free() {
  [ -n "$(name_of dst get namespace "$DST_NS")" ] || die "Namespace $DST_NS does not exist on the target. Create it first."
  [ -z "$(name_of dst -n "$DST_NS" get pvc "$DST_CLAIM")" ] || die "The target already has claim $DST_NS/$DST_CLAIM."
  [ -z "$(name_of dst get pv "$DST_PV")" ] || die "The target already has PersistentVolume $DST_PV."
}

snapshot_ready() {
  local ready
  ready=$(sup -n "$SUP_NS" get volumesnapshot "$SNAPSHOT" -o jsonpath='{.status.readyToUse}') || die "Supervisor snapshot $SUP_NS/$SNAPSHOT could not be read. Run the snapshot stage first."
  [ "$ready" = "true" ] || die "Supervisor snapshot $SUP_NS/$SNAPSHOT is not ready."
}

confirm() {
  local answer
  printf '%s\\nType %s to go on: ' "$1" "$NS/$CLAIM"
  read -r answer || true
  [ "$answer" = "$NS/$CLAIM" ] || die "Not confirmed. Nothing was changed."
}

stage_discover() {
  settings
  say "Source: $SRC_CONTEXT   Target: $DST_CONTEXT   Supervisor: $SUP_CONTEXT, namespace $SUP_NS"
  src cluster-info >/dev/null || die "The source cluster does not answer on context $SRC_CONTEXT."
  dst cluster-info >/dev/null || die "The target cluster does not answer on context $DST_CONTEXT."
  source_chain
  SUP_PV=""; FCD=""; supervisor_chain
  SIZE=$(src get pv "$EXPECT_PV" -o jsonpath='{.spec.capacity.storage}') || die "Could not read the size of PersistentVolume $EXPECT_PV."
  [ -n "$SIZE" ] || die "The source PersistentVolume has no size."
  target_free
  sup get volumesnapshotclass "$SNAPSHOT_CLASS" >/dev/null || die "Snapshot class $SNAPSHOT_CLASS was not found on the Supervisor. Set SNAPSHOT_CLASS."
  printf 'SUP_PV=%s\\nFCD=%s\\nSIZE=%s\\n' "$FOUND_SUP_PV" "$FOUND_FCD" "$SIZE" > "$STATE"
  printf '%-24s %s\\n' 'VKS claim:' "$NS/$CLAIM" 'VKS PersistentVolume:' "$EXPECT_PV" 'Size:' "$SIZE" \\
    'Supervisor claim:' "$SUP_NS/$SUP_PVC" 'Supervisor volume:' "$FOUND_SUP_PV" 'Disk ID:' "$FOUND_FCD" 'Target claim:' "$DST_NS/$DST_CLAIM"
  say "Clusters in Supervisor namespace $SUP_NS (BOTH the source and the target cluster must be listed):"
  sup -n "$SUP_NS" get clusters.cluster.x-k8s.io -o name 2>/dev/null || echo "   (could not list them with this login: confirm it yourself before going on)"
  say "Nothing was changed. Next: stop the application on the source, then run the snapshot stage."
}

stage_snapshot() {
  settings; load_state; source_chain; supervisor_chain; stopped
  sup -n "$SUP_NS" apply -f - <<EOF_SNAPSHOT
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: \${SNAPSHOT}
spec:
  volumeSnapshotClassName: \${SNAPSHOT_CLASS}
  source:
    persistentVolumeClaimName: \${SUP_PVC}
EOF_SNAPSHOT
  sup -n "$SUP_NS" wait --for=jsonpath='{.status.readyToUse}'=true "volumesnapshot/$SNAPSHOT" --timeout=10m || die "The snapshot did not become ready. Nothing else was changed."
  say "Snapshot $SUP_NS/$SNAPSHOT is ready. Next: the remove-source stage."
}

stage_remove_source() {
  settings; load_state; source_chain; supervisor_chain; stopped; snapshot_ready; target_free
  confirm "This DELETES claim $NS/$CLAIM and PersistentVolume $EXPECT_PV on the SOURCE cluster ($SRC_CONTEXT). The disk is kept by Supervisor claim $SUP_NS/$SUP_PVC and snapshot $SNAPSHOT."
  src -n "$NS" delete pvc "$CLAIM" --wait=true --timeout=5m || die "Deleting the source claim did not finish. Look at the claim and the CSI events. Do not remove finalizers and do not delete the snapshot."
  src delete pv "$EXPECT_PV" --ignore-not-found --wait=true --timeout=5m || die "Deleting the source PersistentVolume did not finish. Look at it and the CSI events. Do not remove finalizers and do not delete the snapshot."
  supervisor_chain
  say "The source claim is gone; Supervisor claim $SUP_NS/$SUP_PVC is still Bound to disk $FCD. Next: the adopt stage (or restore-source to roll back)."
}

source_gone() {
  [ -z "$(name_of src -n "$NS" get pvc "$CLAIM")" ] || die "The source still has claim $NS/$CLAIM. Run the remove-source stage first: both clusters must never hold the disk at once."
  [ -z "$(name_of src get pv "$EXPECT_PV")" ] || die "The source still has PersistentVolume $EXPECT_PV (it may still be deleting). Wait, and do not remove finalizers."
}

stage_adopt() {
  settings; load_state; supervisor_chain; source_gone; target_free
  dst apply -f - <<EOF_VOLUME
${volume('${DST_PV}','${DST_NS}','${DST_CLAIM}')}
EOF_VOLUME
  dst -n "$DST_NS" wait --for=jsonpath='{.status.phase}'=Bound "pvc/$DST_CLAIM" --timeout=5m || die "The target claim did not become Bound. Look at it with: kubectl --context $DST_CONTEXT -n $DST_NS describe pvc $DST_CLAIM"
  say "Claim $DST_NS/$DST_CLAIM is Bound on the target. It has no StorageClass: that is expected for an adopted volume. Next: the verify stage."
}

stage_verify() {
  settings; load_state
  [ -n "$(name_of dst -n "$DST_NS" get pvc "$DST_CLAIM")" ] || die "The target has no claim $DST_NS/$DST_CLAIM. Run the adopt stage first."
  dst -n "$DST_NS" apply -f - <<EOF_READER
apiVersion: v1
kind: Pod
metadata:
  name: \${READER}
spec:
  restartPolicy: Never
  securityContext:
    runAsNonRoot: true
    runAsUser: \${READER_UID}
    runAsGroup: \${READER_UID}
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: reader
      image: \${READER_IMAGE}
      command: ["sleep", "3600"]
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
      volumeMounts:
        - name: data
          mountPath: /data
          readOnly: true
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: \${DST_CLAIM}
        readOnly: true
EOF_READER
  dst -n "$DST_NS" wait --for=condition=Ready "pod/$READER" --timeout=5m || die "The reader Pod did not start. Look at it with: kubectl --context $DST_CONTEXT -n $DST_NS describe pod $READER"
  say "Files on the target (read-only), as user $READER_UID:"
  dst -n "$DST_NS" exec "$READER" -- ls -la /data || die "The volume is mounted but user $READER_UID cannot list it. Set READER_UID to the application's user and run this stage again."
  say "Compare this with what you expect. Next: the cleanup stage, then start the application on the target."
}

stage_cleanup() {
  settings
  dst -n "$DST_NS" delete pod "$READER" --ignore-not-found --timeout=5m
  say "The reader Pod is gone. Start the application on the target. Keep the snapshot until rollback is no longer needed."
}

stage_release_snapshot() {
  settings; load_state; supervisor_chain
  # The snapshot is what stops a pending delete of the original source volume from removing the disk.
  # It may go when that volume is gone (adopted, or given back to the source under a new
  # PersistentVolume), or when nothing was removed at all and the original claim is intact.
  if [ -n "$(name_of src get pv "$EXPECT_PV")" ]; then
    local pvdel claimpv claimdel
    pvdel=$(src get pv "$EXPECT_PV" -o jsonpath='{.metadata.deletionTimestamp}') || die "Could not read PersistentVolume $EXPECT_PV on the source."
    [ -z "$pvdel" ] || die "The source PersistentVolume $EXPECT_PV is still being deleted. Deleting the snapshot now could let that delete remove the disk. Keep the snapshot."
    [ -n "$(name_of src -n "$NS" get pvc "$CLAIM")" ] || die "The source still has PersistentVolume $EXPECT_PV without its claim. Deleting the snapshot now could let a pending delete remove the disk. Keep the snapshot."
    claimpv=$(src -n "$NS" get pvc "$CLAIM" -o jsonpath='{.spec.volumeName}') || die "Could not read claim $NS/$CLAIM on the source."
    claimdel=$(src -n "$NS" get pvc "$CLAIM" -o jsonpath='{.metadata.deletionTimestamp}') || die "Could not read claim $NS/$CLAIM on the source."
    [ "$claimpv" = "$EXPECT_PV" ] && [ -z "$claimdel" ] || die "The source claim $NS/$CLAIM is being deleted or no longer uses $EXPECT_PV. Keep the snapshot."
  fi
  confirm "This deletes Supervisor snapshot $SUP_NS/$SNAPSHOT. After this there is no rollback point for the adoption."
  sup -n "$SUP_NS" delete volumesnapshot "$SNAPSHOT" --timeout=5m
  say "The snapshot is deleted."
}

stage_restore_source() {
  settings; load_state; supervisor_chain
  [ -z "$(name_of dst -n "$DST_NS" get pvc "$DST_CLAIM")" ] || die "The target still has claim $DST_NS/$DST_CLAIM. Stop what uses it, then delete the claim and PersistentVolume $DST_PV on the target first (the PersistentVolume's policy is Retain, so the disk is kept)."
  [ -z "$(name_of dst get pv "$DST_PV")" ] || die "The target still has PersistentVolume $DST_PV. Delete it first (its policy is Retain, so the disk is kept)."
  [ -z "$(name_of src -n "$NS" get pvc "$CLAIM")" ] || die "The source already has claim $NS/$CLAIM. Nothing to restore."
  [ -z "$(name_of src get pv "$EXPECT_PV")" ] || die "The source still has PersistentVolume $EXPECT_PV (it may still be deleting). Wait, and do not remove finalizers."
  src apply -f - <<EOF_VOLUME
${volume('${RESTORED_PV}','${NS}','${CLAIM}')}
EOF_VOLUME
  src -n "$NS" wait --for=jsonpath='{.status.phase}'=Bound "pvc/$CLAIM" --timeout=5m || die "The restored source claim did not become Bound."
  say "Claim $NS/$CLAIM is back on the source, bound to the same disk. You can start the application there again."
}

case "\${1:-}" in
  discover) stage_discover ;;
  snapshot) stage_snapshot ;;
  remove-source) stage_remove_source ;;
  adopt) stage_adopt ;;
  verify) stage_verify ;;
  cleanup) stage_cleanup ;;
  release-snapshot) stage_release_snapshot ;;
  restore-source) stage_restore_source ;;
  *) sed -n '2,19p' "$0"; exit 2 ;;
esac
`;
}

root.MigrationAdoption={runbook,STAGES:STAGES.map(s=>s[0]),STRATEGY,REFERENCE};if(typeof module!=='undefined')module.exports=root.MigrationAdoption;
})(typeof window!=='undefined'?window:globalThis);
