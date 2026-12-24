// Per-volume data movement recommendations.
const assert=require('node:assert/strict'),D=require('./dist/datamover.js'),S=require('./dist/storage.js');
const ns=(n)=>({apiVersion:'v1',kind:'Namespace',metadata:{name:n}});
const sc=(name,provisioner,isDefault=false)=>({apiVersion:'storage.k8s.io/v1',kind:'StorageClass',metadata:{name,annotations:isDefault?{'storageclass.kubernetes.io/is-default-class':'true'}:{}},provisioner});
const pvc=(namespace,name,size,cls,opts={})=>({apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:{name,namespace},spec:{storageClassName:cls,accessModes:opts.modes||['ReadWriteOnce'],volumeMode:opts.mode||'Filesystem',resources:{requests:{storage:size}},volumeName:'pv-'+name}});
const pv=(name,driver,handle,reclaim='Delete')=>({apiVersion:'v1',kind:'PersistentVolume',metadata:{name:'pv-'+name},spec:{csi:{driver,volumeHandle:handle},persistentVolumeReclaimPolicy:reclaim}});
const dep=(namespace,name,image,claim,owner)=>({apiVersion:'apps/v1',kind:'Deployment',metadata:{name,namespace,...(owner?{ownerReferences:[owner]}:{})},spec:{selector:{matchLabels:{app:name}},template:{metadata:{labels:{app:name}},spec:{containers:[{name,image}],volumes:claim?[{name:'d',persistentVolumeClaim:{claimName:claim}}]:[]}}}});
const sts=(namespace,name,image,tpl,owner)=>({apiVersion:'apps/v1',kind:'StatefulSet',metadata:{name,namespace,...(owner?{ownerReferences:[owner]}:{})},spec:{replicas:2,selector:{matchLabels:{app:name}},template:{metadata:{labels:{app:name}},spec:{containers:[{name,image}]}},volumeClaimTemplates:[{metadata:{name:tpl},spec:{accessModes:['ReadWriteOnce'],resources:{requests:{storage:'50Gi'}}}}]}});

const source={kind:'List',items:[ns('app'),sc('vsan-default','csi.vsphere.vmware.com'),sc('nfs','nfs.csi.k8s.io'),
 // A web app's uploads on vSphere CSI: adoption.
 pvc('app','uploads','20Gi','vsan-default'),pv('uploads','csi.vsphere.vmware.com','00000001-1111-2222-3333-444455556666'),dep('app','web','r/web@sha256:'+'a'.repeat(64),'uploads'),
 // A database: application replication, even on vSphere.
 pvc('app','pg-data','100Gi','vsan-default'),pv('pg-data','csi.vsphere.vmware.com','00000002-1111-2222-3333-444455556666'),dep('app','pg','docker.io/library/postgres:16','pg-data'),
 // NFS file data: copy; large NFS: backup/restore; block: backup/restore.
 pvc('app','files','10Gi','nfs',{modes:['ReadWriteMany']}),pv('files','nfs.csi.k8s.io','nfs-1'),dep('app','files','r/files:1','files'),
 pvc('app','archive','2Ti','nfs'),pv('archive','nfs.csi.k8s.io','nfs-2'),
 pvc('app','raw','5Gi','nfs',{mode:'Block'}),pv('raw','nfs.csi.k8s.io','nfs-3'),
 // A vSAN file share: not adoptable.
 pvc('app','share','5Gi','vsan-default',{modes:['ReadWriteMany']}),pv('share','csi.vsphere.vmware.com','file:abc'),
 // An operator-owned StatefulSet and its ordinal claim.
 sts('app','chi','altinity/clickhouse-server:24.3','data',{apiVersion:'clickhouse.altinity.com/v1',kind:'ClickHouseInstallation',name:'events'}),
 pvc('app','data-chi-0','50Gi','vsan-default'),pv('data-chi-0','csi.vsphere.vmware.com','00000003-1111-2222-3333-444455556666'),
]};
const target={kind:'List',items:[sc('vsan-default','csi.vsphere.vmware.com',true)]};
const r=D.recommend(source,target,{copyMiBps:100});
const row=id=>r.rows.find(x=>x.id===id);

