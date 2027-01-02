const KEY = 'vks-migration-studio.token';

/** Reads ?token= from the sign-in link once, stores it, and removes it from the address bar. */
export function captureTokenFromUrl(): void {
  const url = new URL(window.location.href);
  const token = url.searchParams.get('token');
  if (!token) return;
  setToken(token);
  url.searchParams.delete('token');
  window.history.replaceState(null, '', url.pathname + (url.search || '') + url.hash);
}

// Kept in memory too, so sign-in still works for this page when storage is blocked.
export function getToken(): string | null {
  try { return window.localStorage.getItem(KEY) ?? memory; } catch { return memory; }
}
export function setToken(token: string): void {
  memory = token.trim();
  try { window.localStorage.setItem(KEY, memory); } catch { /* storage unavailable: token lives for this page only */ }
}
export function clearToken(): void {
  try { window.localStorage.removeItem(KEY); } catch { /* ignore */ }
  memory = null;
}
let memory: string | null = null;

/** Downloads an API response as a file (the token is sent as a header, so a plain link cannot do it). */
export async function download(path: string): Promise<void> {
  const token = getToken();
  let response: Response;
  try { response = await fetch(path, { headers: token ? { authorization: `Bearer ${token}` } : {} }); }
  catch { throw new ApiError(0, 'Cannot reach the engine. Check that the container is running.'); }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(response.status, typeof body.message === 'string' ? body.message : `Download failed (${response.status}).`);
  }
  const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'download';
  const url = URL.createObjectURL(await response.blob());
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export class ApiError extends Error {
  constructor(public status: number, message: string, /** A command that settles it, for the operator to run. */ public command?: string) { super(message); }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (init.body) headers.set('content-type', 'application/json');
  let response: Response;
  try { response = await fetch(path, { ...init, headers }); }
  catch { throw new ApiError(0, 'Cannot reach the engine. Check that the container is running.'); }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, typeof body.message === 'string' ? body.message : `Request failed (${response.status}).`, typeof body.command === 'string' ? body.command : undefined);
  return body as T;
}

export interface ProjectSummary { source: string | null; target: string | null; groups: number; archived: number; cutOver: number; cutoversOpen: number; inventoryAt: string | null; resources: number | null }
export interface Project { id: string; name: string; description: string; sourceClusterId: string | null; targetClusterId: string | null; createdAt: string; updatedAt: string; summary?: ProjectSummary }
export type Side = 'source' | 'target';
export interface KubeContext { name: string; cluster: string; server: string; namespace: string; current: boolean; registered: boolean }
export interface Cluster { id: string; contextName: string; name: string; role: Side; clusterUid: string | null; pilotContextName: string | null; lastSeenAt: string | null; lastError: string | null; createdAt: string }
export interface Prerequisite { resource: string; action: string; status: string }
export interface Plan { id: string; workloadId: string; workload: string; revision: string; createdAt: string; stale?: string | null; blockers: { resource: string; reason: string }[]; prerequisites: Prerequisite[]; settings: Record<string, unknown>; manifests: { items: unknown[] } }
export interface PilotInfo { workload: string; state: string; containers: { name: string; image: string; init: boolean }[]; plan: Plan | null; planInputs: { images?: Record<string, string>; serviceAccount?: string; settings?: Record<string, unknown> } | null; runs: { id: string; state: string; createdAt: string }[]; target: { name: string; pilotContext: string | null } | null }
export type RunAction = 'validate' | 'deploy' | 'observe' | 'inspect' | 'cleanup' | 'discard';
export interface RunStep { id: string; step: string; status: string; observedAt: string; summary: Record<string, unknown> }
export interface Run { id: string; runLabel: string; projectId: string; workloadId: string; workload: string; planId: string; revision: string; context: string; state: string; detail: string | null; actions: RunAction[]; closed: boolean; createdAt: string; updatedAt: string; steps: RunStep[]; job: { id: string; state: string; progress: string | null } | null }
export interface RunListItem { id: string; state: string; detail: string | null; workload: string; workloadId: string; projectId: string; projectName: string; createdAt: string; updatedAt: string }
export interface Job { id: string; type: string; projectId: string | null; state: 'Queued' | 'Running' | 'Succeeded' | 'Failed' | 'Paused'; attempts: number; progress: string | null; result: unknown; error: string | null; createdAt: string; updatedAt: string }
export interface Workload { /** No longer on the source at the last inventory. */ gone?: boolean; id: string; resource: string; kind: string; namespace: string; name: string; state: string; blockers: number; reviews: number; updatedAt: string; platform: string | null; platformDetected: string | null; platformOverride: 'app' | 'platform' | null }
export interface WorkloadList { snapshotId: string | null; findingsBySeverity: Record<string, number>; estateFindings: number; items: Workload[] }
export interface Finding { id: string; resource: string; severity: string; category: string; title: string; evidence: string; action: string; validation: string }
export interface WorkloadDetail extends Omit<Workload, 'blockers' | 'reviews' | 'updatedAt'> { findings: Finding[]; edges: { from: string; to: string; type: string }[] }
export interface Snapshot { id: string; side: Side; origin: 'collected' | 'imported' | 'demo'; resources: number; collectedAt: string; storedAt: string; context: string | null; coverage: { complete: boolean; queried: number; errors: { resource: string; reason: string }[] } }
export interface Diff { snapshotId: string; previousId: string | null; counts: Record<string, number>; rows: { id: string; change: string }[]; truncated: boolean }
export interface AuditEntry { seq: number; at: string; actor: string; action: string; subject: string; detail: Record<string, unknown> }
export interface Version { version: string; coreModules: string[] }

