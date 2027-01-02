(function(root){
'use strict';
/*
 * Is the target ready for a group? What the group's workloads need, read from the source inventory,
 * is compared with what the target inventory has. Read-only and from the inventories alone: nothing
 * is asked of a cluster, and neither inventory holds Secrets or ConfigMaps.
 *
 * Each check ends as:
 *   pass     the target has it
 *   missing  the target lacks it; the group would not come up, or would come up less protected
 *   review   the inventories cannot tell; the operator confirms
 *   note     worth knowing, nothing to do
 * The security checks are about parity: the move must not leave the application less protected
 * than it was. This is not a vulnerability scan.
 */
const E=root.MigrationEngine||(typeof require!=='undefined'?require('./engine.js'):null);
const WORKLOADS=['Deployment','StatefulSet','DaemonSet','CronJob','Job'];
const LEVELS=['restricted','baseline','privileged'];
const ENFORCE='pod-security.kubernetes.io/enforce';
// Capabilities a container may add and still be "baseline" (Kubernetes Pod Security Standards).
const BASELINE_CAPS=new Set(['AUDIT_WRITE','CHOWN','DAC_OVERRIDE','FOWNER','FSETID','KILL','MKNOD','NET_BIND_SERVICE','SETFCAP','SETGID','SETPCAP','SETUID','SYS_CHROOT']);
const RESTRICTED_VOLUMES=['configMap','csi','downwardAPI','emptyDir','ephemeral','persistentVolumeClaim','projected','secret'];
// Network policy kinds that only one network plug-in understands, by API group.
const VENDOR_POLICY={'crd.projectcalico.org':'Calico','projectcalico.org':'Calico','cilium.io':'Cilium','k8s.ovn.org':'OVN-Kubernetes','crd.antrea.io':'Antrea','policy.networking.k8s.io':'Admin network policy'};
const ROUTE_GROUPS=['projectcontour.io','gateway.networking.k8s.io','networking.istio.io','traefik.io','traefik.containo.us','route.openshift.io'];
// The product behind an API group, so that its kinds are one line and carry a name people know.
const PRODUCTS=[[/(^|\.)istio\.io$/,'Istio'],[/^projectcontour\.io$/,'Contour'],[/^gateway\.networking\.k8s\.io$/,'Gateway API'],[/(^|\.)keda\.sh$/,'KEDA'],[/\.toolkit\.fluxcd\.io$/,'Flux'],[/(^|\.)external-secrets\.io$/,'External Secrets Operator'],[/(^|\.)cert-manager\.io$/,'cert-manager'],[/^monitoring\.coreos\.com$/,'Prometheus Operator'],[/^traefik\.(io|containo\.us)$/,'Traefik'],[/\.openshift\.io$/,'OpenShift'],[/^velero\.io$/,'Velero'],[/^snapshot\.storage\.k8s\.io$/,'Volume snapshots'],[/^autoscaling\.k8s\.io$/,'Vertical Pod Autoscaler'],[/(^|\.)kyverno\.io$/,'Kyverno'],[/(^|\.)gatekeeper\.sh$/,'Gatekeeper'],[/^k8s\.cni\.cncf\.io$/,'Multus'],[/^(postgresql\.)?cnpg\.io$/,'CloudNativePG'],[/^kafka\.strimzi\.io$/,'Strimzi']];
const ARGO={Application:'Argo CD',ApplicationSet:'Argo CD',AppProject:'Argo CD',Rollout:'Argo Rollouts',AnalysisTemplate:'Argo Rollouts',AnalysisRun:'Argo Rollouts',Experiment:'Argo Rollouts'};
function product(group,kind){
 if(group==='argoproj.io')return ARGO[kind]||'Argo Workflows';
 const hit=PRODUCTS.find(([re])=>re.test(group||''));return hit?hit[1]:null;
}
const BUILT_IN=/^(v1|apps\/|batch\/|autoscaling\/|policy\/|networking\.k8s\.io\/|rbac\.authorization\.k8s\.io\/|storage\.k8s\.io\/|apiextensions\.k8s\.io\/|admissionregistration\.k8s\.io\/|scheduling\.k8s\.io\/|node\.k8s\.io\/|coordination\.k8s\.io\/|discovery\.k8s\.io\/|certificates\.k8s\.io\/|events\.k8s\.io\/)/;

const nsOf=r=>r.metadata?.namespace||'default';
const groupOf=api=>api&&api.includes('/')?api.split('/')[0]:'';
const plural=(n,one,many)=>n+' '+(n===1?one:(many||one+'s'));
const list=(a,max=4)=>a.slice(0,max).join(', ')+(a.length>max?' and '+(a.length-max)+' more':'');

/** The lowest Pod Security level that admits a Pod as it is written, and why not a lower one. */
function podLevel(p){
 const cs=[...(p.containers||[]),...(p.initContainers||[]),...(p.ephemeralContainers||[])],psc=p.securityContext||{},priv=[],base=[];
 if(p.hostNetwork)priv.push('uses the host network');if(p.hostPID)priv.push('shares the host\'s processes');if(p.hostIPC)priv.push('shares the host\'s IPC');
 if((p.volumes||[]).some(v=>v&&v.hostPath))priv.push('mounts a path of the node');
 for(const c of cs){const sc=c.securityContext||{},add=(sc.capabilities?.add||[]).map(x=>String(x).toUpperCase());
  if(sc.privileged===true)priv.push('runs a privileged container');
  if((c.ports||[]).some(x=>x&&x.hostPort))priv.push('opens a port on the node');
  const beyond=add.filter(x=>!BASELINE_CAPS.has(x));if(beyond.length)priv.push('adds the capability '+beyond[0]);
  const nonRoot=sc.runAsNonRoot??psc.runAsNonRoot,user=sc.runAsUser??psc.runAsUser;
  if(nonRoot!==true||user===0)base.push('may run as root');
  if(sc.allowPrivilegeEscalation!==false)base.push('does not forbid privilege escalation');
  if(!(sc.capabilities?.drop||[]).map(x=>String(x).toUpperCase()).includes('ALL'))base.push('does not drop all capabilities');
  if(add.some(x=>x!=='NET_BIND_SERVICE'))base.push('adds capabilities');
  if(!['RuntimeDefault','Localhost'].includes((sc.seccompProfile||psc.seccompProfile||{}).type))base.push('sets no seccomp profile');
 }
 if((p.volumes||[]).some(v=>v&&!Object.keys(v).some(k=>RESTRICTED_VOLUMES.includes(k))))base.push('uses a volume type the restricted level does not allow');
 if(priv.length)return {level:'privileged',why:[...new Set(priv)]};
 return base.length?{level:'baseline',why:[...new Set(base)]}:{level:'restricted',why:[]};
}

function registry(image){
 const first=String(image||'').split('/')[0];
 return String(image||'').includes('/')&&(first.includes('.')||first.includes(':')||first==='localhost')?first:'docker.io';
}

/**
 * check(source, target, members, options)
 *   members  resource ids of the group's workloads ("namespace/Kind/name")
 *   options  claims: [{namespace,name,targetClass}] the group's volumes and the class chosen for each
 *            sourceContext, targetContext: names used in the commands that are suggested
 */
function check(sourceRaw,targetRaw,members,options={}){
 const source=E.normalize(sourceRaw).items,want=new Set(members||[]);
 const workloads=source.filter(r=>WORKLOADS.includes(r.kind)&&want.has(E.id(r)));
 const namespaces=[...new Set(workloads.map(nsOf))].sort();
 if(!targetRaw)return {target:false,namespaces,workloads:workloads.length,checks:[],summary:{pass:0,missing:0,review:0,note:0},ready:false};
 const target=E.normalize(targetRaw).items,checks=[];
 const S=options.sourceContext||'<source-context>',T=options.targetContext||'<target-context>';
 const add=(area,id,title,status,detail,fix,commands)=>checks.push({id,area,title,status,detail,...(fix?{fix}:{}),...(commands&&commands.length?{commands}:{})});
 const names=(items,kind)=>new Set(items.filter(r=>r.kind===kind).map(r=>r.metadata.name));
 const inNs=r=>namespaces.includes(nsOf(r))&&r.metadata?.namespace;
 const served=new Set(Array.isArray(targetRaw.collection?.apiVersions)?targetRaw.collection.apiVersions:[]);
 const crds=target.filter(r=>r.kind==='CustomResourceDefinition');
 // An API is on the target when the cluster lists its group and version, or defines the kind.
 const has=(api,kind)=>BUILT_IN.test(api||'')||served.has(api)||crds.some(c=>c.spec?.group===groupOf(api)&&c.spec?.names?.kind===kind);
 const pods=workloads.map(r=>({r,p:E.pod(r)})).filter(x=>x.p);
 const targetNs=new Map(target.filter(r=>r.kind==='Namespace').map(r=>[r.metadata.name,r]));
 const sourceNs=new Map(source.filter(r=>r.kind==='Namespace').map(r=>[r.metadata.name,r]));

 // ---- Platform
 const created=namespaces.filter(n=>targetNs.has(n)),absent=namespaces.filter(n=>!targetNs.has(n));
 // A direct copy writes into the namespace before the group is brought up: for it, the namespace has to be there first.
 const needed=absent.filter(n=>(options.claims||[]).some(c=>c&&c.namespace===n&&c.copied===true));
 if(needed.length)add('Platform','namespaces','Namespaces','missing',plural(needed.length,'namespace')+' with volumes '+(needed.length===1?'is':'are')+' not on the target: '+list(needed)+'. A direct copy writes into the namespace, so it has to exist before the data stage; the data logins cannot be created without it either.','Create '+(needed.length===1?'it':'them')+' with the labels, quotas and policies '+(needed.length===1?'it needs':'they need')+', or let the login command do it with the source\'s Pod Security labels. This list is read from the target inventory: after the namespace is there, collect the target inventory again and compare again, and this line clears.',options.sourceContext&&options.targetContext?['scripts/group-logins.sh '+options.sourceContext+' '+options.targetContext+' '+needed.join(',')+' --allow-pod-security --create-target-namespaces']:null);
 else add('Platform','namespaces','Namespaces',absent.length?'note':'pass',absent.length?plural(absent.length,'namespace')+' not on the target yet: '+list(absent)+'. When the Studio brings the group up, Velero creates '+(absent.length===1?'it':'them')+' with the source\'s labels; with GitOps or your own deployment it is yours to create.':'On the target: '+list(created)+'.');

 // Operators: a workload that an operator made needs that operator, and so its API, on the target.
 const owners=new Map();
 for(const r of workloads)for(const o of Array.isArray(r.metadata?.ownerReferences)?r.metadata.ownerReferences:[]){
  if(!o||o.controller!==true||WORKLOADS.includes(o.kind)||BUILT_IN.test(o.apiVersion||''))continue;
  const k=o.apiVersion+' '+o.kind;if(!owners.has(k))owners.set(k,{api:o.apiVersion,kind:o.kind,of:[]});owners.get(k).of.push(E.id(r));
 }
 for(const o of owners.values()){const ok=has(o.api,o.kind);
  add('Platform','operator:'+o.api+'/'+o.kind,'Operator for '+o.kind,ok?'pass':'missing',ok?'The target serves '+o.kind+' ('+o.api+'), which manages '+list(o.of,3)+'. That the operator itself runs there is not visible in an inventory.':'The target does not have '+o.kind+' ('+o.api+'). On the source an operator creates '+list(o.of,3)+' from it; without the operator the group does not come up.',ok?null:'Install the operator that provides '+o.kind+' on the target, in the version the source runs, before the cutover. The Studio installs no operators.');
 }
 if(!owners.size)add('Platform','operators','Operators','pass','No workload of this group is created by an operator.');

 // Other custom objects in the group's namespaces that the target could not store.
 const custom=new Map();
 for(const r of source){
  if(!inNs(r)||BUILT_IN.test(r.apiVersion||'')||WORKLOADS.includes(r.kind))continue;
  const g=groupOf(r.apiVersion);if(VENDOR_POLICY[g])continue;
  const name=product(g,r.kind),key=name||g;
  if(!custom.has(key))custom.set(key,{name,key,kinds:new Map(),network:false});
  const c=custom.get(key),k=r.apiVersion+' '+r.kind;c.network=c.network||ROUTE_GROUPS.includes(g);
  if(!c.kinds.has(k))c.kinds.set(k,{api:r.apiVersion,kind:r.kind,n:0});c.kinds.get(k).n++;
 }
 for(const c of [...custom.values()].sort((a,b)=>a.key.localeCompare(b.key))){
  const kinds=[...c.kinds.values()].sort((a,b)=>a.kind.localeCompare(b.kind)),lost=kinds.filter(k=>!has(k.api,k.kind)),area=c.network?'Network':'Platform';
  const pk=k=>k.n===1?'1 '+k.kind:/[sxy]$/.test(k.kind)?k.n+' '+k.kind+' objects':k.n+' '+k.kind+'s',what=list(kinds.map(pk),6),apis=list([...new Set(lost.map(k=>k.api))].sort(),3),total=kinds.reduce((n,k)=>n+k.n,0);
  const part=lost.length<kinds.length?' ('+list(lost.map(k=>k.kind),6)+')':'';
  add(area,'api:'+c.key,c.name||c.key+' objects',lost.length?'missing':'pass',
   lost.length?what+' in the group\'s namespaces, and the target does not serve '+apis+part+'. '+(total===1&&!part?'It':'They')+' would be skipped when the group is brought up.':what+' in the group\'s namespaces; the target serves '+(kinds.length===1?kinds[0].api:'every one of these kinds')+'.'+(c.name?' That '+c.name+' itself runs there is not visible in an inventory.':''),
   lost.length?'Install '+(c.name||'what provides '+list(lost.map(k=>k.kind),6))+' on the target before the cutover'+(area==='Network'?', or plan how these routes are written for what the target has':'')+'. The Studio installs nothing.':null);
 }

 // Where the Pods may run.
 const nodes=target.filter(r=>r.kind==='Node'),unplaced=[],affine=[],extended=new Set();
 for(const {r,p} of pods){
  const sel=p.nodeSelector&&typeof p.nodeSelector==='object'?Object.entries(p.nodeSelector):[];
  if(sel.length&&nodes.length&&!nodes.some(n=>sel.every(([k,v])=>(n.metadata?.labels||{})[k]===v)))unplaced.push(E.id(r)+' ('+sel.map(([k,v])=>k+'='+v).join(', ')+')');
  if(p.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution)affine.push(E.id(r));
  for(const c of [...(p.containers||[]),...(p.initContainers||[])])for(const k of Object.keys({...(c.resources?.requests||{}),...(c.resources?.limits||{})}))if(k.includes('/')&&!k.startsWith('hugepages-'))extended.add(k);
 }
 if(unplaced.length)add('Platform','node-selector','Nodes the Pods ask for','missing','No node on the target has the labels these workloads select: '+list(unplaced,3)+'. Their Pods would stay Pending.','Label a node pool on the target accordingly, or change the selector for the target.');
 else if(pods.some(x=>x.p.nodeSelector&&Object.keys(x.p.nodeSelector).length))add('Platform','node-selector','Nodes the Pods ask for','pass','Every node selector of the group matches at least one node on the target.');
 if(affine.length)add('Platform','node-affinity','Node affinity','review',plural(affine.length,'workload')+' may only run on certain nodes ('+list(affine,3)+'). The Studio does not evaluate affinity rules: confirm that such nodes exist on the target.');
 if(extended.size)add('Platform','extended-resources','Special hardware','review','Pods ask for '+list([...extended].sort())+'. An inventory does not show what the target\'s nodes offer: confirm it.',null,['kubectl --context '+T+' describe nodes']);
 const classes=new Set(pods.map(x=>x.p.priorityClassName).filter(n=>n&&!String(n).startsWith('system-'))),runtimes=new Set(pods.map(x=>x.p.runtimeClassName).filter(Boolean));
 if(classes.size||runtimes.size)add('Platform','classes','Priority and runtime classes','review',[classes.size?'PriorityClass '+list([...classes].sort()):'',runtimes.size?'RuntimeClass '+list([...runtimes].sort()):''].filter(Boolean).join('; ')+'. These are not in the inventory: a Pod that names a class the target lacks is rejected.','Check that the target has them.',['kubectl --context '+T+' get priorityclass,runtimeclass']);
 const images=pods.flatMap(x=>[...(x.p.containers||[]),...(x.p.initContainers||[])].map(c=>c.image)).filter(Boolean),registries=[...new Set(images.map(registry))].sort();
 const pulls=[...new Set(pods.flatMap(x=>(x.p.imagePullSecrets||[]).map(s=>nsOf(x.r)+'/'+s.name)))].sort();
 if(registries.length)add('Platform','images','Image registries','note','Images come from '+list(registries,6)+'. The target\'s nodes must reach '+(registries.length===1?'it':'them')+'.'+(pulls.length?' Pull secrets used: '+list(pulls)+'. They arrive when the Studio brings the group up with Velero; with GitOps or your own deployment you create them. The Studio does not read Secrets, so it cannot check them.':''));

 // ---- Storage
 const targetClasses=names(target,'StorageClass');
 const claims=Array.isArray(options.claims)?options.claims:[];
 if(claims.length){
  const undecided=claims.filter(c=>!c.targetClass),gone=claims.filter(c=>c.targetClass&&!targetClasses.has(c.targetClass));
  if(gone.length)add('Storage','storage-class','StorageClass on the target','missing',plural(gone.length,'volume')+' chose a StorageClass the target does not have: '+list(gone.map(c=>c.namespace+'/'+c.name+' → '+c.targetClass),3)+'.','Choose again on the group\'s Data stage. The target has: '+(list([...targetClasses].sort(),6)||'none')+'.');
  else if(undecided.length)add('Storage','storage-class','StorageClass on the target','review',plural(undecided.length,'volume')+' of '+claims.length+' ha'+(undecided.length===1?'s':'ve')+' no method and class chosen yet.');
  else add('Storage','storage-class','StorageClass on the target','pass','Every volume\'s chosen class is on the target: '+list([...new Set(claims.map(c=>c.targetClass))].sort())+'.');
 }else add('Storage','storage-class','Volumes','pass','This group has no volumes.');

 // ---- Network
 const ingressClasses=names(target,'IngressClass'),ingresses=source.filter(r=>r.kind==='Ingress'&&inNs(r));
 if(ingresses.length){
  const cls=r=>r.spec?.ingressClassName||r.metadata?.annotations?.['kubernetes.io/ingress.class']||'';
  const lost=ingresses.filter(r=>cls(r)&&!ingressClasses.has(cls(r))),bare=ingresses.filter(r=>!cls(r));
  const defaults=target.filter(r=>r.kind==='IngressClass'&&r.metadata?.annotations?.['ingressclass.kubernetes.io/is-default-class']==='true');
  if(lost.length)add('Network','ingress-class','Ingress classes','missing',plural(lost.length,'Ingress','Ingresses')+(lost.length===1?' asks':' ask')+' for a class the target does not have: '+list([...new Set(lost.map(r=>nsOf(r)+'/'+r.metadata.name+' → '+cls(r)))],3)+'. No controller on the target would serve them.','The target has: '+(list([...ingressClasses].sort(),6)||'no IngressClass')+'. Install that controller, or rewrite the Ingresses for one the target has.');
  else if(bare.length&&!ingressClasses.size)add('Network','ingress-class','Ingress classes','missing',plural(bare.length,'Ingress','Ingresses')+(bare.length===1?' names':' name')+' no class, and the target has no ingress controller at all (no IngressClass): '+list(bare.map(r=>nsOf(r)+'/'+r.metadata.name),3)+'. '+(bare.length===1?'It':'They')+' would get no address there.','Install an ingress controller on the target before the cutover; Contour is the one VKS ships. The Studio installs nothing.');
  else if(bare.length&&!defaults.length)add('Network','ingress-class','Ingress classes','review',plural(bare.length,'Ingress','Ingresses')+(bare.length===1?' names':' name')+' no class and the target has no default IngressClass: '+list(bare.map(r=>nsOf(r)+'/'+r.metadata.name),3)+'.');
  else add('Network','ingress-class','Ingress classes','pass',plural(ingresses.length,'Ingress','Ingresses')+'; every class asked for is on the target.');
 }
 const gatewayClasses=names(target,'GatewayClass'),gateways=source.filter(r=>r.kind==='Gateway'&&groupOf(r.apiVersion)==='gateway.networking.k8s.io'&&inNs(r));
 const lostGw=gateways.filter(r=>r.spec?.gatewayClassName&&!gatewayClasses.has(r.spec.gatewayClassName));
 if(lostGw.length)add('Network','gateway-class','Gateway classes','missing',plural(lostGw.length,'Gateway')+(lostGw.length===1?' asks':' ask')+' for a class the target does not have: '+list(lostGw.map(r=>nsOf(r)+'/'+r.metadata.name+' → '+r.spec.gatewayClassName),3)+'.','The target has: '+(list([...gatewayClasses].sort(),6)||'no GatewayClass')+'.');
 const lbs=source.filter(r=>r.kind==='Service'&&inNs(r)&&r.spec?.type==='LoadBalancer');
 if(lbs.length||ingresses.length||gateways.length)add('Network','addresses','Addresses change','note',[lbs.length?plural(lbs.length,'LoadBalancer Service'):'',ingresses.length?plural(ingresses.length,'Ingress','Ingresses'):'',gateways.length?plural(gateways.length,'Gateway'):''].filter(Boolean).join(', ')+' will have new addresses on the target, and the group\'s outbound traffic will come from other addresses. DNS records, and allow-lists on firewalls and databases that name the source\'s addresses, are yours to change.');

 // ---- Security: the same protections on the target
 // 1. Rights that reach beyond the namespace are cluster-scoped objects, which a cutover does not move.
 const accounts=new Set(pods.map(x=>nsOf(x.r)+'/'+(x.p.serviceAccountName||x.p.serviceAccount||'default')));
 const binds=s=>s&&((s.kind==='ServiceAccount'&&accounts.has((s.namespace||'default')+'/'+s.name))||(s.kind==='Group'&&namespaces.some(n=>s.name==='system:serviceaccounts:'+n)));
 const tRoles=names(target,'ClusterRole'),tBindings=new Map(target.filter(r=>r.kind==='ClusterRoleBinding').map(r=>[r.metadata.name,r]));
 const wide=source.filter(r=>r.kind==='ClusterRoleBinding'&&(r.subjects||[]).some(binds)),lostWide=[],cmds=new Set();
 for(const b of wide){const role=b.roleRef?.name,t=tBindings.get(b.metadata.name);
  const same=t&&t.roleRef?.name===role&&(b.subjects||[]).filter(binds).every(s=>(t.subjects||[]).some(x=>x.kind===s.kind&&x.name===s.name&&(x.namespace||'')===(s.namespace||'')));
  if(same&&tRoles.has(role))continue;
  lostWide.push(b.metadata.name+' → ClusterRole '+role+(tRoles.has(role)?'':' (the role is missing too)'));
  cmds.add('kubectl --context '+S+' get clusterrolebinding '+b.metadata.name+(tRoles.has(role)?'':' clusterrole/'+role)+' -o yaml');
 }
 const local=source.filter(r=>r.kind==='RoleBinding'&&inNs(r)&&r.roleRef?.kind==='ClusterRole'&&!tRoles.has(r.roleRef.name));
 for(const b of local){lostWide.push('RoleBinding '+nsOf(b)+'/'+b.metadata.name+' uses ClusterRole '+b.roleRef.name+', which is missing');cmds.add('kubectl --context '+S+' get clusterrole '+b.roleRef.name+' -o yaml');}
 if(lostWide.length)add('Security','cluster-access','Cluster-wide access','missing','The group\'s service accounts have rights on the source that are not on the target: '+list(lostWide,3)+'. A cutover moves nothing cluster-scoped, so the application would be refused by the API where it is allowed today.','Review each on the source and create it on the target if it is still wanted.',[...cmds].slice(0,5));
 else add('Security','cluster-access','Cluster-wide access','pass',wide.length?plural(wide.length,'ClusterRoleBinding')+' of the group\'s service accounts '+(wide.length===1?'is':'are')+' on the target with the same role.':'The group\'s service accounts hold no cluster-wide rights on the source.');

 // 2. Pod Security: whether the target namespace admits the Pods as they are.
 for(const ns of namespaces){
  const mine=pods.filter(x=>nsOf(x.r)===ns).map(x=>({id:E.id(x.r),...podLevel(x.p)}));if(!mine.length)continue;
  const need=mine.reduce((m,x)=>Math.max(m,LEVELS.indexOf(x.level)),0),worst=mine.filter(x=>LEVELS.indexOf(x.level)===need);
  const why=need?worst[0].id+' '+worst[0].why.slice(0,2).join(' and '):'';
  const tl=targetNs.get(ns)?.metadata?.labels?.[ENFORCE],sl=sourceNs.get(ns)?.metadata?.labels?.[ENFORCE];
  const label='kubectl --context '+T+' label namespace '+ns+' '+ENFORCE+'='+LEVELS[need]+' --overwrite';
  const id='pod-security:'+ns,title='Pod Security in '+ns;
  if(!need)add('Security',id,title,'pass','Every Pod meets the restricted level, the strictest there is.');
  else if(targetNs.has(ns)){
   if(tl&&LEVELS.indexOf(tl)>=need)add('Security',id,title,'pass','The Pods need the '+LEVELS[need]+' level ('+why+'); the namespace on the target enforces '+tl+'.');
   else if(tl)add('Security',id,title,'missing','The Pods need the '+LEVELS[need]+' level ('+why+'), and the namespace on the target enforces '+tl+': they would be rejected.','Relabel the namespace on the target, or make the workload meet '+tl+'.',[label]);
   else add('Security',id,title,'review','The Pods need the '+LEVELS[need]+' level ('+why+'). The namespace on the target has no enforce label, so the cluster\'s default applies; on VKS that is restricted, which would reject them.','Label the namespace on the target.',[label]);
  }else if(sl&&LEVELS.indexOf(sl)>=need)add('Security',id,title,'pass','The Pods need the '+LEVELS[need]+' level ('+why+'). The source namespace enforces '+sl+', and that label comes with the namespace when the Studio brings the group up. If you create the namespace yourself, give it the same label.');
  else add('Security',id,title,'review','The Pods need the '+LEVELS[need]+' level ('+why+'), and the source namespace '+(sl?'enforces '+sl:'has no enforce label')+'. On the target the cluster\'s default applies unless the namespace is labelled; on VKS that is restricted, which would reject them.','Label the namespace once it exists on the target.',[label]);
 }

 // 3. Network policies: the standard ones travel; a plug-in's own do not.
 const standard=source.filter(r=>r.kind==='NetworkPolicy'&&groupOf(r.apiVersion)==='networking.k8s.io'&&inNs(r));
 const vendor=source.filter(r=>VENDOR_POLICY[groupOf(r.apiVersion)]&&groupOf(r.apiVersion)!=='policy.networking.k8s.io'),own=vendor.filter(inNs),global=vendor.filter(r=>!r.metadata?.namespace);
 const lostPolicies=own.filter(r=>!has(r.apiVersion,r.kind));
 if(lostPolicies.length)add('Security','network-policy','Network isolation','missing',plural(lostPolicies.length,'policy','policies')+' in the group\'s namespaces '+(lostPolicies.length===1?'is':'are')+' written for '+VENDOR_POLICY[groupOf(lostPolicies[0].apiVersion)]+' ('+list([...new Set(lostPolicies.map(r=>r.kind))])+'), which the target does not run. They cannot be created there'+(standard.length?'; only the '+plural(standard.length,'standard NetworkPolicy','standard NetworkPolicies')+' would arrive.':', so the group would arrive with no network isolation at all.'),'Rewrite them as Kubernetes NetworkPolicies (or Antrea policies on VKS) and apply those on the target before traffic is switched.');
 else if(standard.length||own.length)add('Security','network-policy','Network isolation','pass',[standard.length?plural(standard.length,'NetworkPolicy','NetworkPolicies')+' travel with the group\'s objects':'',own.length?plural(own.length,'plug-in policy','plug-in policies')+' the target also serves':''].filter(Boolean).join(', and ')+'. Antrea on VKS enforces them; with GitOps or your own deployment, make sure they are applied.');
 else add('Security','network-policy','Network isolation','note','The group\'s namespaces have no NetworkPolicy on the source, so there is none to lose. Nothing isolates them on either side.');
 if(global.length)add('Security','cluster-network-policy','Cluster-wide network policies','review','The source has '+plural(global.length,'cluster-wide policy','cluster-wide policies')+' ('+list([...new Set(global.map(r=>r.kind))])+') that may protect this group. They are not moved: check whether the target needs an equivalent.');

 // 4. Secrets that come from an outside store need the same connection on the target.
 const stores=new Set(source.filter(r=>r.kind==='ExternalSecret'&&inNs(r)&&r.spec?.secretStoreRef?.kind==='ClusterSecretStore'&&r.spec.secretStoreRef.name).map(r=>r.spec.secretStoreRef.name));
 if(stores.size){const tStores=names(target,'ClusterSecretStore'),lost=[...stores].filter(n=>!tStores.has(n)).sort();
  add('Security','secret-stores','Secrets from an outside store',lost.length?'missing':'pass',lost.length?'ExternalSecrets of this group read from '+plural(lost.length,'ClusterSecretStore')+' the target does not have: '+list(lost)+'. Their Secrets would not be created.':'Every ClusterSecretStore the group\'s ExternalSecrets read from is on the target: '+list([...stores].sort())+'.',lost.length?'Create the store on the target, with its own credentials to the outside system. It is cluster-scoped and is not moved.':null);
 }

 // 5. What the target enforces that the source did not.
 const policyKind=r=>['ClusterPolicy','ValidatingAdmissionPolicyBinding'].includes(r.kind)||groupOf(r.apiVersion)==='constraints.gatekeeper.sh';
 const had=new Set(source.filter(policyKind).map(r=>r.kind+'/'+r.metadata.name)),fresh=target.filter(r=>policyKind(r)&&!had.has(r.kind+'/'+r.metadata.name));
 if(fresh.length)add('Security','admission','Admission policies on the target','review','The target enforces '+plural(fresh.length,'admission policy','admission policies')+' the source does not have ('+list([...new Set(fresh.map(r=>r.kind))].sort())+'). They may reject or change this group\'s objects. A rehearsal shows whether the group is admitted.');

 const summary={pass:0,missing:0,review:0,note:0};for(const c of checks)summary[c.status]++;
 return {target:true,namespaces,workloads:workloads.length,checks,summary,ready:summary.missing===0};
}

root.MigrationReadiness={check,podLevel,registry};if(typeof module!=='undefined')module.exports=root.MigrationReadiness;
})(typeof window!=='undefined'?window:globalThis);