assert.equal(row('app/PersistentVolumeClaim/uploads').method,'fcd-adoption');
assert(row('app/PersistentVolumeClaim/uploads').prerequisites.some(p=>p.includes('same vCenter')));
assert(row('app/PersistentVolumeClaim/uploads').reference.endsWith('/vSphere-CSI-K8s-to-VKS'));
assert(row('app/PersistentVolumeClaim/uploads').prerequisites.some(p=>p.includes('reclaim policy to Retain')),'Delete reclaim policy would delete the adopted disk');
assert.equal(row('app/PersistentVolumeClaim/uploads').copyHours,null,'adoption copies nothing');
assert.equal(row('app/PersistentVolumeClaim/pg-data').method,'app-replication');
assert(row('app/PersistentVolumeClaim/pg-data').reasons[0].includes('PostgreSQL'));
assert(row('app/PersistentVolumeClaim/pg-data').alternatives.includes('fcd-adoption'));
assert.equal(row('app/PersistentVolumeClaim/files').method,'rsync-copy');
assert(row('app/PersistentVolumeClaim/files').cautions.some(c=>c.includes('ReadWriteMany')));
assert.equal(row('app/PersistentVolumeClaim/files').targetClass.name,'vsan-default');
assert.equal(row('app/PersistentVolumeClaim/files').targetClass.why,"the target's default class");
assert.equal(row('app/PersistentVolumeClaim/files').copyHours,0);   // 10 GiB at 100 MiB/s: under 0.05 h
assert.equal(row('app/PersistentVolumeClaim/archive').method,'velero-kopia');
assert.equal(row('app/PersistentVolumeClaim/archive').copyHours,5.8);   // 2 TiB at 100 MiB/s ≈ 5.83 h
assert.equal(row('app/PersistentVolumeClaim/raw').method,'velero-kopia');
assert(!row('app/PersistentVolumeClaim/raw').alternatives.includes('rsync-copy'),'no file copy for block volumes');
assert.equal(row('app/PersistentVolumeClaim/share').method,'rsync-copy','vSAN file shares are copied, not adopted');
assert(row('app/PersistentVolumeClaim/share').cautions.some(c=>c.includes('file share')));
const ordinal=row('app/PersistentVolumeClaim/data-chi-0');
assert.equal(ordinal.method,'app-replication');assert.deepEqual(ordinal.consumers,['app/StatefulSet/chi']);
assert(ordinal.application.evidence.includes('ClickHouseInstallation events'));
assert.equal(row('app/StatefulSet/chi/volumeClaimTemplates/data').method,'app-replication');
assert(row('app/StatefulSet/chi/volumeClaimTemplates/data').reasons[0].startsWith('Covered by its 1 claim'));
// No target inventory: no class to suggest, and a prerequisite says so.
const alone=D.recommend(source,null).rows.find(x=>x.id==='app/PersistentVolumeClaim/files');
assert.equal(alone.targetClass,null);assert(alone.prerequisites.some(p=>p.includes('Choose a target StorageClass')));
// Without a vSphere class on the target, vSphere volumes are copied instead.
assert.equal(D.recommend(source,{kind:'List',items:[sc('other','nfs.csi.k8s.io',true)]}).rows.find(x=>x.id==='app/PersistentVolumeClaim/uploads').method,'rsync-copy');
// A vSphere claim without an observed PersistentVolume: no disk ID, so no adoption.
const unbound=D.recommend({kind:'List',items:[sc('vsan-default','csi.vsphere.vmware.com'),pvc('app','nopv','1Gi','vsan-default')]},target).rows[0];
assert.equal(unbound.method,'rsync-copy');assert(unbound.cautions.some(c=>c.includes('disk ID')));
// Totals and the strategy names the storage planner accepts.
assert.equal(r.totals['velero-kopia'].volumes,2);
assert.equal(r.totals['app-replication'].volumes,2,'a template covered by its claims is not counted again');
assert.equal(r.totals['app-replication'].gib,150);
// Review cases.
const extra=(items)=>D.recommend({kind:'List',items:[ns('x'),sc('vsan-default','csi.vsphere.vmware.com'),...items]},target).rows;
const fsPod=(image,claim,sidecar)=>({apiVersion:'apps/v1',kind:'Deployment',metadata:{name:'f',namespace:'x'},spec:{selector:{matchLabels:{a:'f'}},template:{metadata:{labels:{a:'f'}},spec:{containers:[{name:'main',image,volumeMounts:[{name:'d',mountPath:'/d'}]},...(sidecar?[{name:'side',image:sidecar}]:[])],volumes:[{name:'d',persistentVolumeClaim:{claimName:claim}}]}}}});
// A metrics sidecar does not make a file server a database; nor do UIs named after one.
assert.equal(extra([pvc('x','files','1Gi','vsan-default'),fsPod('nginx:1.27','files','quay.io/prometheuscommunity/postgres-exporter:v0.15')])[0].method,'rsync-copy');
for(const img of ['mongo-express:1','provectuslabs/kafka-ui:latest','rediscommander/redis-commander'])assert.equal(extra([pvc('x','files','1Gi','vsan-default'),fsPod(img,'files')])[0].method,'rsync-copy',img);
// Registries with a port, and digests.
assert.equal(extra([pvc('x','files','1Gi','vsan-default'),fsPod('registry.local:5000/library/postgres:15','files')])[0].method,'app-replication');
assert.equal(extra([pvc('x','files','1Gi','vsan-default'),fsPod('harbor.lab:443/db/mysql@sha256:'+'c'.repeat(64),'files')])[0].method,'app-replication');
// Owners: only known operator API groups, and no prototype keys.
const owned=(apiVersion,kind)=>({...fsPod('nginx','files'),metadata:{name:'f',namespace:'x',ownerReferences:[{apiVersion,kind,name:'o'}]}});
assert.equal(extra([pvc('x','files','1Gi','vsan-default'),owned('cluster.x-k8s.io/v1beta1','Cluster')])[0].method,'rsync-copy');
assert.equal(extra([pvc('x','files','1Gi','vsan-default'),owned('postgresql.cnpg.io/v1','Cluster')])[0].method,'app-replication');
assert.equal(extra([pvc('x','files','1Gi','vsan-default'),owned('x/v1','constructor')])[0].method,'rsync-copy');
// A VKS guest-cluster (paravirtual CSI) volume is not a First Class Disk.
// A VKS source volume (its handle is the Supervisor claim) is zero-copy too: the chain is rebuilt.
const guestItems=[ns('x'),sc('vsan-default','csi.vsphere.vmware.com'),pvc('x','g','1Gi','vsan-default'),pv('g','csi.vsphere.vmware.com','a1b2c3d4-guest-cluster-uid-pvc-e5f6')];
const guest=D.recommend({kind:'List',items:guestItems},target).rows[0];
assert.equal(guest.method,'fcd-adoption');assert.equal(guest.vksSource,true);
assert(guest.prerequisites.some(p=>p.includes('Supervisor namespaces')));assert(guest.prerequisites.some(p=>p.includes('volume.rm -keep')));assert(!guest.prerequisites.join(' ').includes('policy Retain'));assert(guest.cautions.some(c=>c.includes('not recorded')));
// The vCenter relation decides between zero-copy and helper-VM vMotion.
const same=D.recommend({kind:'List',items:guestItems},target,{vcenter:'same'}).rows[0];
assert.equal(same.method,'fcd-adoption');assert(!same.cautions.some(c=>c.includes('not recorded')));assert(!same.alternatives.includes('vmotion-adoption'));
const other=D.recommend({kind:'List',items:guestItems},target,{vcenter:'different'}).rows[0];
assert.equal(other.method,'vmotion-adoption');assert(other.reasons[0].includes('helper VM'));assert(other.prerequisites.some(p=>p.includes('never reuse the source disk ID')));
assert(other.copyHours!==null,'vMotion moves the blocks');
// A recorded decision is checked against the vCenter answer.
{const dd={'x/PersistentVolumeClaim/g':{targetClass:'vsan-default',strategy:'vSphere volume adoption (FCD)'}},gs={kind:'List',items:guestItems},r=o=>S.plan(gs,target,dd,o).rows[0];
 assert(r({vcenter:'different'}).blockers.some(b=>b.includes('different vCenters')));assert(!r({vcenter:'same'}).blockers.some(b=>b.includes('vCenter')));assert(r({}).unknowns.some(u=>u.includes('not recorded')));
 dd['x/PersistentVolumeClaim/g'].strategy='Cross-vCenter vMotion and adoption';assert(r({vcenter:'same'}).blockers.some(b=>b.includes('no vMotion')));}assert(!other.alternatives.includes('fcd-adoption'));assert(other.reference.endsWith('/VKS-to-VKS'));