export interface VolumePlan {
  id: string; kind: string; namespace: string; name: string; request: string; gib: number | null; accessModes: string[]; volumeMode: string;
  sourceClass: string; driver: string | null; consumers: string[]; application: { name: string; how: string; evidence: string } | null;
  method: string; label: string; strategy: string; downtime: string; reasons: string[]; cautions: string[]; prerequisites: string[]; alternatives: string[];
  targetClass: { name: string; provisioner: string; why: string } | null; copyHours: number | null; reference?: string | null; vksSource?: boolean;
  decision: Record<string, string>; status: string; missing: string[]; blockers: string[]; unknowns: string[];
}
export interface CopyRunning { phase: string; startedAt: string; progress: { percent: number; bytes?: number; total?: number; bytesPerSecond?: number; secondsLeft?: number } | null;
  /** The nodes the copy's Pods run on, once they have started. */ nodes?: { source?: string; target?: string };
  /** Set when this pass runs at less than half the speed of the last one that worked. */ slow?: { bytesPerSecond: number; usualBytesPerSecond: number } | null }
/** One finished pass of a sync. */
export interface PassRecord { startedAt: string; status: string; seconds: number | null; bytes: number | null; sourceNode: string | null; targetNode: string | null }
export interface GroupSync {
  state: 'On' | 'Paused'; intervalMinutes: number; note: string | null; /** Why no pass is started right now. */ held: string | null; asOf: string | null;
  volumes: { claimId: string; copy: string | null; running: boolean; asOf: string | null; seconds: number | null; /** The longest of the last passes that worked. */ typicalSeconds?: number | null; /** Finished passes, newest first. */ passes?: PassRecord[]; failures: number; stuck: boolean; nextAt: string | null; problem: string | null }[];
  /** Target nodes the receiving copy Pod keeps off. */ avoidTargetNodes?: string[];
}
export interface AppGroup {
  id: string; name: string; scope: 'namespace' | 'multi'; namespace: string | null; namespaces: string[];
  members: { resource: string; namespace: string; kind: string; name: string; present: boolean; workloadId: string | null; state: string | null; blockers: number; reviews: number; plan?: { id: string; blockers: number } | null; run?: { id: string; state: string } | null }[];
  pilots?: Record<string, number>;
  summary: { workloads: number; missing: number; blocked: number; review: number; states: Record<string, number> };
  volumes: { count: number; gib: number; decided: number; byMethod: Record<string, number>; copies: Record<string, number>; items: { id: string; namespace: string; name: string; gib: number | null; method: string; suggested?: boolean; decided: boolean; copy: string | null; /** A copy of this volume that runs now: since when, and how far its log says it is. */ running?: CopyRunning | null }[] };
  /** The one command that creates every missing data login of the group and adds it to the engine's kubeconfig. */
  loginCommand?: string | null;
  /** Takes the group's data logins away again, when some exist. */ loginRemoveCommand?: string | null;
  logins: { namespace: string; side: string; context: string | null; present: boolean | null; command: string | null }[];
  cutover?: GroupCutoverView | null;
  rehearsal?: GroupRehearsalView | null;
  sync?: GroupSync | null;
  archivedAt?: string | null;
  pilotsPassed?: number;
  history?: { id: string; kind: string; state: string; at: string; note: string | null; /** How often in a row this ran with the same outcome; the time is the latest. */ times?: number }[];
  lastAction: { id: string; kind: string; state: 'Running' | 'Done' | 'Refused' | 'Failed'; at: string; finishedAt: string | null; note: string | null; items: { claimId: string; namespace: string; claim: string; outcome: string; message: string | null }[] } | null;
}
export interface GroupList { ungrouped: number; applications: number; items: AppGroup[]; veleroLogins?: { side: string; context: string; present: boolean; command: string }[] }
export interface GroupSuggestion { name: string; scope: 'namespace' | 'multi'; namespace: string | null; namespaces: string[]; members: string[]; reason: string }
export interface CopyVerification { status: string; at: string; reason: string | null; warning: string | null; contentMatches?: boolean; ownershipMatches?: boolean | null; unreadable?: number; source?: { files?: number; bytes?: number }; target?: { files?: number; bytes?: number } }
export interface VolumeCopy {
  id: string; projectId: string; claimId: string; namespace: string; claim: string; targetClass: string; options: { nonRoot: boolean; relaxPodSecurity?: boolean; strategy: 'loadbalancer' | 'nodeport' };
  state: string; detail: string | null; verification?: CopyVerification | null; attempts: number; seededAt: string | null; createdAt: string; updatedAt: string; actions: string[];
  logins: { side: string; context: string; present: boolean; command: string }[]; log: string[];
  history: { n: number; phase: string; status: string; startedAt: string; finishedAt: string | null; reason: string | null; seconds: number | null; targetCreated: boolean | null; deletedExtraneous?: boolean | null; podSecurity?: { side: string; namespace: string; from: string | null; to: string; restored: boolean; note?: string }[]; checks?: { name: string; ok: boolean; detail: string }[] }[];
}
export interface StoragePlan {
  sourceSnapshotId: string | null; targetSnapshotId: string | null; copyMiBps: number; rsyncMaxGiB?: number; vcenter?: 'same' | 'different' | null; strategies: string[];
  targetClasses: { name: string; provisioner: string; default: boolean }[]; totals: Record<string, { volumes: number; gib: number }>;
  gaps: { resource: string; reason: string }[]; groups: unknown[]; orphanedDecisions?: string[]; rows: VolumePlan[];
}

