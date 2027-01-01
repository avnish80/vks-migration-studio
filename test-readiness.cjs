const assert=require('assert');
const R=require('./dist/readiness.js');
const meta=(ns,name,extra={})=>({...(ns?{namespace:ns}:{}),name,...extra});
const strict={runAsNonRoot:true,allowPrivilegeEscalation:false,capabilities:{drop:['ALL']},seccompProfile:{type:'RuntimeDefault'}};
const workload=(kind,ns,name,pod={},m={})=>({apiVersion:kind==='CronJob'?'batch/v1':'apps/v1',kind,metadata:meta(ns,name,m),spec:{template:{spec:{containers:[{name:'c',image:'harbor.lab.example/shop/'+name+':1',securityContext:strict}],...pod}}}});
const ns=(name,labels={})=>({apiVersion:'v1',kind:'Namespace',metadata:{name,labels}});
const crd=(group,kind)=>({apiVersion:'apiextensions.k8s.io/v1',kind:'CustomResourceDefinition',metadata:{name:kind.toLowerCase()+'s.'+group},spec:{group,names:{kind},versions:[{name:'v1',served:true}]}});
const inv=(items,apiVersions)=>({kind:'List',items,...(apiVersions?{collection:{apiVersions}}:{})});
const by=(r,id)=>r.checks.find(c=>c.id===id);
const members=['shop/Deployment/web','shop/StatefulSet/db'];
const base=[ns('shop'),workload('Deployment','shop','web'),workload('StatefulSet','shop','db')];
const target=[ns('kube-system'),{apiVersion:'storage.k8s.io/v1',kind:'StorageClass',metadata:{name:'vsan'}},{apiVersion:'v1',kind:'Node',metadata:{name:'n1',labels:{'kubernetes.io/arch':'amd64',pool:'general'}}}];

// ---- without a target inventory there is nothing to compare, and it says so
let r=R.check(inv(base),null,members);
assert.deepStrictEqual([r.target,r.ready,r.checks.length,r.workloads,r.namespaces],[false,false,0,2,['shop']]);

// ---- a plain group on a plain target: nothing missing
r=R.check(inv(base),inv(target),members,{claims:[{namespace:'shop',name:'data',targetClass:'vsan'}]});
assert.strictEqual(r.ready,true);assert.strictEqual(r.summary.missing,0);
assert.strictEqual(by(r,'operators').status,'pass');
assert.strictEqual(by(r,'storage-class').status,'pass');
assert.strictEqual(by(r,'cluster-access').status,'pass');
assert.strictEqual(by(r,'pod-security:shop').status,'pass');
assert.match(by(r,'pod-security:shop').detail,/restricted level/);
assert.strictEqual(by(r,'namespaces').status,'note');   // created at bring-up: this group has no volume to copy into it
// A volume that is copied directly needs its namespace before the data stage; one moved with Velero does not.
{const src=inv([ns('shop'),workload('Deployment','shop','web',{containers:[{name:'c',image:'a:1'}]})]),tgt=inv(target);
 let n=by(R.check(src,tgt,members,{claims:[{namespace:'shop',name:'data',targetClass:null,copied:true}],sourceContext:'src',targetContext:'tgt'}),'namespaces');
 assert.deepStrictEqual([n.status,n.commands],['missing',['scripts/group-logins.sh src tgt shop --allow-pod-security --create-target-namespaces']]);
 assert.match(n.detail,/^1 namespace with volumes is not on the target: shop\. A direct copy writes into the namespace/);assert.match(n.fix,/^Create it with the labels, quotas and policies it needs/);
 assert.strictEqual(by(R.check(src,tgt,members,{claims:[{namespace:'shop',name:'data',targetClass:null,copied:false}]}),'namespaces').status,'note');
 assert.strictEqual(by(R.check(src,tgt,members,{claims:[{namespace:'shop',name:'data',targetClass:null,copied:true}]}),'namespaces').commands,undefined,'without the contexts there is no command to show');}
assert.match(by(r,'images').detail,/harbor\.lab\.example/);assert.strictEqual(by(r,'images').status,'note');
assert.strictEqual(by(r,'network-policy').status,'note');
// Only the group's own workloads count: another namespace's needs are not this group's.
r=R.check(inv([...base,ns('other'),workload('Deployment','other','x',{nodeSelector:{gpu:'yes'}})]),inv(target),members);
assert.strictEqual(by(r,'node-selector'),undefined);assert.deepStrictEqual(r.namespaces,['shop']);

