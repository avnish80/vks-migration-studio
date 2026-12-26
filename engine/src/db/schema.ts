import type { Generated } from 'kysely';

/** Table types for Kysely. Columns mirror docs/design/phase-1-engine.md section 3.3. */
export interface Database {
  projects: { id: string; name: string; description: string; source_cluster_id: string | null; target_cluster_id: string | null; settings: string; created_at: string; updated_at: string };
  clusters: { id: string; context_name: string; name: string | null; role: 'source' | 'target'; observed_uid: string | null; last_seen_at: string | null; last_error: string | null; retired_at: string | null; pilot_context_name: string | null; created_at: string };
  blobs: { hash: string; size: number; compressed: Buffer; created_at: string };
  snapshots: { id: string; project_id: string; side: 'source' | 'target'; origin: 'collected' | 'imported' | 'demo'; cluster_id: string | null; blob_hash: string; analysis_hash: string | null; resource_count: number; collected_at: string; stored_at: string; coverage: string };
  workloads: { id: string; project_id: string; resource_id: string; kind: string | null; namespace: string | null; name: string | null; snapshot_id: string | null; blockers: Generated<number>; reviews: Generated<number>; state: string; wave_id: string | null; updated_at: string; platform: string | null; platform_override: string | null };
  storage_decisions: { project_id: string; claim_id: string; decision: string; updated_at: string };
  groups: { id: string; project_id: string; name: string; scope: string; namespace: string | null; archived_at: string | null; created_at: string; updated_at: string };
  group_members: { group_id: string; project_id: string; resource_id: string };
  cutovers: { id: string; group_id: string; project_id: string; source: string; state: string; facts: string; created_at: string; updated_at: string; closed_at: string | null };
  group_actions: { id: string; group_id: string; project_id: string; kind: string; state: string; result: string; created_at: string; finished_at: string | null };
  rehearsals: { id: string; group_id: string; project_id: string; state: string; facts: string; created_at: string; updated_at: string; closed_at: string | null };
  group_syncs: { group_id: string; project_id: string; state: string; interval_minutes: number; claims: string; note: string | null; resumed_at: string; created_at: string; updated_at: string };
  copies: { id: string; project_id: string; claim_id: string; namespace: string; claim: string; target_class: string; options: string; state: string; detail: string | null; verification: Generated<string | null>; source_claim_uid: string | null; target_claim_uid: string | null; attempts: Generated<number>; seeded_at: string | null; created_at: string; updated_at: string };
  copy_attempts: { id: string; copy_id: string; n: number; phase: string; status: string; previous_state: string; receipt: string | null; started_at: string; finished_at: string | null };
  plans: { id: string; workload_id: string; project_id: string | null; input_hash: string; blob_hash: string; settings: string | null; blockers: Generated<number>; source_snapshot_id: string | null; target_snapshot_id: string | null; created_at: string };
  runs: { id: string; plan_id: string; workload_id: string; project_id: string | null; run_label: string; state: string; status_detail: string | null; lease_owner: string | null; heartbeat_at: string | null; created_at: string; updated_at: string };
  evidence: { id: string; run_id: string; kind: string; input_hash: string; blob_hash: string; observed_at: string };
  jobs: { id: string; type: string; project_id: string | null; payload: string; state: string; attempts: number; lease_owner: string | null; lease_until: string | null; progress: string | null; result: string | null; error: string | null; created_at: string; updated_at: string };
  audit: { seq: Generated<number>; at: string; actor: string; action: string; subject: string; detail: string };
}