export interface AdoptionRunbook {
  claimId: string; ok: boolean; reasons: string[]; reference: string; decided: string | null;
  facts: { namespace: string; claim: string; volume: string | null; supervisorClaim: string | null; size: string | null; fsType: string; consumers: string[] } | null;
  filename?: string; script?: string; cautions?: string[];
  settings?: { sourceContext: string | null; targetContext: string | null; supervisorContext: string | null; supervisorNamespace: string | null; snapshotClass: string; targetNamespace: string; targetClaim: string };
  stages?: { stage: string; title: string; detail: string; command: string }[];
}

export interface SourceProfile {
  snapshotId: string | null; collectedAt?: string;
  platform?: { id: string; label: string; confidence: 'high' | 'medium' | 'low'; evidence: string[]; infrastructure: string | null; kubernetesVersion: string | null; platformVersion: string | null };
  summary?: { blockers: number; reviews: number; info: number; findings: number };
  groups?: { key: string; severity: 'Blocker' | 'Review' | 'Info'; area: string; title: string; action: string; count: number; namespaces: string[]; resources: { resource: string | null; detail: string }[] }[];
  byNamespace?: Record<string, { blockers: number; reviews: number; info: number }>;
  coverage?: string[]; truncated?: boolean;
}

/** Whether the target has what a group needs, from the two inventories. */
export interface ReadinessCheck { id: string; area: 'Platform' | 'Storage' | 'Network' | 'Security'; title: string; status: 'pass' | 'missing' | 'review' | 'note'; detail: string; /** What to do, in words. */ fix?: string; /** Commands the operator may run; nothing else is shown as one. */ commands?: string[] }
export interface NetworkEntry { id: string; namespace: string; kind: string; name: string; how: string; hosts: string[]; ports: number[]; tls: string[]; class: string | null; /** Set when the address belongs to something outside the group (a mesh's or another namespace's gateway). */ via?: string | null; source: string[]; target: string[] | null; notes: string[] }
export interface NetworkRecord { host: string; now: string[]; then: string[] | null; via?: string | null; type: 'A' | 'CNAME' | null; through: string }
export interface IngressOnTarget { id: string; class: string | null; status: 'same' | 'default' | 'absent' | 'unnamed'; servedBy: string | null; suggest: string | null; settings: { annotation: string; how: 'annotation' | 'httpproxy' | 'service' | 'none'; to: string }[] }
export interface GroupNetworkView { source: boolean; sourceAsOf: string | null; targetAsOf?: string | null; targetSeenAt: string | null; translation?: { classes: { name: string; controller: string; isDefault: boolean }[]; ingresses: IngressOnTarget[]; how: Record<string, string> } | null; namespaces: string[]; observed: boolean; entries: NetworkEntry[]; records: NetworkRecord[]; outbound: { namespace: string; name: string; how: string; to: string }[]; warnings: { id: string; title: string; detail: string; /** 'act' is to settle before the cutover; 'know' is to be aware of. */ level?: 'act' | 'know' }[]; summary: { entries: number; hosts: number; outbound: number; known: number; own?: number; act?: number } }
export interface GroupReadinessView { source: boolean; target: boolean; namespaces: string[]; workloads: number; checks: ReadinessCheck[]; summary: { pass: number; missing: number; review: number; note: number }; ready: boolean; sourceAsOf: string | null; targetAsOf: string | null }
/** A rehearsal of the group's cutover in side namespaces on the target. Open until its state is Ended. */
export interface GroupRehearsalView {
  id: string; state: 'Starting' | 'Ready' | 'NotReady' | 'Failed' | 'Ended'; startedAt: string; closedAt: string | null; namespaces: string[];
  ready: { at: string; seconds: number | null } | null; waiting: string | null; reason: string | null; workloads: number | null; nothingLeft: boolean; look: string[]; cleanup: string[];
}
export interface GroupCutoverView {
  id: string; state: 'Open' | 'Completed' | 'RolledBack' | 'Abandoned' | 'StartedOver'; source: 'velero' | 'gitops' | 'manual'; startedAt: string; closedAt: string | null; problem: string | null; next: string | null;
  stop?: string[];
  /** The group is only part of its namespaces. */
  partial?: boolean;
  managed?: { resource: string; by: 'operator' | 'flux' | 'argocd'; kind: string; name: string; namespace: string | null }[];
  steps: { key: string; title: string; status: 'done' | 'ready' | 'blocked' | 'not-needed'; blocked: string | null; detail: string | null; at: string | null }[];
  addresses: { namespace: string; kind: string; name: string; hosts: string[]; addresses: string[]; ports: number[]; internal?: string; monitoring?: boolean }[];
  rollback: string[];
}