assert.equal(D.recommend(source,target,{vcenter:'different'}).rows.find(x=>x.id==='app/PersistentVolumeClaim/uploads').method,'vmotion-adoption');
assert.equal(D.recommend(source,target,{vcenter:'different'}).rows.find(x=>x.id==='app/PersistentVolumeClaim/files').method,'rsync-copy','non-vSphere volumes are copied either way');
// Shared vSphere volumes are not adopted.
assert.equal(extra([pvc('x','rwx','1Gi','vsan-default',{modes:['ReadWriteMany']}),pv('rwx','csi.vsphere.vmware.com','00000009-1111-2222-3333-444455556666')])[0].method,'rsync-copy');
// A template with no claims counts once per replica.
const lone=D.recommend({kind:'List',items:[sts('x','db','nginx','data')]},target);
assert.equal(lone.rows[0].gib,100);assert.equal(lone.totals['rsync-copy'].gib,100);assert(lone.rows[0].cautions.some(c=>c.includes('assume 2 replicas')));
// Malformed shapes do not throw.
assert.doesNotThrow(()=>D.recommend({kind:'List',items:[{...pvc('x','m','1Gi','c'),spec:{accessModes:'ReadWriteOnce',resources:{requests:{storage:'1Gi'}}}},
 {apiVersion:'apps/v1',kind:'Deployment',metadata:{name:'d',namespace:'x',ownerReferences:'bad'},spec:{template:{spec:{containers:{},volumes:{}}}}},
 {apiVersion:'apps/v1',kind:'StatefulSet',metadata:{name:'s',namespace:'x'},spec:{volumeClaimTemplates:{}}}]},null,{rsyncMaxGiB:1.5}));