// ---- operators: a workload an operator made needs the operator's API on the target
const owned=workload('StatefulSet','shop','db',{},{ownerReferences:[{apiVersion:'clickhouse.altinity.com/v1',kind:'ClickHouseInstallation',name:'main',controller:true}]});
r=R.check(inv([ns('shop'),workload('Deployment','shop','web'),owned]),inv(target),members);
let c=by(r,'operator:clickhouse.altinity.com/v1/ClickHouseInstallation');
assert.strictEqual(c.status,'missing');assert.match(c.detail,/shop\/StatefulSet\/db/);assert.match(c.fix,/Install the operator/);assert.strictEqual(r.ready,false);
// Found by its CRD, or by the API versions the target lists.
assert.strictEqual(by(R.check(inv([ns('shop'),owned]),inv([...target,crd('clickhouse.altinity.com','ClickHouseInstallation')]),members),'operator:clickhouse.altinity.com/v1/ClickHouseInstallation').status,'pass');
assert.strictEqual(by(R.check(inv([ns('shop'),owned]),inv(target,['v1','clickhouse.altinity.com/v1']),members),'operator:clickhouse.altinity.com/v1/ClickHouseInstallation').status,'pass');
// A ReplicaSet or Job owner is Kubernetes itself, not an operator.
r=R.check(inv([ns('shop'),workload('Deployment','shop','web',{},{ownerReferences:[{apiVersion:'batch/v1',kind:'CronJob',name:'x',controller:true}]})]),inv(target),members);
assert.strictEqual(by(r,'operators').status,'pass');

