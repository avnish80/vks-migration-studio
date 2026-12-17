// Istio membership, mesh routing objects and their links to Services.
const assert=require('node:assert/strict'),E=require('./dist/engine.js');
const dep=(ns,name,labels={},annotations={})=>({apiVersion:'apps/v1',kind:'Deployment',metadata:{name,namespace:ns},spec:{selector:{matchLabels:{app:name}},template:{metadata:{labels:{app:name,...labels},annotations},spec:{containers:[{name,image:'r/'+name+'@sha256:'+'a'.repeat(64)}]}}}});
const ns=(name,labels={})=>({apiVersion:'v1',kind:'Namespace',metadata:{name,labels}});
const svc=(namespace,name)=>({apiVersion:'v1',kind:'Service',metadata:{name,namespace},spec:{selector:{app:name},ports:[{port:80}]}});
const inv={kind:'List',items:[
  ns('amb',{'istio.io/dataplane-mode':'ambient','istio.io/use-waypoint':'waypoint'}),ns('side',{'istio-injection':'enabled'}),ns('plain'),
  dep('amb','a'),dep('side','b'),dep('side','c',{'sidecar.istio.io/inject':'false'}),dep('plain','d'),dep('plain','e',{'istio.io/rev':'1-24'}),dep('amb','f',{'istio.io/dataplane-mode':'none'}),
  svc('amb','a'),svc('side','b'),
  {apiVersion:'networking.istio.io/v1',kind:'VirtualService',metadata:{name:'vs',namespace:'side'},spec:{hosts:['b'],http:[{route:[{destination:{host:'b'}},{destination:{host:'a.amb.svc.cluster.local'}}],mirror:{host:'example.com'}}]}},
]};
const r=E.analyze(inv,{kubernetes:'1.33'});
const mesh=id=>r.findings.find(f=>f.resource===id&&f.title==='Service mesh membership');
assert(mesh('amb/Deployment/a')?.evidence.includes('ambient'));assert(mesh('amb/Deployment/a').evidence.includes('uses waypoint "waypoint"'));
assert(mesh('side/Deployment/b')?.evidence.includes('sidecar'));
assert(!mesh('side/Deployment/c'),'sidecar injection turned off on the pod');
assert(!mesh('plain/Deployment/d'));
assert(mesh('plain/Deployment/e')?.evidence.includes('sidecar'),'revision label on the pod');
assert(!mesh('amb/Deployment/f'),'opted out of ambient');
assert(r.findings.some(f=>f.resource==='side/VirtualService/vs'&&f.title==='Mesh traffic rules need target mapping'));
const routes=r.edges.filter(e=>e.from==='side/VirtualService/vs').map(e=>e.to).sort();
assert.deepEqual(routes,['amb/Service/a','side/Service/b'],JSON.stringify(routes));
assert(!r.findings.some(f=>f.title==='Referenced resource absent from inventory'&&f.evidence.includes('example')),'external hosts are not treated as Services');
// Host resolution.
assert.deepEqual(E.meshHost('web','shop'),{namespace:'shop',name:'web'});
assert.equal(E.meshHost('web.other','shop'),null,'Istio does not expand dotted names');
assert.deepEqual(E.meshHost('web.other.svc.cluster.local.','shop'),{namespace:'other',name:'web'});
assert.deepEqual(E.meshHost('web.other.svc.corp.internal','shop'),{namespace:'other',name:'web'});
assert.deepEqual(E.meshHost('web.other.svc.cluster.local','shop'),{namespace:'other',name:'web'});
assert.equal(E.meshHost('api.example.com','shop'),null);assert.equal(E.meshHost('*.shop.svc.cluster.local','shop'),null);
assert.deepEqual(E.meshDestinations({spec:{tcp:[{route:[{destination:{host:'t'}}]}],tls:[{route:[{destination:{host:'s'}}]}],http:[{mirrors:[{destination:{host:'m'}}]}]}}).sort(),['m','s','t']);
assert.deepEqual(E.meshDestinations({spec:{http:'bad',tcp:[null]}}),[]);
// Pilot plans say whether the target namespace is in a mesh.
const P=require('./dist/pilot.js');
const src={kind:'List',items:[ns('amb',{'istio.io/dataplane-mode':'ambient'}),dep('amb','a'),svc('amb','a')]};
const plan=target=>P.generate(src,{workload:'amb/Deployment/a',target,images:{}}).prerequisites.find(x=>x.action.startsWith('Mesh:'))?.action;
assert(plan({kind:'List',items:[ns('amb')]}).includes('not in a mesh'));
assert(plan({kind:'List',items:[ns('amb',{'istio-injection':'enabled'})]}).includes('both in Istio (source ambient, target sidecar)'));
assert(plan(undefined).includes('Check whether the target namespace is in a mesh'));
assert.equal(P.generate({kind:'List',items:[ns('plain'),dep('plain','d')]},{workload:'plain/Deployment/d'}).prerequisites.find(x=>x.action.startsWith('Mesh:')),undefined);
// Mode rules as the Istio webhooks apply them.
const nsl=l=>({metadata:{labels:l}}),tpl=(l={},a={})=>({labels:l,annotations:a});
assert.equal(E.mesh(nsl({'istio-injection':'disabled'}),tpl({'sidecar.istio.io/inject':'true'})),null,'disabled namespace never injects');
assert.equal(E.mesh(nsl({'istio-injection':'enabled'}),tpl({'istio.io/dataplane-mode':'none'})).mode,'sidecar','none opts out of ambient only');
assert.equal(E.mesh(nsl({'istio.io/dataplane-mode':'ambient','istio-injection':'enabled'}),tpl()).mode,'sidecar','sidecar pods stay out of ambient');
assert.equal(E.mesh(nsl({}),tpl({},{'sidecar.istio.io/inject':'true'})),null,'the annotation does not opt in');
assert.equal(E.mesh(nsl({'istio.io/dataplane-mode':'ambient','istio-injection':'disabled'}),tpl()).mode,'ambient');
// CronJobs: the pod template is under jobTemplate.
const cron={apiVersion:'batch/v1',kind:'CronJob',metadata:{name:'job',namespace:'side'},spec:{schedule:'* * * * *',jobTemplate:{spec:{template:{metadata:{labels:{'sidecar.istio.io/inject':'false'}},spec:{containers:[{name:'j',image:'r/j@sha256:'+'b'.repeat(64)}]}}}}}};
assert(!E.analyze({kind:'List',items:[ns('side',{'istio-injection':'enabled'}),cron]},{}).findings.some(f=>f.title==='Service mesh membership'),'CronJob opt-out respected');
assert(E.analyze({kind:'List',items:[ns('side',{'istio-injection':'enabled'}),{...cron,metadata:{name:'job2',namespace:'side'},spec:{...cron.spec,jobTemplate:{spec:{template:{metadata:{},spec:cron.spec.jobTemplate.spec.template.spec}}}}}]},{}).findings.some(f=>f.title==='Service mesh membership'));
assert(P.generate(src,{workload:'amb/Deployment/a',target:{kind:'List',items:[ns('amb')]}}).prerequisites.filter(x=>x.resource==='Namespace/amb').length===2,'mesh note joins the namespace prerequisites');
console.log('mesh ok');