for(const m of Object.values(D.METHODS))assert(S.STRATEGIES.includes(m.strategy),m.strategy);
// The storage planner blocks impossible combinations.
const id='app/PersistentVolumeClaim/raw',d={targetClass:'vsan-default',owner:'o',group:'g',rpoMinutes:'5',rtoMinutes:'30',quiesce:'stop',rollbackAfterWrites:'restore'};
assert(S.plan(source,target,{[id]:{...d,strategy:'Rsync volume copy'}}).rows.find(x=>x.id===id).blockers.some(b=>b.includes('raw block')));
const t2={kind:'List',items:[sc('nfs','nfs.csi.k8s.io')]},fid='app/PersistentVolumeClaim/files';
assert(S.plan(source,t2,{[fid]:{...d,targetClass:'nfs',strategy:'vSphere volume adoption (FCD)'}}).rows.find(x=>x.id===fid).blockers.some(b=>b.includes('vSphere CSI')));
// The planner refuses adoption decisions that cannot work.
const fcd=(id,src=source)=>S.plan(src,target,{[id]:{...d,targetClass:'vsan-default',strategy:'vSphere volume adoption (FCD)'}}).rows.find(x=>x.id===id).blockers.join(' | ');
assert(fcd('app/PersistentVolumeClaim/uploads').includes('reclaim policy to Retain'));
assert(fcd('app/PersistentVolumeClaim/share').includes('vSAN file share'));
assert(fcd('app/PersistentVolumeClaim/share').includes('single-writer'));
const retained={kind:'List',items:source.items.map(i=>i.kind==='PersistentVolume'&&i.metadata.name==='pv-uploads'?{...i,spec:{...i.spec,persistentVolumeReclaimPolicy:'Retain'}}:i)};
assert.equal(fcd('app/PersistentVolumeClaim/uploads',retained),'','a retained single-writer disk can be adopted');
const guestSrc={kind:'List',items:[...source.items.filter(i=>i.metadata.name!=='pv-uploads'),pv('uploads','csi.vsphere.vmware.com','guest-uid-pvc-uid')]};
assert.equal(fcd('app/PersistentVolumeClaim/uploads',guestSrc),'','a VKS source volume can be adopted through the Supervisor');
assert(S.plan(guestSrc,target,{'app/PersistentVolumeClaim/uploads':{...d,targetClass:'vsan-default',strategy:'Cross-vCenter vMotion and adoption'}}).rows.find(x=>x.id==='app/PersistentVolumeClaim/uploads').unknowns.some(u=>u.includes('helper-VM interlock')));
// Malformed input does not throw.
assert.doesNotThrow(()=>D.recommend({kind:'List',items:[pvc('x','odd','lots','c'),{kind:'StatefulSet',metadata:{name:'s',namespace:'x'},spec:{volumeClaimTemplates:[{}]}}]},null));
// Ways to move a set of volumes, side by side.
{
 const set=ids=>r.rows.filter(x=>ids.includes(x.id));
 // Two vSphere volumes that fit adoption (20 + 50 GiB): 70 GiB at 100 MiB/s is 12 minutes a pass.
 const c=D.compare(set(['app/PersistentVolumeClaim/uploads','app/PersistentVolumeClaim/data-chi-0']),{copyMiBps:100,parallel:2});
 assert.equal(c.volumes,2);assert.equal(c.gib,70);
 const m=k=>c.methods.find(x=>x.method===k);
 assert.deepEqual([m('fcd-adoption').fitsAll,m('fcd-adoption').aheadMinutes,m('fcd-adoption').downtimeMinutes,m('fcd-adoption').passes],[true,0,10,0]);
 // The direct copy does its pass ahead of the downtime; Velero does three passes inside it.
 assert.deepEqual([m('rsync-copy').aheadMinutes,m('rsync-copy').downtimeMinutes,m('rsync-copy').downtimePlus],[12,2,'the changes since the first copy']);
 assert.deepEqual([m('velero-kopia').aheadMinutes,m('velero-kopia').downtimeMinutes,m('velero-kopia').passes],[0,36,3]);
 assert.equal(c.shortestDowntime,'rsync-copy','the shortest stop among the methods that fit every volume');
 assert.equal(c.leastCopying,'fcd-adoption','no pass over the data at all');
 // Application replication fits only the volume of the database: it is listed, not offered for the set.
 assert.deepEqual([m('app-replication').fits,m('app-replication').fitsAll,m('app-replication').downtimeMinutes],[1,false,null]);
 // Whether the clusters share a vCenter is unknown here, so vMotion is still listed: one pass, inside the downtime.
 assert.deepEqual([m('vmotion-adoption').fitsAll,m('vmotion-adoption').downtimeMinutes],[true,22]);
 // A slower link and one copy at a time.
 const slow=D.compare(set(['app/PersistentVolumeClaim/uploads','app/PersistentVolumeClaim/data-chi-0']),{copyMiBps:10,parallel:1});
 assert.deepEqual([slow.methods.find(x=>x.method==='rsync-copy').aheadMinutes,slow.methods.find(x=>x.method==='rsync-copy').downtimeMinutes,slow.methods.find(x=>x.method==='velero-kopia').downtimeMinutes],[120,4,360]);
 // A block volume cannot be copied as files: the copy does not fit the set, and is not the fastest.
 const mixed=D.compare(set(['app/PersistentVolumeClaim/files','app/PersistentVolumeClaim/raw']),{});
 assert.equal(mixed.methods.find(x=>x.method==='rsync-copy').fitsAll,false);assert.equal(mixed.shortestDowntime,'velero-kopia');
 assert.deepEqual(D.compare([],{}).methods,[]);
}
// How each workload of a group moves: what was decided, else the least downtime the Studio runs itself.
{const rows=D.recommend(source,target,{}).rows,plan=(ids,chosen={})=>D.workloadPlan(rows.map(r=>({...r,chosen:chosen[r.id]||null})),ids);
 const user=rows.find(r=>r.id==='app/PersistentVolumeClaim/files').consumers[0],id=user.split('/').length>2?user:'app/'+user;
 const [w,none]=plan([id,'app/Deployment/not-there']);
 assert.equal(w.way,'rsync-copy');assert.equal(w.decided,false);assert(w.volumes>=1);
 assert.deepEqual([none.way,none.volumes,none.decided],['redeploy',0,true]);
 const mine=rows.filter(r=>r.consumers.includes(user)).map(r=>r.id);
 const [v]=plan([id],Object.fromEntries(mine.map(m=>[m,'velero-kopia'])));assert.equal(v.way,'velero-kopia');assert.equal(v.decided,true);
 const disk=[{...rows[0],kind:'PersistentVolumeClaim',namespace:'x',consumers:['x/Deployment/a'],volumeMode:'Filesystem',method:'fcd-adoption',alternatives:['rsync-copy'],application:null,chosen:null,gib:5}];
 assert(D.workloadPlan(disk,['x/Deployment/a'])[0].less.includes('Zero-copy'));
 assert.equal(D.workloadPlan([{...disk[0],volumeMode:'Block'}],['x/Deployment/a'])[0].way,'velero-kopia');
 assert.equal(D.workloadPlan([{...disk[0],chosen:'rsync-copy'},{...disk[0],chosen:'velero-kopia'}],['x/Deployment/a'])[0].way,'mixed');
}
console.log('datamover ok');
