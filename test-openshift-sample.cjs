'use strict';
// The made-up OpenShift estate in samples/: the committed file is what the generator writes, holds
// nothing secret, and goes through every planning module without an error.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'samples','openshift-baremetal-estate.json'),text=fs.readFileSync(file,'utf8');
assert.equal(require('./scripts/make-openshift-sample.cjs').build(),text,'samples/openshift-baremetal-estate.json is out of date: run node scripts/make-openshift-sample.cjs');
const inv=JSON.parse(text);
assert.match(inv.sample.note,/Made up.*Not taken from a real cluster/);
// Like a collected inventory: no Secret or ConfigMap data, no env values, no certificates or keys, no status.
for(const i of inv.items){assert.equal(i.status,undefined,`${i.kind}/${i.metadata.name} has status`);assert.equal(i.data,undefined);assert.equal(i.stringData,undefined);}
assert.ok(!/BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)|"value":/.test(text));
for(const r of inv.items.filter(i=>i.kind==='Route'&&i.spec.tls))assert.equal(r.spec.tls.key,undefined);
// Only reserved documentation names and addresses are used for the made-up company.
for(const m of text.matchAll(/kestrel[a-z0-9.-]*/g))assert.ok(/^kestrel(-[a-z-]+)?$|^kestrel\.example\.com$/.test(m[0]),`company name outside example.com: ${m[0]}`);
for(const m of text.matchAll(/[a-z0-9-]+(\.[a-z0-9-]+)*\.kestrel\.[a-z.]+/g))assert.ok(m[0].endsWith('.kestrel.example.com'),m[0]);
const addresses=[];
(function walk(v,key){if(Array.isArray(v))v.forEach(x=>walk(x,key));else if(v&&typeof v==='object')for(const [k,x] of Object.entries(v))walk(x,k);else if(typeof v==='string'&&['egressIPs','addresses','externalIPs','loadBalancerIP','cidrSelector','peerAddress','ipam'].includes(key))addresses.push(...(v.match(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/g)||[]));})(inv.items);
assert.ok(addresses.length>10);
for(const ip of addresses)assert.ok(/^(192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|0\.0\.0\.0$)/.test(ip),`address outside the documentation ranges: ${ip}`);

const C=require('./dist/changes.js'),E=require('./dist/engine.js'),P=require('./dist/source-profile.js'),S=require('./dist/storage.js'),D=require('./dist/datamover.js'),G=require('./dist/groups.js');
const prepared=C.prepare(inv),analysis=E.analyze(prepared,{});
assert.equal(prepared.items.length,inv.items.length);
assert.equal(analysis.workloads.length,28);   // DeploymentConfigs are not workloads yet
const profile=P.profile(prepared);
assert.deepEqual([profile.platform.id,profile.platform.label,profile.platform.confidence,profile.platform.platformVersion],['openshift','Red Hat OpenShift on bare metal','high','4.14']);
const counts=Object.fromEntries(profile.groups.map(g=>[g.key,g.count]));
assert.deepEqual(counts,{'ocp-internal-registry':12,'ocp-serving-cert':4,'ocp-route':17,'ocp-deploymentconfig':6,'ocp-buildconfig':7,'ocp-imagestream':8,'ocp-egress-firewall':1,'ocp-egress-ip':2,'ocp-platform-operator':14,'ocp-operator':4,'ocp-namespace-selector':2,'ocp-custom-scc':2,'ocp-scc-grant':7,'ocp-random-uid':1});
assert.ok(!profile.findings.some(f=>f.namespace&&/^openshift/.test(f.namespace)&&f.kind!=='Subscription'),'the platform\'s own namespaces are not application findings');
const volumes=D.recommend(prepared,null,{});
assert.equal(volumes.rows.length,34);
assert.equal(volumes.totals['fcd-adoption'].volumes,0,'no vSphere disks on bare metal: nothing to adopt');
assert.ok(S.catalog(prepared).length>=34);
assert.ok(G.suggest(prepared,null).length>=10);
console.log('openshift sample ok');
