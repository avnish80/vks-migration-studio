// Per-volume data movement recommendations.
const assert=require('node:assert/strict'),D=require('./dist/datamover.js'),S=require('./dist/storage.js');
const ns=(n)=>({apiVersion:'v1',kind:'Namespace',metadata:{name:n}});
const sc=(name,provisioner,isDefault=false)=>({apiVersion:'storage.k8s.io/v1',kind:'StorageClass',metadata:{name,annotations:isDefault?{'storageclass.kubernetes.io/is-default-class':'true'}:{}},provisioner});
const pvc=(namespace,name,size,cls,opts={})=>({apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:{name,namespace},spec:{storageClassName:cls,accessModes:opts.modes||['ReadWriteOnce'],volumeMode:opts.mode||'Filesystem',resources:{requests:{storage:size}},volumeName:'pv-'+name}});
const pv=(name,driver,handle)=>({apiVersion:'v1',kind:'PersistentVolume',metadata:{name:'pv-'+name},spec:{csi:{driver,volumeHandle:handle},persistentVolumeReclaimPolicy:'Delete'}});
const dep=(namespace,name,image,claim,owner)=>({apiVersion:'apps/v1',kind:'Deployment',metadata:{name,namespace,...(owner?{ownerReferences:[owner]}:{})},spec:{selector:{matchLabels:{app:name}},template:{metadata:{labels:{app:name}},spec:{containers:[{name,image}],volumes:claim?[{name:'d',persistentVolumeClaim:{claimName:claim}}]:[]}}}});
const sts=(namespace,name,image,tpl,owner)=>({apiVersion:'apps/v1',kind:'StatefulSet',metadata:{name,namespace,...(owner?{ownerReferences:[owner]}:{})},spec:{replicas:2,selector:{matchLabels:{app:name}},template:{metadata:{labels:{app:name}},spec:{containers:[{name,image}]}},volumeClaimTemplates:[{metadata:{name:tpl},spec:{accessModes:['ReadWriteOnce'],resources:{requests:{storage:'50Gi'}}}}]}});

const source={kind:'List',items:[ns('app'),sc('vsan-default','csi.vsphere.vmware.com'),sc('nfs','nfs.csi.k8s.io'),
 // A web app's uploads on vSphere CSI: adoption.
 pvc('app','uploads','20Gi','vsan-default'),pv('uploads','csi.vsphere.vmware.com','2a6b1c7e-uuid'),dep('app','web','r/web@sha256:'+'a'.repeat(64),'uploads'),
 // A database: application replication, even on vSphere.
 pvc('app','pg-data','100Gi','vsan-default'),pv('pg-data','csi.vsphere.vmware.com','fcd-2'),dep('app','pg','docker.io/library/postgres:16','pg-data'),
 // NFS file data: copy; large NFS: backup/restore; block: backup/restore.
 pvc('app','files','10Gi','nfs',{modes:['ReadWriteMany']}),pv('files','nfs.csi.k8s.io','nfs-1'),dep('app','files','r/files:1','files'),
 pvc('app','archive','2Ti','nfs'),pv('archive','nfs.csi.k8s.io','nfs-2'),
 pvc('app','raw','5Gi','nfs',{mode:'Block'}),pv('raw','nfs.csi.k8s.io','nfs-3'),
 // A vSAN file share: not adoptable.
 pvc('app','share','5Gi','vsan-default',{modes:['ReadWriteMany']}),pv('share','csi.vsphere.vmware.com','file:abc'),
 // An operator-owned StatefulSet and its ordinal claim.
 sts('app','chi','altinity/clickhouse-server:24.3','data',{apiVersion:'clickhouse.altinity.com/v1',kind:'ClickHouseInstallation',name:'events'}),
 pvc('app','data-chi-0','50Gi','vsan-default'),pv('data-chi-0','csi.vsphere.vmware.com','fcd-3'),
]};
const target={kind:'List',items:[sc('vsan-default','csi.vsphere.vmware.com',true)]};
const r=D.recommend(source,target,{copyMiBps:100});
const row=id=>r.rows.find(x=>x.id===id);

assert.equal(row('app/PersistentVolumeClaim/uploads').method,'fcd-adoption');
assert(row('app/PersistentVolumeClaim/uploads').prerequisites.some(p=>p.includes('same vCenter')));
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
for(const m of Object.values(D.METHODS))assert(S.STRATEGIES.includes(m.strategy),m.strategy);
// The storage planner blocks impossible combinations.
const id='app/PersistentVolumeClaim/raw',d={targetClass:'vsan-default',owner:'o',group:'g',rpoMinutes:'5',rtoMinutes:'30',quiesce:'stop',rollbackAfterWrites:'restore'};
assert(S.plan(source,target,{[id]:{...d,strategy:'Rsync volume copy'}}).rows.find(x=>x.id===id).blockers.some(b=>b.includes('raw block')));
const t2={kind:'List',items:[sc('nfs','nfs.csi.k8s.io')]},fid='app/PersistentVolumeClaim/files';
assert(S.plan(source,t2,{[fid]:{...d,targetClass:'nfs',strategy:'vSphere volume adoption (FCD)'}}).rows.find(x=>x.id===fid).blockers.some(b=>b.includes('vSphere CSI')));
// Malformed input does not throw.
assert.doesNotThrow(()=>D.recommend({kind:'List',items:[pvc('x','odd','lots','c'),{kind:'StatefulSet',metadata:{name:'s',namespace:'x'},spec:{volumeClaimTemplates:[{}]}}]},null));
console.log('datamover ok');
