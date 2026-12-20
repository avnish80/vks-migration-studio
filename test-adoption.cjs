'use strict';
const assert=require('node:assert/strict'),A=require('./dist/adoption.js');
const pvc=(name,pv,extra={})=>({apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:{name,namespace:'app'},spec:{accessModes:['ReadWriteOnce'],storageClassName:'vsan',volumeName:pv,resources:{requests:{storage:'2Gi'}},...extra}});
const pv=(name,claim,csi,extra={})=>({apiVersion:'v1',kind:'PersistentVolume',metadata:{name},spec:{capacity:{storage:'2Gi'},accessModes:['ReadWriteOnce'],persistentVolumeReclaimPolicy:'Delete',claimRef:{namespace:'app',name:claim},csi,...extra}});
const VS='csi.vsphere.vmware.com';
const inv={kind:'List',items:[
 {apiVersion:'apps/v1',kind:'StatefulSet',metadata:{name:'db',namespace:'app'},spec:{replicas:1,selector:{matchLabels:{a:'b'}},template:{metadata:{labels:{a:'b'}},spec:{containers:[{name:'c',image:'r/x:1'}]}},volumeClaimTemplates:[{metadata:{name:'store'},spec:{accessModes:['ReadWriteOnce'],resources:{requests:{storage:'2Gi'}}}}]}},
 {apiVersion:'apps/v1',kind:'Deployment',metadata:{name:'web',namespace:'app'},spec:{replicas:1,selector:{matchLabels:{a:'w'}},template:{metadata:{labels:{a:'w'}},spec:{containers:[{name:'c',image:'r/web:1'}],volumes:[{name:'d',persistentVolumeClaim:{claimName:'guest'}}]}}}},
 pvc('guest','pv-guest'),pv('pv-guest','guest',{driver:VS,fsType:'xfs',volumeHandle:'1c2d3e4f-aaaa-bbbb'}),
 pvc('disk','pv-disk'),pv('pv-disk','disk',{driver:VS,volumeHandle:'6f1e2d3c-0000-4000-8000-123456789abc'}),
 pvc('share','pv-share'),pv('pv-share','share',{driver:VS,volumeHandle:'file:1234'}),
 pvc('nfs','pv-nfs'),pv('pv-nfs','nfs',{driver:'nfs.csi.k8s.io',volumeHandle:'srv/share'}),
 pvc('block','pv-block',{volumeMode:'Block'}),pv('pv-block','block',{driver:VS,volumeHandle:'1c2d3e4f-cccc'},{volumeMode:'Block'}),
 pvc('many','pv-many',{accessModes:['ReadWriteMany']}),pv('pv-many','many',{driver:VS,volumeHandle:'1c2d3e4f-dddd'},{accessModes:['ReadWriteMany']}),
 pvc('lost','pv-lost'),
 pvc('odd','pv-odd'),pv('pv-odd','odd',{driver:VS,volumeHandle:'bad name; rm -rf /'}),
]};
const id=n=>`app/PersistentVolumeClaim/${n}`;
const good=A.runbook(inv,id('guest'),{sourceContext:'src',targetContext:'dst'});
assert.equal(good.ok,true);
assert.equal(good.filename,'adopt-app-guest.sh');
assert.deepEqual(good.facts,{namespace:'app',claim:'guest',volume:'pv-guest',driver:VS,supervisorClaim:'1c2d3e4f-aaaa-bbbb',size:'2Gi',accessModes:['ReadWriteOnce'],volumeMode:'Filesystem',fsType:'xfs',reclaimPolicy:'Delete',consumers:['app/Deployment/web']});
assert.deepEqual(good.stages.map(s=>s.stage),A.STAGES);
assert.equal(good.stages[2].command,'bash adopt-app-guest.sh remove-source');
assert.deepEqual(good.settings,{sourceContext:'src',targetContext:'dst',supervisorContext:null,supervisorNamespace:null,snapshotClass:'volumesnapshotclass-delete',targetNamespace:'app',targetClaim:'guest'});
assert.ok(good.cautions.some(c=>c.includes('app/Deployment/web')));
assert.ok(good.script.startsWith('#!/usr/bin/env bash\n'));
for(const line of ['SRC_CONTEXT="${SRC_CONTEXT:-src}"','SUP_CONTEXT="${SUP_CONTEXT:-}"','SUP_NS="${SUP_NS:-}"',"SUP_PVC='1c2d3e4f-aaaa-bbbb'","EXPECT_PV='pv-guest'",'    fsType: xfs','    volumeHandle: "1c2d3e4f-aaaa-bbbb"','  persistentVolumeReclaimPolicy: Retain'])assert.ok(good.script.includes(line),line);
// The script deletes only what the procedure names, and never forces anything.
const deletes=good.script.split('\n').filter(l=>/\bdelete\b/.test(l)&&/^\s*(src|dst|sup) /.test(l)).map(l=>l.trim().split(' ').slice(0,5).join(' '));
assert.deepEqual(deletes,['src -n "$NS" delete pvc','src delete pv "$EXPECT_PV" --ignore-not-found','dst -n "$DST_NS" delete pod','sup -n "$SUP_NS" delete volumesnapshot']);
assert.ok(!/--force|--grace-period|\bpatch\b|\bscale\b|\bedit\b|\breplace\b/.test(good.script.split('\n').filter(l=>!l.trim().startsWith('#')&&!/die |say |confirm /.test(l)).join('\n')));

const named=A.runbook(inv,id('guest'),{sourceContext:'a',targetContext:'b',supervisorContext:'wcp:10.0.0.1:ns',supervisorNamespace:'tenant-a',snapshotClass:'snap-retain',targetNamespace:'app2',targetClaim:'guest-new'});
assert.equal(named.ok,true);
for(const line of ['SUP_CONTEXT="${SUP_CONTEXT:-wcp:10.0.0.1:ns}"','SUP_NS="${SUP_NS:-tenant-a}"','SNAPSHOT_CLASS="${SNAPSHOT_CLASS:-snap-retain}"',"DST_NS='app2'","DST_CLAIM='guest-new'","DST_PV='studio-adopted-app2-guest-new'"])assert.ok(named.script.includes(line),line);

const why=(n,o)=>{const r=A.runbook(inv,n.includes('/')?n:id(n),o||{});assert.equal(r.ok,false,n);assert.equal(r.script,undefined);return r.reasons.join(' | ');};
assert.match(why('disk'),/not a VKS cluster/);
assert.match(why('share'),/vSAN file share/);
assert.match(why('nfs'),/not a vSphere CSI volume \(driver: nfs\.csi\.k8s\.io\)/);
assert.match(why('block'),/Raw block volume/);
assert.match(why('many'),/Shared volume/);
assert.match(why('lost'),/PersistentVolume is not in the inventory/);
assert.match(why('odd'),/not a valid object name/);
assert.match(why('nope'),/not in the latest source inventory/);
assert.match(why('app/StatefulSet/db/volumeClaimTemplates/store'),/per bound claim/);
// Anything that could change the script's meaning is refused rather than written into it.
assert.match(why('guest',{supervisorContext:'x"; rm -rf ~; "'}),/Supervisor context name has characters/);
assert.match(why('guest',{sourceContext:'$(id)'}),/source context name has characters/);
assert.match(why('guest',{supervisorNamespace:'Tenant A'}),/Supervisor namespace is not a valid/);
assert.match(why('guest',{snapshotClass:'a b'}),/snapshot class/);
assert.match(why('guest',{targetClaim:'x`id`'}),/target namespace or claim name/);
assert.equal(A.STRATEGY,'vSphere volume adoption (FCD)');
console.log('adoption ok');
