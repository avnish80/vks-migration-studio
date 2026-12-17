# Data movement, part 2: copying data (design for approval)

Status: **proposal**. Part 1 (shipped) recommends a method per volume and records decisions; it moves
nothing. Part 2 is the first time the engine writes to the **source** cluster and moves data between
clusters, so the decisions below need an owner's yes before any code.

## What part 2 does

A **data rehearsal** for one volume, or one consistency group: copy the source volume into a new
PersistentVolumeClaim on the target, repeat incremental syncs, verify the copy, and measure throughput.
It is a rehearsal: the source keeps running and keeps serving, and the final sync (writers stopped,
target takes over) stays behind the closed production gate, as today.

| Method | Part 2 | Why |
|---|---|---|
| File copy (rsync) | **Executed** by the engine | Simple, incremental, and what most small file volumes need |
| Backup and restore (Velero/Kopia) | **Orchestrated**: the engine runs `velero backup` on the source and `velero restore` on the target and tracks both | Velero must already be installed on both sides; the engine does not install it |
| vSphere volume adoption (FCD) | **Not yet**: checklist only | Needs vCenter or Supervisor credentials and has no copy to fall back on; a later part, after this one is proven |
| Application replication | **Not executed**: checklist and verification only | Databases replicate with their own tools; the engine records and checks, it does not run replication |

## How a rsync rehearsal works

1. **Validate** (read-only): the source claim is unchanged since the plan; the target class exists and
   has room (best effort); the target claim name is free; the network path works (step 3).
2. **Prepare the target**: create the target PVC (size ≥ source, mapped class, same volume mode) and a
   receiver Pod that mounts it, labelled with the run like pilots are.
3. **Start a sender on the source**: a Pod in the source namespace mounts the source claim
   **read-only**. For a ReadWriteOnce claim already in use, it is scheduled on the node that has it
   attached (the only way to share an RWO volume), so its reads are crash-consistent, not consistent.
4. **Copy**: rsync from sender to receiver over one of the paths below; then incremental passes on
   request, each recording bytes, files and duration (that measured throughput replaces the estimate).
5. **Verify**: file count and total size, plus checksums of a sample (all files below a size limit);
   results are evidence on the run.
6. **Clean up**: delete the sender and receiver Pods. Keep or delete the target PVC: the operator
   chooses, with the same typed confirmation as pilot clean-up. The source claim is never changed.

## Decisions for you

**1. Network path between the clusters** (the main choice)

- **A. Through the engine (recommended to start).** The engine opens `kubectl port-forward` to both
  helper Pods and relays the stream. No new network exposure on either cluster and nothing to
  open in firewalls, but throughput is limited by the engine's host and link (tens to low
  hundreds of MiB/s). Fits rehearsals and small volumes.
- **B. Direct, receiver exposed on the target.** The receiver gets a temporary LoadBalancer Service
  (an NSX/Avi VIP on VKS) restricted by `loadBalancerSourceRanges` to the source cluster's egress, and
  rsync runs over SSH with a one-time key. Fast, but it creates a temporary external endpoint and
  needs the source to reach the target VIP.
- **C. Through object storage.** Sender backs up to an S3 bucket (vSAN S3 or MinIO) with Kopia;
  receiver restores. No direct path between clusters; needs a bucket and credentials. This is close to
  what Velero does, so it overlaps with the Velero method.

**2. New permissions on the source** (a first write access there)

A per-namespace **data login** on the source that can create and delete Pods (only those labelled by
the engine), read PersistentVolumeClaims and port-forward to Pods. It cannot change or delete
claims or workloads. Same pattern as the pilot login: one service account per namespace, created by a
script you run, never by the engine. The pilot login on the target gains create/delete on
PersistentVolumeClaims in its namespace.

**3. Where the rehearsal sits**

- **A. Its own "Data rehearsal" run** on the Stateful data page, separate from workload pilots
  (recommended: data and app pilots have different timings and owners).
- **B. A step inside a StatefulSet pilot**: pilot the StatefulSet with copied data. Comes after A,
  since StatefulSet pilots do not exist yet.

## Safety rules (not up for decision)

- The source claim is mounted read-only and never modified, resized, snapshotted or deleted.
- Every object the engine creates carries the run label; clean-up deletes only recorded UIDs, as for
  pilots.
- A rehearsal never stops source writers and never repoints traffic; the final sync and cutover stay
  behind the closed production gate.
- Copies of a live volume are crash-consistent at best; the run says so, and application-level checks
  (for databases, their own tools) are required before data is trusted.
- Bytes are never logged or stored by the engine; only counts, sizes, timings and checksums.

## Proposed order

1. rsync rehearsal through the engine (path A), with the data login and run page.
2. Velero/Kopia orchestration (needs Velero on both sides; your lab has it on 9yfw).
3. Direct path B as an option for large volumes.
4. vSphere volume adoption, after a separate review of vCenter/Supervisor access.