// ---- other custom objects of the namespace the target could not store
const proxy={apiVersion:'projectcontour.io/v1',kind:'HTTPProxy',metadata:meta('shop','web'),spec:{}};
const scaled={apiVersion:'keda.sh/v1alpha1',kind:'ScaledObject',metadata:meta('shop','web'),spec:{}};
r=R.check(inv([...base,proxy,scaled,{...proxy,metadata:meta('other','x')}]),inv(target),members);
c=by(r,'api:Contour');assert.deepStrictEqual([c.status,c.area,c.title],['missing','Network','Contour']);assert.match(c.detail,/^1 HTTPProxy in the group's namespaces, and the target does not serve projectcontour\.io\/v1\. It would be skipped/);
assert.match(c.fix,/^Install Contour on the target before the cutover, or plan how these routes/);assert.strictEqual(c.commands,undefined,'advice is not a command');
assert.deepStrictEqual([by(r,'api:KEDA').status,by(r,'api:KEDA').area],['missing','Platform']);
assert.strictEqual(by(R.check(inv([...base,proxy]),inv([...target,crd('projectcontour.io','HTTPProxy')]),members),'api:Contour').status,'pass');
// One line per product, however many of its kinds the group has.
const vs={apiVersion:'networking.istio.io/v1',kind:'VirtualService',metadata:meta('shop','web'),spec:{}},igw={apiVersion:'networking.istio.io/v1',kind:'Gateway',metadata:meta('shop','gw'),spec:{}},pa={apiVersion:'security.istio.io/v1',kind:'PeerAuthentication',metadata:meta('shop','mtls'),spec:{}};
r=R.check(inv([...base,vs,{...vs,metadata:meta('shop','api')},igw,pa]),inv(target),members);
assert.strictEqual(r.checks.filter(x=>x.id.startsWith('api:')).length,1);c=by(r,'api:Istio');
assert.deepStrictEqual([c.status,c.area,c.title],['missing','Network','Istio']);assert.match(c.detail,/^1 Gateway, 1 PeerAuthentication, 2 VirtualServices in the group's namespaces, and the target does not serve networking\.istio\.io\/v1, security\.istio\.io\/v1\. They would be skipped/);
// Some of a product's kinds served, some not: it says which are not.
c=by(R.check(inv([...base,vs,pa]),inv(target,['networking.istio.io/v1']),members),'api:Istio');assert.strictEqual(c.status,'missing');assert.match(c.detail,/does not serve security\.istio\.io\/v1 \(PeerAuthentication\)/);
c=by(R.check(inv([...base,vs,pa]),inv(target,['networking.istio.io/v1','security.istio.io/v1']),members),'api:Istio');assert.strictEqual(c.status,'pass');assert.match(c.detail,/That Istio itself runs there is not visible/);
// Argo's products share one API group; a group nobody names is called by its group.
const argo=(kind,name)=>({apiVersion:'argoproj.io/v1alpha1',kind,metadata:meta('shop',name),spec:{}});
r=R.check(inv([...base,argo('Application','a'),argo('Rollout','r'),{apiVersion:'acme.example/v1',kind:'Widget',metadata:meta('shop','w'),spec:{}}]),inv(target),members);
assert.deepStrictEqual(r.checks.filter(x=>x.id.startsWith('api:')).map(x=>x.title),['acme.example objects','Argo CD','Argo Rollouts']);
assert.match(by(r,'api:acme.example').fix,/^Install what provides Widget on the target/);

// ---- where Pods may run
r=R.check(inv([ns('shop'),workload('Deployment','shop','web',{nodeSelector:{pool:'gpu'}})]),inv(target),members);
assert.strictEqual(by(r,'node-selector').status,'missing');assert.match(by(r,'node-selector').detail,/pool=gpu/);
r=R.check(inv([ns('shop'),workload('Deployment','shop','web',{nodeSelector:{pool:'general','kubernetes.io/arch':'amd64'},priorityClassName:'gold',runtimeClassName:'kata',affinity:{nodeAffinity:{requiredDuringSchedulingIgnoredDuringExecution:{}}},
  containers:[{name:'c',image:'app:1',securityContext:strict,resources:{limits:{'nvidia.com/gpu':1,cpu:'1','hugepages-2Mi':'1Gi'}}}]})]),inv(target),members);
assert.strictEqual(by(r,'node-selector').status,'pass');
assert.strictEqual(by(r,'node-affinity').status,'review');
assert.match(by(r,'extended-resources').detail,/nvidia\.com\/gpu/);assert.doesNotMatch(by(r,'extended-resources').detail,/hugepages|cpu/);
assert.match(by(r,'classes').detail,/PriorityClass gold; RuntimeClass kata/);
assert.match(by(r,'images').detail,/docker\.io/);
// The classes every cluster has are not asked about.
assert.strictEqual(by(R.check(inv([ns('shop'),workload('Deployment','shop','web',{priorityClassName:'system-cluster-critical'})]),inv(target),members),'classes'),undefined);
assert.deepStrictEqual(['nginx:1','lib/nginx','ghcr.io/a/b:1','localhost:5000/x','registry.k8s.io/pause'].map(R.registry),['docker.io','docker.io','ghcr.io','localhost:5000','registry.k8s.io']);

// ---- storage
r=R.check(inv(base),inv(target),members,{claims:[{namespace:'shop',name:'data',targetClass:'gold'},{namespace:'shop',name:'logs',targetClass:'vsan'}]});
assert.strictEqual(by(r,'storage-class').status,'missing');assert.match(by(r,'storage-class').detail,/shop\/data → gold/);assert.match(by(r,'storage-class').fix,/The target has: vsan/);
assert.strictEqual(by(R.check(inv(base),inv(target),members,{claims:[{namespace:'shop',name:'data',targetClass:null}]}),'storage-class').status,'review');
assert.match(by(R.check(inv(base),inv(target),members),'storage-class').detail,/no volumes/);

// ---- ingress and gateway classes
const ing=(name,cls,ann)=>({apiVersion:'networking.k8s.io/v1',kind:'Ingress',metadata:meta('shop',name,ann?{annotations:{'kubernetes.io/ingress.class':ann}}:{}),spec:cls?{ingressClassName:cls}:{}});
const ic=(name,def)=>({apiVersion:'networking.k8s.io/v1',kind:'IngressClass',metadata:{name,...(def?{annotations:{'ingressclass.kubernetes.io/is-default-class':'true'}}:{})}});
r=R.check(inv([...base,ing('a','nginx'),ing('b',null,'traefik')]),inv([...target,ic('contour')]),members);
c=by(r,'ingress-class');assert.strictEqual(c.status,'missing');assert.match(c.detail,/2 Ingresses ask for a class/);assert.match(c.detail,/shop\/a → nginx/);assert.match(c.fix,/The target has: contour/);
assert.strictEqual(by(R.check(inv([...base,ing('a','contour')]),inv([...target,ic('contour')]),members),'ingress-class').status,'pass');
assert.strictEqual(by(R.check(inv([...base,ing('a')]),inv([...target,ic('contour')]),members),'ingress-class').status,'review');
assert.strictEqual(by(R.check(inv([...base,ing('a')]),inv([...target,ic('contour',true)]),members),'ingress-class').status,'pass');
const gw={apiVersion:'gateway.networking.k8s.io/v1',kind:'Gateway',metadata:meta('shop','gw'),spec:{gatewayClassName:'istio'}};
r=R.check(inv([...base,gw]),inv(target,['gateway.networking.k8s.io/v1']),members);
assert.strictEqual(by(r,'gateway-class').status,'missing');assert.strictEqual(by(r,'api:Gateway API').status,'pass');assert.match(by(r,'gateway-class').detail,/^1 Gateway asks for a class/);
assert.match(by(r,'addresses').detail,/1 Gateway will have new addresses/);
r=R.check(inv([...base,{apiVersion:'v1',kind:'Service',metadata:meta('shop','web'),spec:{type:'LoadBalancer'}}]),inv(target),members);
assert.deepStrictEqual([by(r,'addresses').status,/allow-lists/.test(by(r,'addresses').detail)],['note',true]);

// ---- security 1: rights beyond the namespace are not moved
const sa=workload('Deployment','shop','web',{serviceAccountName:'web-sa'});
const crb=(name,role,subjects)=>({apiVersion:'rbac.authorization.k8s.io/v1',kind:'ClusterRoleBinding',metadata:{name},roleRef:{kind:'ClusterRole',name:role},subjects});
const cr=name=>({apiVersion:'rbac.authorization.k8s.io/v1',kind:'ClusterRole',metadata:{name}});
const subj=[{kind:'ServiceAccount',namespace:'shop',name:'web-sa'}];
const src=[ns('shop'),sa,crb('web-reads-nodes','node-reader',subj),cr('node-reader'),crb('other','admin',[{kind:'ServiceAccount',namespace:'other',name:'web-sa'}])];
r=R.check(inv(src),inv(target),members,{sourceContext:'src',targetContext:'tgt'});
c=by(r,'cluster-access');assert.strictEqual(c.status,'missing');
assert.match(c.detail,/web-reads-nodes → ClusterRole node-reader \(the role is missing too\)/);assert.doesNotMatch(c.detail,/other/);
assert.deepStrictEqual(c.commands,['kubectl --context src get clusterrolebinding web-reads-nodes clusterrole/node-reader -o yaml']);assert.doesNotMatch(c.fix,/kubectl/);
// The role alone is not enough; the same binding to the same role is.
assert.strictEqual(by(R.check(inv(src),inv([...target,cr('node-reader')]),members),'cluster-access').status,'missing');
assert.strictEqual(by(R.check(inv(src),inv([...target,cr('node-reader'),crb('web-reads-nodes','view',subj)]),members),'cluster-access').status,'missing');
r=R.check(inv(src),inv([...target,cr('node-reader'),crb('web-reads-nodes','node-reader',subj)]),members);
assert.strictEqual(by(r,'cluster-access').status,'pass');assert.match(by(r,'cluster-access').detail,/1 ClusterRoleBinding/);
// The default service account, and a whole namespace's accounts as a group.
r=R.check(inv([...base,crb('all-shop','x',[{kind:'Group',name:'system:serviceaccounts:shop'}]),crb('dflt','y',[{kind:'ServiceAccount',namespace:'shop',name:'default'}])]),inv(target),members);
assert.match(by(r,'cluster-access').detail,/all-shop/);assert.match(by(r,'cluster-access').detail,/dflt/);
// A RoleBinding travels with the namespace, but the ClusterRole it points to does not.
const rb={apiVersion:'rbac.authorization.k8s.io/v1',kind:'RoleBinding',metadata:meta('shop','ops'),roleRef:{kind:'ClusterRole',name:'shop-ops'},subjects:[]};
assert.match(by(R.check(inv([...base,rb]),inv(target),members),'cluster-access').detail,/RoleBinding shop\/ops uses ClusterRole shop-ops/);
assert.strictEqual(by(R.check(inv([...base,rb]),inv([...target,cr('shop-ops')]),members),'cluster-access').status,'pass');

// ---- security 2: Pod Security
assert.deepStrictEqual(R.podLevel({containers:[{securityContext:strict}]}),{level:'restricted',why:[]});
assert.strictEqual(R.podLevel({containers:[{}]}).level,'baseline');
assert.deepStrictEqual(R.podLevel({containers:[{securityContext:{...strict,runAsUser:0}}]}),{level:'baseline',why:['may run as root']});
assert.strictEqual(R.podLevel({securityContext:{runAsNonRoot:true,seccompProfile:{type:'RuntimeDefault'}},containers:[{securityContext:{allowPrivilegeEscalation:false,capabilities:{drop:['all'],add:['NET_BIND_SERVICE']}}}]}).level,'restricted');
assert.strictEqual(R.podLevel({containers:[{securityContext:{...strict,capabilities:{drop:['ALL'],add:['CHOWN']}}}]}).level,'baseline');
for(const p of [{hostNetwork:true,containers:[{}]},{containers:[{securityContext:{privileged:true}}]},{volumes:[{name:'h',hostPath:{path:'/var'}}],containers:[{}]},{containers:[{ports:[{hostPort:80}]}]},{containers:[{securityContext:{capabilities:{add:['SYS_ADMIN']}}}]},{initContainers:[{securityContext:{privileged:true}}],containers:[{securityContext:strict}]}])assert.strictEqual(R.podLevel(p).level,'privileged',JSON.stringify(p));
assert.strictEqual(R.podLevel({volumes:[{name:'n',nfs:{}}],containers:[{securityContext:strict}]}).level,'baseline');
const root=[workload('Deployment','shop','web',{containers:[{name:'c',image:'a:1'}]})],agent=[workload('Deployment','shop','web',{hostNetwork:true})];
const ps=(s,t)=>by(R.check(inv(s),inv(t),members,{targetContext:'tgt'}),'pod-security:shop');
// The target namespace exists: its label decides.
assert.strictEqual(ps([ns('shop'),...root],[...target,ns('shop',{'pod-security.kubernetes.io/enforce':'baseline'})]).status,'pass');
c=ps([ns('shop'),...agent],[...target,ns('shop',{'pod-security.kubernetes.io/enforce':'baseline'})]);
assert.strictEqual(c.status,'missing');assert.match(c.detail,/need the privileged level \(shop\/Deployment\/web uses the host network\)/);assert.deepStrictEqual(c.commands,['kubectl --context tgt label namespace shop pod-security.kubernetes.io/enforce=privileged --overwrite']);assert.match(c.fix,/^Relabel the namespace on the target, or make the workload meet baseline\.$/);
c=ps([ns('shop'),...root],[...target,ns('shop')]);assert.strictEqual(c.status,'review');assert.match(c.detail,/on VKS that is restricted/);
// It does not exist yet: the source's label comes with it, or nothing does.
assert.strictEqual(ps([ns('shop',{'pod-security.kubernetes.io/enforce':'privileged'}),...root],target).status,'pass');
assert.strictEqual(ps([ns('shop',{'pod-security.kubernetes.io/enforce':'baseline'}),...agent],target).status,'review');
assert.strictEqual(ps([ns('shop'),...root],target).status,'review');

// ---- security 3: network isolation
const np=name=>({apiVersion:'networking.k8s.io/v1',kind:'NetworkPolicy',metadata:meta('shop',name),spec:{podSelector:{}}});
const calico=(ns_,name)=>({apiVersion:'crd.projectcalico.org/v1',kind:ns_?'NetworkPolicy':'GlobalNetworkPolicy',metadata:meta(ns_,name),spec:{}});
r=R.check(inv([...base,np('deny'),np('allow-web')]),inv(target),members);
assert.strictEqual(by(r,'network-policy').status,'pass');assert.match(by(r,'network-policy').detail,/2 NetworkPolicies travel/);
r=R.check(inv([...base,calico('shop','deny')]),inv(target),members);
c=by(r,'network-policy');assert.strictEqual(c.status,'missing');assert.match(c.detail,/written for Calico/);assert.match(c.detail,/no network isolation at all/);
assert.strictEqual(r.checks.some(x=>x.id.startsWith('api:')),false,'a policy is reported once, as a matter of security');
assert.match(by(R.check(inv([...base,calico('shop','deny'),np('x')]),inv(target),members),'network-policy').detail,/only the 1 standard NetworkPolicy would arrive/);
assert.strictEqual(by(R.check(inv([...base,calico('shop','deny')]),inv(target,['crd.projectcalico.org/v1']),members),'network-policy').status,'pass');
r=R.check(inv([...base,calico(null,'default-deny'),calico('other','x')]),inv(target),members);
assert.strictEqual(by(r,'cluster-network-policy').status,'review');assert.match(by(r,'cluster-network-policy').detail,/1 cluster-wide policy \(GlobalNetworkPolicy\)/);
assert.strictEqual(by(r,'network-policy').status,'note');

// ---- security 4 and 5: outside secret stores, and what only the target enforces
const es={apiVersion:'external-secrets.io/v1',kind:'ExternalSecret',metadata:meta('shop','db'),spec:{secretStoreRef:{kind:'ClusterSecretStore',name:'vault'}}};
const store={apiVersion:'external-secrets.io/v1',kind:'ClusterSecretStore',metadata:{name:'vault'}};
r=R.check(inv([...base,es]),inv(target,['external-secrets.io/v1']),members);
assert.strictEqual(by(r,'secret-stores').status,'missing');assert.match(by(r,'secret-stores').detail,/vault/);
assert.strictEqual(by(R.check(inv([...base,es]),inv([...target,store],['external-secrets.io/v1']),members),'secret-stores').status,'pass');
assert.strictEqual(by(R.check(inv(base),inv(target),members),'secret-stores'),undefined);
const kyverno=name=>({apiVersion:'kyverno.io/v1',kind:'ClusterPolicy',metadata:{name},spec:{}});
r=R.check(inv([...base,kyverno('same')]),inv([...target,kyverno('same'),kyverno('require-labels'),{apiVersion:'constraints.gatekeeper.sh/v1beta1',kind:'K8sRequiredLabels',metadata:{name:'x'}}]),members);
assert.strictEqual(by(r,'admission').status,'review');assert.match(by(r,'admission').detail,/2 admission policies the source does not have \(ClusterPolicy, K8sRequiredLabels\)/);
assert.strictEqual(by(R.check(inv([...base,kyverno('same')]),inv([...target,kyverno('same')]),members),'admission'),undefined);

// ---- the summary counts each status, and only "missing" makes a group not ready
r=R.check(inv([ns('shop'),owned,ing('a')]),inv(target),members);
assert.strictEqual(r.ready,false);
assert.strictEqual(r.summary.pass+r.summary.missing+r.summary.review+r.summary.note,r.checks.length);
assert.strictEqual(new Set(r.checks.map(x=>x.id)).size,r.checks.length,'check ids are unique');
assert(r.checks.every(x=>['Platform','Storage','Network','Security'].includes(x.area)&&x.title&&x.detail));
r=R.check(inv([ns('shop'),workload('Deployment','shop','web',{containers:[{name:'c',image:'a:1'}]})]),inv(target),members);
assert.deepStrictEqual([r.ready,r.summary.missing,r.summary.review>0],[true,0,true]);
console.log('readiness ok');
// ---- every suggested command is a command, and no advice is dressed as one
r=R.check(inv([ns('shop'),workload('Deployment','shop','web',{hostNetwork:true,priorityClassName:'high',containers:[{name:'c',image:'a:1',resources:{limits:{'nvidia.com/gpu':1}}}]})]),inv([...target,ns('shop')]),members,{targetContext:'tgt'});
for(const x of r.checks){for(const cmd of x.commands||[])assert.match(cmd,/^kubectl --context tgt /);assert.doesNotMatch(x.fix||'',/kubectl/);assert.doesNotMatch(x.detail,/kubectl/);}
assert.deepStrictEqual(by(r,'extended-resources').commands,['kubectl --context tgt describe nodes']);
assert.deepStrictEqual(by(r,'classes').commands,['kubectl --context tgt get priorityclass,runtimeclass']);
// ---- one of something takes a singular verb
const one=by(R.check(inv([...base,{apiVersion:'networking.k8s.io/v1',kind:'Ingress',metadata:meta('shop','a'),spec:{rules:[{host:'a.example.com'}]}}]),inv(target),members),'ingress-class');
assert.match(one.detail,/^1 Ingress names no class, and the target has no ingress controller at all \(no IngressClass\): shop\/a\. It would get no address there\./);
assert.deepStrictEqual([one.status,one.fix],['missing','Install an ingress controller on the target before the cutover; Contour is the one VKS ships. The Studio installs nothing.']);
// With a controller there but no default class, which one serves it is for the operator to say.
const some=by(R.check(inv([...base,{apiVersion:'networking.k8s.io/v1',kind:'Ingress',metadata:meta('shop','a'),spec:{rules:[{host:'a.example.com'}]}}]),inv([...target,ic('contour')]),members),'ingress-class');
assert.deepStrictEqual([some.status,/^1 Ingress names no class and the target has no default IngressClass/.test(some.detail)],['review',true]);
