(function(root){
'use strict';
const WORKLOADS=['Deployment','StatefulSet','DaemonSet','Job','CronJob','Pod','ReplicaSet'];
const id=r=>[r.metadata?.namespace||'cluster',r.kind,r.metadata?.name||'?'].join('/');
const pod=r=>r.kind==='CronJob'?r.spec?.jobTemplate?.spec?.template?.spec:r.kind==='Pod'?r.spec:r.spec?.template?.spec;
function sanitize(v,key='') { if(Array.isArray(v))return v.map(x=>sanitize(x)); if(v&&typeof v==='object'){const o={};for(const [k,x] of Object.entries(v)){if(['__proto__','data','stringData','binaryData','value','status','managedFields','last-applied-configuration'].includes(k)||k==='kubectl.kubernetes.io/last-applied-configuration')continue;o[k]=sanitize(x,k);}return o;}return v; }
function redactGitOps(r){
 // Same rule as collect.py: GitOps fields that commonly carry plaintext credentials.
 const spec=r&&typeof r.spec==='object'&&r.spec?r.spec:null;if(!spec)return r;
 if(r.kind==='HelmRelease'){delete spec.values;delete spec.postRenderers;}
 if(r.kind==='Kustomization'){delete spec.patches;if(spec.postBuild&&typeof spec.postBuild==='object')delete spec.postBuild.substitute;}
 if(r.kind==='ApplicationSet'){delete spec.generators;delete spec.templatePatch;}
 if(r.kind==='Application'||r.kind==='ApplicationSet')for(const s of [spec,spec.template?.spec].filter(x=>x&&typeof x==='object'))for(const src of [s.source,...(Array.isArray(s.sources)?s.sources:[])])if(src&&typeof src==='object'){for(const f of ['values','valuesObject','parameters','fileParameters'])if(src.helm&&typeof src.helm==='object')delete src.helm[f];for(const f of ['env','parameters'])if(src.plugin&&typeof src.plugin==='object')delete src.plugin[f];if(src.kustomize&&typeof src.kustomize==='object')delete src.kustomize.patches;}
 // OpenShift, same rule as collect.py: inline TLS keys and certificates on a Route; webhook secrets,
 // credentials in the Git URL and an inline Dockerfile on a BuildConfig.
 if(r.kind==='Route'&&spec.tls&&typeof spec.tls==='object'){delete spec.tls.key;for(const f of ['certificate','caCertificate','destinationCACertificate'])if(f in spec.tls)spec.tls[f]='[redacted]';}
 if(r.kind==='BuildConfig'){
  for(const t of Array.isArray(spec.triggers)?spec.triggers:[])if(t&&typeof t==='object')for(const hook of Object.values(t))if(hook&&typeof hook==='object')delete hook.secret;
  const source=spec.source&&typeof spec.source==='object'?spec.source:{};delete source.dockerfile;
  const git=source.git&&typeof source.git==='object'?source.git:{};
  if(typeof git.uri==='string')git.uri=git.uri.replace(/^([a-z+]+:\/\/)[^\/@]*@/,'$1');
  delete git.httpProxy;delete git.httpsProxy;
 }
 return r;
}
function normalize(raw){let items=Array.isArray(raw)?raw:raw.items; if(!Array.isArray(items))throw Error('Expected a Kubernetes List, an array of resources, or collector inventory with items.');items=items.flatMap(x=>x?.kind?.endsWith('List')&&Array.isArray(x.items)?x.items:[x]);if(items.length>30000)throw Error('Maximum 30,000 resources. Export a smaller namespace scope.');if(items.some(x=>!x||typeof x.kind!=='string'||!x.metadata?.name))throw Error('Each resource needs kind and metadata.name.');return {items:sanitize(items).map(redactGitOps),collection:sanitize(raw.collection||{}),sourceVersion:raw.sourceVersion||'Not supplied'};}
function analyze(raw,target={}){
const inv=normalize(raw),resources=inv.items,findings=[],edges=[],images=new Map(), workloads=resources.filter(r=>WORKLOADS.includes(r.kind)&&r.kind!=='ReplicaSet');
const add=(r,severity,category,title,evidence,action,validation)=>findings.push({id:'F'+String(findings.length+1).padStart(3,'0'),resource:r?id(r):'assessment',severity,category,title,evidence,action,validation:validation||'Target validation required',status:'Open'});
const link=(a,b,type,confidence='Declared')=>edges.push({from:id(a),to:b,type,confidence});
const same=(r,kind,name)=>resources.find(x=>x.kind===kind&&x.metadata?.name===name&&(x.metadata?.namespace||'default')===(r.metadata?.namespace||'default'));
add(null,'Unknown','Target','VKS target compatibility unverified',`Target profile: VKS ${target.release||'unspecified'}; Kubernetes ${target.kubernetes||'unspecified'}; ${target.cni||'unspecified CNI'}. Profile settings do not establish target compatibility. See the separate target comparison for inventory evidence; behavioral tests are still required.`,'Verify release support, installed controllers, storage classes, architecture and capacity against the actual target.');
add(null,'Unknown','Discovery','External dependency discovery is incomplete','API resources cannot prove application call paths, database use, latency, or hidden configuration dependencies. Values are omitted.','Add application-owner inventory and runtime telemetry; confirm retained or replaced external services.');
if(!inv.collection.complete)add(null,'Unknown','Discovery','Inventory coverage is not attested','No successful full collector coverage was supplied. Missing resources cannot be interpreted as absent.','Run the collector with appropriate read permissions; review failed resource queries.');
for(const e of inv.collection.errors||[])add(null,'Unknown','Discovery','Resource collection failed',`${e.resource}: ${e.reason||'Query failed'}`,'Resolve read access or API availability, collect again, and assess the coverage gap.');
const minor=Number((target.kubernetes||'').match(/^(?:v)?1\.(\d+)/)?.[1]);
for(const r of resources){
const m=r.metadata||{},a=m.annotations||{},p=pod(r),s=r.spec||{};
if((r.kind==='Ingress'&&['extensions/v1beta1','networking.k8s.io/v1beta1'].includes(r.apiVersion))||(r.kind==='PodSecurityPolicy')||(r.kind==='CronJob'&&r.apiVersion==='batch/v1beta1')){let removed=r.kind==='Ingress'?22:25;add(r,minor>=removed?'Blocker':'Review','APIs','Removed Kubernetes API in manifest',`${r.apiVersion} ${r.kind}; removed in Kubernetes 1.${removed}. Live API exports can hide old API versions still present in Git.`,'Update desired-state manifests and clients using the official deprecation guide.');}
if(p){
for(const c of [...p.containers||[],...p.initContainers||[],...p.ephemeralContainers||[]]){
if(c.image){const entry=images.get(c.image)||{image:c.image,workloads:[],policy:target.imagePolicy||'Reuse registry',verification:'Unverified'};entry.workloads.push(id(r));images.set(c.image,entry);link(r,'image:'+c.image,'Container image');}
if(c.securityContext?.privileged)add(r,'Review','Security','Privileged container requires approval',`Container ${c.name} requests privileged=true.`,'Validate workload necessity and destination admission rules; test a permitted and a denied example.');
for(const e of c.env||[]){const ref=e.valueFrom?.secretKeyRef||e.valueFrom?.configMapKeyRef;if(ref)link(r,`${m.namespace||'default'}/${e.valueFrom.secretKeyRef?'Secret':'ConfigMap'}/${ref.name}`,'Environment reference');}
for(const e of c.envFrom||[]){const ref=e.secretRef||e.configMapRef;if(ref)link(r,`${m.namespace||'default'}/${e.secretRef?'Secret':'ConfigMap'}/${ref.name}`,'Environment reference');}
if(c.resources?.limits?.['nvidia.com/gpu']||c.resources?.requests?.['nvidia.com/gpu'])add(r,'Review','Compute','GPU platform dependency',`Container ${c.name} requests nvidia.com/gpu.`,'Verify device plugin, drivers, GPU allocation mode and supported VKS node configuration.');
}
for(const v of p.volumes||[]){if(v.persistentVolumeClaim)link(r,`${m.namespace||'default'}/PersistentVolumeClaim/${v.persistentVolumeClaim.claimName}`,'Persistent data');if(v.secret)link(r,`${m.namespace||'default'}/Secret/${v.secret.secretName}`,'Secret mount');if(v.configMap)link(r,`${m.namespace||'default'}/ConfigMap/${v.configMap.name}`,'Configuration');if(v.hostPath)add(r,'Review','Storage','Node-local path dependency',`Volume ${v.name} uses hostPath ${v.hostPath.path}.`,'Replace or explicitly provision the path; determine whether it holds persistent state.');}
if(p.serviceAccountName){link(r,`${m.namespace||'default'}/ServiceAccount/${p.serviceAccountName}`,'Workload identity');}
if(p.nodeSelector||p.affinity||p.tolerations?.length)add(r,'Review','Compute','Scheduling constraints need mapping','Node selectors, affinity or tolerations exist in the pod specification.','Map target labels, taints and zones; validate placement and replica availability.');
if(p.hostNetwork)add(r,'Review','Network','Host networking dependency','hostNetwork=true.','Verify target routing, admission policy, port conflicts and isolation.');
if(r.kind!=='Pod'){const ms=mesh(resources.find(x=>x.kind==='Namespace'&&x.metadata?.name===(m.namespace||'default')),r.kind==='CronJob'?r.spec?.jobTemplate?.spec?.template?.metadata:r.spec?.template?.metadata);if(ms)add(r,'Review','Traffic','Service mesh membership',`Istio ${ms.mode} data plane${ms.waypoint?`; uses waypoint "${ms.waypoint}"`:''}. Mesh mTLS, authorization and routing apply to this workload.`,'Install Istio on the target (the VKS Istio package or an equivalent) with the same data-plane mode, label the target namespace, and migrate the VirtualServices, DestinationRules, AuthorizationPolicies and PeerAuthentications it relies on. Without a mesh, mTLS, authorization and routing behave differently.');}
const net=(r.spec?.template?.metadata?.annotations||m.annotations||{})['k8s.v1.cni.cncf.io/networks'];if(net)add(r,'Blocker','Network','Secondary network attachment requires mapping',String(net),'Map NAD, worker interfaces, VLAN, IPAM and supported destination topology; test interfaces and allowed/denied traffic.');
if(r.kind==='StatefulSet'||p.volumes?.some(v=>v.persistentVolumeClaim))add(r,'Review','Storage','Stateful migration needs a consistency plan','StatefulSet or persistent volume attachment detected.','Choose replication or application-consistent backup, set RPO/RTO, quiesce writes and define reverse synchronization before cutover.');
}
if(r.kind==='PersistentVolumeClaim') {link(r,'storageclass:'+(s.storageClassName??'default'),'Storage class');add(r,'Review','Storage','Storage class and data mapping required',`Class ${s.storageClassName??'default'}; modes ${(s.accessModes||[]).join(', ')}; request ${s.resources?.requests?.storage||'unspecified'}.`,'Map to target CSI class; validate access mode, filesystem, volume capacity, snapshots and restore.');}
if(r.kind==='Ingress'||r.kind==='HTTPRoute'||r.kind==='Gateway'){add(r,'Review','Traffic','Gateway behavior needs target mapping',`Class ${s.ingressClassName||s.gatewayClassName||a['kubernetes.io/ingress.class']||'unspecified'}; annotations: ${Object.keys(a).join(', ')||'none'}.`,'Map routing, TLS, authentication, timeouts, rewrites and WAF behavior. Validate with route-level tests before DNS change.');for(const rule of s.rules||[])for(const path of rule.http?.paths||[]){const n=path.backend?.service?.name||path.backend?.serviceName;if(n)link(r,`${m.namespace||'default'}/Service/${n}`,'Ingress backend');}for(const rule of s.rules||[])for(const ref of rule.backendRefs||[])link(r,`${ref.namespace||m.namespace||'default'}/${ref.kind||'Service'}/${ref.name}`,'Route backend');for(const ref of s.parentRefs||[])link(r,`${ref.namespace||m.namespace||'default'}/${ref.kind||'Gateway'}/${ref.name}`,'Route parent');}
if(r.kind==='Service'){if(s.type==='LoadBalancer')add(r,'Review','Traffic','Load balancer integration must change',`LoadBalancer Service; annotation keys: ${Object.keys(a).join(', ')||'none'}.`,'Map target load balancer, address pools, health checks and internal/external exposure.');if(s.type==='ExternalName')link(r,'external:'+s.externalName,'External DNS dependency');if(s.selector)for(const w of workloads){const labels=w.spec?.template?.metadata?.labels||w.metadata?.labels||{};if((m.namespace||'default')===(w.metadata?.namespace||'default')&&Object.entries(s.selector).every(([k,v])=>labels[k]===v))link(r,id(w),'Label selector');}}
if(r.apiVersion?.startsWith('networking.istio.io/')&&['VirtualService','DestinationRule','Gateway','ServiceEntry'].includes(r.kind)){add(r,'Review','Traffic','Mesh traffic rules need target mapping',`${r.kind} ${m.name}${r.kind==='VirtualService'?`; hosts ${(s.hosts||[]).join(', ')||'none'}`:''}.`,'Migrate with the target mesh; check hosts, gateways, subsets, TLS modes and timeouts/retries; validate routing with mesh-level tests before cutover.');if(r.kind==='VirtualService')for(const h of meshDestinations(r)){const t=meshHost(h,m.namespace||'default');if(t&&resources.some(x=>x.kind==='Service'&&x.metadata?.name===t.name&&(x.metadata?.namespace||'default')===t.namespace))link(r,`${t.namespace}/Service/${t.name}`,'Mesh route');}}
if(r.kind==='ServiceAccount'&&Object.keys(a).some(k=>/eks.amazonaws.com|iam.gke.io|azure.workload/i.test(k)))add(r,'Blocker','Identity','Cloud workload identity needs replacement',`Provider identity annotation: ${Object.keys(a).filter(k=>/eks.amazonaws.com|iam.gke.io|azure.workload/i.test(k)).join(', ')}.`,'Identify permissions and token audiences; choose an approved target identity integration and test authorization.');
if(r.kind==='NetworkAttachmentDefinition')add(r,'Blocker','Network','NAD is infrastructure-specific','NetworkAttachmentDefinition detected; configuration payload omitted from sanitized export.','Inspect CNI configuration locally; map physical connectivity, IPAM and supported VKS integration.');
if(['NetworkPolicy','ClusterNetworkPolicy','GlobalNetworkPolicy','AntreaClusterNetworkPolicy','AntreaNetworkPolicy','CiliumNetworkPolicy','CiliumClusterwideNetworkPolicy','AuthorizationPolicy','PeerAuthentication','ConstraintTemplate','ClusterPolicy','Policy','ValidatingAdmissionPolicy'].includes(r.kind)||r.apiVersion?.startsWith('constraints.gatekeeper.sh/'))add(r,r.kind==='NetworkPolicy'?'Review':'Blocker','Security','Security behavior must be preserved',`${r.apiVersion} ${r.kind} discovered. Policy presence does not prove enforcement.`,'Provision compatible controller and translate intent where necessary. Record allow/deny, precedence, exclusions and audit tests.');
if(['RoleBinding','ClusterRoleBinding'].includes(r.kind)) {add(r,'Review','Identity','RBAC identities need review',`Role reference ${s.roleRef?.name||r.roleRef?.name||'?'}; ${(r.subjects||[]).length} subject(s).`,'Remap users/groups and service accounts; run SubjectAccessReview positive and negative tests.');for(const sub of r.subjects||[])if(sub.kind==='ServiceAccount')link(r,`${sub.namespace||m.namespace||'default'}/ServiceAccount/${sub.name}`,'RBAC subject');}
if(['Secret','ExternalSecret','SecretStore','ClusterSecretStore','SealedSecret'].includes(r.kind))add(r,'Review','Secrets','Secret integration needs target provisioning',`${r.kind} discovered. Secret values are not retained by this analyzer.`,'Provision credentials through the approved target secret provider; validate access without exporting secret values.');
if(['CustomResourceDefinition','ValidatingWebhookConfiguration','MutatingWebhookConfiguration'].includes(r.kind))add(r,'Review','Platform','Controller or webhook lifecycle dependency',`${r.kind} ${m.name}.`,'Identify owning controller, compatible target release, CRD schemas and conversion/admission webhook dependencies.');
if(['Application','ApplicationSet','HelmRelease','Kustomization'].includes(r.kind)||a['meta.helm.sh/release-name']||m.labels?.['app.kubernetes.io/managed-by']==='Helm'||m.labels?.['argocd.argoproj.io/instance']||a['argocd.argoproj.io/tracking-id'])add(r,'Review','GitOps','Desired-state ownership must be transferred','GitOps or Helm ownership metadata/resource detected.','Update repository overlays and destination credentials; control reconciliation during migration. Do not migrate live YAML as the sole source of truth.');
if(r.kind==='Namespace'&&Object.keys(m.labels||{}).some(k=>k.startsWith('pod-security.kubernetes.io/')))add(r,'Review','Security','Pod Security Admission settings detected',JSON.stringify(Object.fromEntries(Object.entries(m.labels).filter(([k])=>k.startsWith('pod-security.kubernetes.io/')))),'Preserve labels and verify cluster-level exemptions and allowed/denied pod behavior.');
if(['HorizontalPodAutoscaler','PodDisruptionBudget'].includes(r.kind))add(r,'Review','Availability','Availability and scaling prerequisites',`${r.kind} detected.`,'Validate metrics, replica floor, disruption allowance and target capacity under load.');
}
for(const img of images.values())if(!img.image.includes('@sha256:'))add(null,'Review','Images','Mutable image reference',img.image,'Resolve the source digest; copy or reuse under the chosen registry policy and verify platform, signatures and target pull access.');
const known=new Set(resources.map(id));for(const e of edges)if(!e.to.startsWith('image:')&&!e.to.startsWith('external:')&&!e.to.startsWith('storageclass:')&&!known.has(e.to))add(null,'Unknown','Dependencies','Referenced resource absent from inventory',`${e.from} → ${e.to}`,'Collect the missing resource or verify whether it exists out of scope.');
return {schemaVersion:1,generatedAt:new Date().toISOString(),sourceVersion:inv.sourceVersion,target,resources,workloads:workloads.map(id),images:[...images.values()],findings,edges,coverage:inv.collection,productionReady:false};
}
// Labels GitOps and Helm reconcilers use to claim ownership of a top-level object.
// app.kubernetes.io/instance is Argo CD's default tracking label (label tracking mode).
const OWNERSHIP_LABELS=['app.kubernetes.io/instance','app.kubernetes.io/managed-by','argocd.argoproj.io/instance','helm.sh/chart'];
function ownershipLabel(key){return OWNERSHIP_LABELS.includes(key)||/^(kustomize|helm|source)\.toolkit\.fluxcd\.io\//.test(key);}
/** Istio membership of a workload from its namespace and pod template labels/annotations: null, or {mode, waypoint}. */
function mesh(namespace,template){
const n=namespace?.metadata?.labels||{},l=template?.labels||{},a=template?.annotations||{};
// Sidecar injection as the Istio webhooks select it: never in a namespace labelled disabled; the pod
// label (not the annotation) opts in, and a false label or annotation opts out. Sidecar pods stay
// out of ambient, so sidecar is decided first; dataplane-mode=none opts out of ambient only.
const nsInject=n['istio-injection'],podOff=l['sidecar.istio.io/inject']==='false'||a['sidecar.istio.io/inject']==='false';
const sidecar=nsInject!=='disabled'&&!podOff&&(nsInject==='enabled'||!!n['istio.io/rev']||!!l['istio.io/rev']||l['sidecar.istio.io/inject']==='true');
const ambient=!sidecar&&l['istio.io/dataplane-mode']!=='none'&&(n['istio.io/dataplane-mode']==='ambient'||l['istio.io/dataplane-mode']==='ambient');
if(!sidecar&&!ambient)return null;
return {mode:sidecar?'sidecar':'ambient',waypoint:l['istio.io/use-waypoint']||n['istio.io/use-waypoint']||null};
}
/** Service names in namespace ns that an Istio destination host refers to, from a VirtualService in vsNs. */
function meshHost(host,vsNs){
if(typeof host!=='string'||!host||host.includes('*'))return null;
// Istio expands only names without a dot; otherwise a cluster Service is name.namespace.svc[.domain].
const parts=host.replace(/\.$/,'').split('.');
if(parts.length===1)return {namespace:vsNs,name:parts[0]};
if(parts.length>=3&&parts[2]==='svc')return {namespace:parts[1],name:parts[0]};
return null;
}
/** Every destination host of a VirtualService: routes, mirrors, TCP and TLS. */
function meshDestinations(vs){
const s=vs?.spec||{},out=[],dest=d=>{if(d&&typeof d==='object'&&typeof d.host==='string')out.push(d.host);};
for(const h of Array.isArray(s.http)?s.http:[]){for(const r of Array.isArray(h?.route)?h.route:[])dest(r?.destination);dest(h?.mirror);for(const m of Array.isArray(h?.mirrors)?h.mirrors:[])dest(m?.destination);}
for(const t of [...(Array.isArray(s.tcp)?s.tcp:[]),...(Array.isArray(s.tls)?s.tls:[])])for(const r of Array.isArray(t?.route)?t.route:[])dest(r?.destination);
return out;
}
root.MigrationEngine={analyze,normalize,sanitize,id,pod,ownershipLabel,mesh,meshHost,meshDestinations};if(typeof module!=='undefined')module.exports=root.MigrationEngine;
})(typeof window!=='undefined'?window:globalThis);
