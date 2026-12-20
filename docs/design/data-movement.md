# Data movement

Status: methods and recommender, and execution of direct copies (step 2), shipped in 1.4.0-alpha.1.
The remaining steps are under "Build order".

The methods follow the VKS validated migration playbook
([vmware/vks-validated-solutions, VKS-Migrations](https://github.com/vmware/vks-validated-solutions/tree/main/VKS-Migrations),
Apache-2.0) and its white papers. The Studio recommends one method per volume, says why, lists the
alternatives that are possible, and records the team's choice. The customer always chooses.

## The five methods

| # | Method | When | Data copied | Typical time |
|---|--------|------|-------------|--------------|
| 1 | Zero-copy adoption | Source volume is a vSphere disk (vSphere CSI, or a VKS volume) and source and target share a vCenter | Nothing | Minutes, independent of size |
| 2 | vMotion to the target vCenter, then adoption | As 1, but the target is on another vCenter | Disk blocks, by vMotion | Depends on vMotion throughput |
| 3 | Direct copy with pv-migrate | Any file volume the target cannot adopt | Files, rsync over SSH | Seed ahead of time; short final sync |
| 4 | Velero with S3 | Raw block volumes, very large volumes, no direct network path, or a backup is wanted anyway | Backup to S3, restore | Backup plus restore |
| 5 | Application replication | Databases and operators that replicate or back up their own data | By the application | Switch-over only |

Application replication is recommended first whenever the application is recognised: a volume copy
of a running database is not consistent.

### 1. Zero-copy adoption

- **vSphere CSI source** (OpenShift, upstream, Rancher on vSphere): the PersistentVolume's handle is
  the First Class Disk ID. Set reclaim policy `Retain`, scale the application to zero, confirm the
  disk is detached, then a `CnsRegisterVolume` in the target vSphere Namespace creates the
  Supervisor claim, and a static PersistentVolume in the target cluster uses it.
- **VKS source**: the handle is the name of a Supervisor claim, whose PersistentVolume holds the
  disk ID. The chain VKS PV -> Supervisor PVC -> Supervisor PV -> disk is rebuilt for the target
  cluster. Same Supervisor namespace: the Supervisor claim is reused, with a Supervisor snapshot
  protecting the disk while the source claim is removed. Another Supervisor namespace: a
  powered-off helper VM holds the disk as a deletion interlock, `govc volume.rm -keep` removes the
  old registration and keeps the disk, then `CnsRegisterVolume` registers it in the target
  namespace. The Supervisor PersistentVolume's reclaim policy is not changed in either case.

What the Studio does for this method today (1.4): for a VKS source whose target is in the same
Supervisor namespace it writes a runbook script per claim (`dist/adoption.js`), which the operator
runs stage by stage: discover, snapshot, remove-source, adopt, verify, cleanup, release-snapshot,
and restore-source for rollback. The engine runs none of it and holds no Supervisor or vCenter
login. This is the one method in which the source claim is deleted, so it stays in the operator's
hands; the other scenarios (another Supervisor namespace, another vCenter, non-VKS vSphere CSI
sources) are documented by the playbook and not yet written by the Studio.

### 2. vMotion to the target vCenter, then adoption

1. Stop the application and confirm the volume is detached.
2. Protect the disk (Retain for a vSphere CSI source; a Supervisor snapshot for a VKS source), then
   remove the source claim.
3. Create a powered-off helper VM on the source vCenter and attach the disk to it.
4. Move the helper VM, with the disk, to the target vCenter with cross-vCenter vMotion.
5. Detach the disk from the helper VM without deleting it; delete the helper VM.
6. Look the disk up again on the target vCenter (its ID is discovered again, never reused), register
   it with `CnsRegisterVolume`, and bind a static PersistentVolume in the target cluster.

### 3. Direct copy with pv-migrate

The source cluster pushes with rsync over SSH (TCP 22) to a temporary SSH endpoint behind a
LoadBalancer on VKS (`--strategies loadbalancer --rsync-push`). The source only needs outbound
reachability; nothing is opened on it. A first copy
runs while the application is live; a final sync runs after it is scaled to zero. Manifests move
separately (the Studio's own plan, or Velero).

### 4. Velero with S3

Velero with the CSI data mover on both clusters and S3-compatible storage both can reach (vSAN
object storage, MinIO).

## Which one is recommended

1. Recognised database or operator -> application replication.
2. vSphere disk, single writer, vSphere class on the target -> zero-copy adoption; if the project
   says the vCenters differ -> vMotion, then adoption.
3. Raw block volume, or larger than the direct-copy limit (200 GiB by default) -> Velero with S3.
4. Otherwise -> direct copy with pv-migrate.

Whether source and target share a vCenter cannot be read from a Kubernetes inventory. The operator
answers it once per project (Stateful data -> Source and target vCenter). Until answered, zero-copy
is recommended with a prompt to confirm.

## Safety rules (all methods)

- The engine changes nothing on the source, with one exception the operator must choose per copy:
  relaxing the namespace's Pod Security level to `baseline` while a copy runs, recorded in a journal
  first and put back afterwards.
- The source claim and its data are never modified by a copy; for adoption the disk is protected
  (Retain or snapshot) before any source object is removed.
- Source and target never mount the same disk at once.
- Nothing is forced and no finalizer is removed. A step that does not finish stops the run.
- The engine stores no credentials. Logins are created by scripts the operator runs.

## Build order

1. **Recommender and methods** (this release): the ladder above, the vCenter answer, links to the
   validated procedure for each method.
2. **Execute direct copies** (this release): a per-namespace data login on each cluster
   (`scripts/data-kubeconfig.sh`), a first copy while the application runs and a confirmed final
   copy as engine jobs (`dist/data-runner.py` runs pv-migrate 3.7.0), each attempt's checks and
   log kept, and a read-only comparison of source and target (file count, size, content hash,
   owners and modes). Application groups run a group's copies together. The operator scales the
   application.
3. **Orchestrate Velero with S3** (this release): per application group and one shot. A Velero
   login on each cluster, a read-only view of the source's backups on the target
   (`scripts/velero-source-location.sh`), then `dist/velero-runner.py` checks both sides, runs one
   Backup with snapshot data movement and one Restore of the claims, and maps StorageClasses with
   a resource modifier. Unit-tested; not yet proven end to end in CI.
4. **Zero-copy, assisted then executed**: generate the exact steps and verify each one (needs a
   Supervisor-namespace login); later run them.

The earlier idea of relaying data through the engine is dropped: it would make the engine a
bottleneck and a holder of data in transit.
