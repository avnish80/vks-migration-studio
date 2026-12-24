const assert=require('assert');
const G=require('./dist/groups.js');
const w=(kind,ns,name,labels={},annotations={},owner)=>({apiVersion:'apps/v1',kind,metadata:{namespace:ns,name,labels,annotations,...(owner?{ownerReferences:[{controller:true,kind:'CronJob',name:owner}]}:{})},spec:{}});
const inv={kind:'List',items:[
 w('Deployment','shop','web',{'app.kubernetes.io/part-of':'shop'}),
 w('StatefulSet','shop-db','pg',{'app.kubernetes.io/part-of':'shop'}),
 w('Deployment','tools','grafana',{'app.kubernetes.io/managed-by':'Helm','app.kubernetes.io/instance':'obs'}),
 w('StatefulSet','tools','loki',{},{'meta.helm.sh/release-name':'obs'}),
 w('Deployment','tools','adhoc'),
 w('Deployment','other','obs-thing',{},{'meta.helm.sh/release-name':'obs'}),
 w('Deployment','solo','solo',{'app.kubernetes.io/instance':'not-helm'}),
 w('Job','solo','run-123',{},{},'nightly'),
 w('CronJob','solo','nightly'),
 {...w('StatefulSet','tools','chi-0'),metadata:{namespace:'tools',name:'chi-0',ownerReferences:[{controller:true,kind:'ClickHouseInstallation',name:'ch'}]}},
 {apiVersion:'v1',kind:'Service',metadata:{namespace:'shop',name:'web'}},
]};
const s=G.suggest(inv);
const by=n=>s.find(g=>g.name===n);
// part-of spans namespaces; a Helm release stays in its namespace; the rest goes by namespace.
assert.deepEqual(by('shop'),{name:'shop',scope:'multi',namespace:null,namespaces:['shop','shop-db'],members:['shop-db/StatefulSet/pg','shop/Deployment/web'],reason:'Label app.kubernetes.io/part-of=shop'});
// A release that shares its namespace is not proposed apart: the namespace is, whole, since that is what a cutover moves.
assert.equal(by('tools-obs'),undefined);
assert.deepEqual(by('other-obs').members,['other/Deployment/obs-thing']);
assert.deepEqual(by('tools').members,['tools/Deployment/adhoc','tools/Deployment/grafana','tools/StatefulSet/chi-0','tools/StatefulSet/loki'],'a workload owned by an operator resource is a member');
assert.equal(by('tools').reason,'Namespace tools, whole: Helm release obs and other workloads share it');
// Two releases in one namespace (an operator beside what it manages) are one proposal.
const two=G.suggest({kind:'List',items:[w('Deployment','ch','operator',{},{'meta.helm.sh/release-name':'op'}),w('StatefulSet','ch','db',{},{'meta.helm.sh/release-name':'db'})]});
assert.deepEqual(two.map(g=>[g.name,g.members.length,g.reason]),[['ch',2,'Namespace ch, whole: Helm releases db, op share it']]);
assert.deepEqual(by('solo').members,['solo/CronJob/nightly','solo/Deployment/solo'],'a Job owned by a CronJob is not a member of its own; an instance label without Helm is not a release');
// Every workload is proposed exactly once.
const all=s.flatMap(g=>g.members);assert.equal(new Set(all).size,all.length);assert.equal(all.length,9);
// Only allowed workloads are proposed (the engine passes applications that are not yet in a group).
const some=G.suggest(inv,['shop/Deployment/web','tools/Deployment/adhoc']);
assert.deepEqual(some.map(g=>[g.name,g.scope,g.members]),[['shop','namespace',['shop/Deployment/web']],['tools','namespace',['tools/Deployment/adhoc']]]);
assert.deepEqual(G.suggest({kind:'List',items:[]}),[]);
// Names stay unique.
const dup=G.suggest({kind:'List',items:[w('Deployment','a','x',{'app.kubernetes.io/part-of':'a'}),w('Deployment','a','y')]});
assert.deepEqual(dup.map(g=>g.name),['a','a-2']);
// Scope check.
assert.deepEqual(G.check({name:'g',scope:'multi'},['a/Deployment/x','b/Deployment/y']),[]);
assert.deepEqual(G.check({name:'g',scope:'namespace',namespace:'a'},['a/Deployment/x']),[]);
assert(G.check({name:'g',scope:'namespace',namespace:'a'},['a/Deployment/x','b/Deployment/y'])[0].includes('Not in namespace a: b/Deployment/y'));
assert(G.check({name:'g',scope:'namespace'},[])[0].includes('needs its namespace'));
assert(G.check({name:' ',scope:'everything'},[]).length===2);
// Who manages a workload: an operator's object, a Flux HelmRelease or an Argo CD application. Plain Helm is not listed.
const owned=(kind,name,ns,extra={})=>({apiVersion:'apps/v1',kind,metadata:{name,namespace:ns,...extra},spec:{template:{spec:{containers:[{name:'c',image:'x'}]}}}});
const managedInv={kind:'List',items:[
 owned('StatefulSet','chi-a','ch',{ownerReferences:[{apiVersion:'clickhouse.altinity.com/v1',kind:'ClickHouseInstallation',name:'clickhouse',controller:true}],labels:{'helm.toolkit.fluxcd.io/name':'ignored-when-owned'}}),
 owned('Deployment','operator','ch',{labels:{'helm.toolkit.fluxcd.io/name':'c1-operator','helm.toolkit.fluxcd.io/namespace':'vmware-system-helm','app.kubernetes.io/managed-by':'Helm'}}),
 owned('Deployment','web','shop',{labels:{'argocd.argoproj.io/instance':'shop'}}),
 owned('Deployment','plain','shop',{labels:{'app.kubernetes.io/managed-by':'Helm','app.kubernetes.io/instance':'rel'},annotations:{'meta.helm.sh/release-name':'rel'}}),
 owned('Deployment','other','shop',{ownerReferences:[{apiVersion:'x/v1',kind:'Thing',name:'t',controller:true}]}),
]};
assert.deepEqual(G.managers(managedInv,['ch/StatefulSet/chi-a','ch/Deployment/operator','shop/Deployment/web','shop/Deployment/plain']),{
 'ch/StatefulSet/chi-a':{by:'operator',kind:'ClickHouseInstallation',name:'clickhouse',namespace:'ch'},
 'ch/Deployment/operator':{by:'flux',kind:'HelmRelease',name:'c1-operator',namespace:'vmware-system-helm'},
 'shop/Deployment/web':{by:'argocd',kind:'Application',name:'shop',namespace:null}});
assert.deepEqual(G.managers(managedInv,[]),{});
console.log('groups ok');
