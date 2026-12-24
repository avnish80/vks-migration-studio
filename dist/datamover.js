(function(root){
'use strict';
/*
 * Per-volume data movement recommendations for a migration to VKS. Read-only: this module decides
 * which method fits each persistent volume and why, what the target must provide, and roughly how
 * long a copy would take. Nothing here moves data.
 *
 * Methods, in order of preference when several fit:
 *  - app-replication   the application copies its own data (database or operator replica on the target)
 *  - fcd-adoption      zero-copy: the vSphere disk (First Class Disk) stays where it is and is registered
 *                      with the target Supervisor (CnsRegisterVolume); for a VKS source, the
 *                      VKS -> Supervisor -> disk chain is rebuilt for the target cluster
 *  - vmotion-adoption  across vCenters: the disk is attached to a helper VM, the VM is moved to the
 *                      target vCenter with vMotion, the disk is detached and registered there
 *  - rsync-copy        direct file copy with pv-migrate (rsync over SSH to a LoadBalancer on VKS)
 *  - velero-kopia      Velero with the CSI data mover and S3-compatible storage
 * The methods follow the VKS validated migration playbook (vmware/vks-validated-solutions, VKS-Migrations).
 */
const E=root.MigrationEngine||(typeof require!=='undefined'?require('./engine.js'):null);
const S=root.MigrationStorage||(typeof require!=='undefined'?require('./storage.js'):null);

const PLAYBOOK='https://github.com/vmware/vks-validated-solutions/tree/main/VKS-Migrations';
const METHODS={
 'app-replication':{label:'Application replication',strategy:'Application replication',copies:false,downtime:'Minimal: switch writers to the target replica',reference:null},
 'fcd-adoption':{label:'Zero-copy adoption (keep the vSphere disk)',strategy:'vSphere volume adoption (FCD)',copies:false,downtime:'Minutes: stop the application, register the disk on the target, start it there',reference:PLAYBOOK+'/vSphere-CSI-K8s-to-VKS'},
 'vmotion-adoption':{label:'vMotion to the target vCenter, then adoption',strategy:'Cross-vCenter vMotion and adoption',copies:true,downtime:'The application is down while vMotion moves the disk, then for registration',reference:PLAYBOOK+'/VKS-to-VKS'},
 'rsync-copy':{label:'Direct copy (pv-migrate)',strategy:'Rsync volume copy',copies:true,downtime:'Short: final incremental sync with writers stopped',reference:PLAYBOOK+'/Any-K8s-to-VKS'},
 'velero-kopia':{label:'Velero with S3 (data mover)',strategy:'Velero/Kopia backup and restore',copies:true,downtime:'Writers stopped from the final backup until restore completes',reference:null},
};
const VSPHERE='csi.vsphere.vmware.com';
// Images whose application replicates or backs up its own data better than a volume copy, matched on
// the image's last path segment exactly (so postgres-exporter, mongo-express or kafka-ui do not count).
const APPS=[[/^(postgres|postgresql|postgresql-repmgr|postgis|timescaledb(-ha)?|crunchy-postgres(-gis)?|spilo(-\d+)?)$/i,'PostgreSQL','streaming replication or a base backup restored on the target'],
 [/^(mysql|mysql-server|mariadb|percona-server(-mysql)?|percona-xtradb-cluster)$/i,'MySQL/MariaDB','replication to a target replica, or a consistent dump/restore'],
 [/^(mongo|mongodb|mongodb-community-server|percona-server-mongodb)$/i,'MongoDB','a replica set member on the target'],
 [/^(clickhouse|clickhouse-server)$/i,'ClickHouse','replicas on the target (ReplicatedMergeTree) or clickhouse-backup'],
 [/^(redis|redis-stack-server|valkey)$/i,'Redis','a replica on the target, or RDB/AOF restore'],
 [/^(kafka|cp-kafka|redpanda)$/i,'Kafka','MirrorMaker 2 or cluster linking'],
 [/^(elasticsearch|opensearch)$/i,'Elasticsearch/OpenSearch','snapshot and restore, or cross-cluster replication'],
 [/^(cassandra|scylla)$/i,'Cassandra','adding target nodes and streaming, or sstable restore'],
 [/^(etcd)$/i,'etcd','snapshot and restore'],
 [/^(zookeeper|cp-zookeeper)$/i,'ZooKeeper','adding target ensemble members'],
 [/^(minio)$/i,'MinIO','bucket replication (mc mirror)'],
 [/^(rabbitmq)$/i,'RabbitMQ','shovel or federation to the target']];
// Operators that own stateful applications (API group/kind of the owner): their replication beats
// copying volumes underneath them.
const OPERATORS={'clickhouse.altinity.com/ClickHouseInstallation':'ClickHouse (Altinity operator)','clickhouse-keeper.altinity.com/ClickHouseKeeperInstallation':'ClickHouse Keeper (Altinity operator)',
 'postgresql.cnpg.io/Cluster':'PostgreSQL (CloudNativePG)','acid.zalan.do/postgresql':'PostgreSQL (Zalando operator)','postgres-operator.crunchydata.com/PostgresCluster':'PostgreSQL (Crunchy operator)',
 'pxc.percona.com/PerconaXtraDBCluster':'Percona XtraDB','psmdb.percona.com/PerconaServerMongoDB':'Percona MongoDB','mongodbcommunity.mongodb.com/MongoDBCommunity':'MongoDB operator',
 'core.strimzi.io/StrimziPodSet':'Kafka (Strimzi)','kafka.strimzi.io/Kafka':'Kafka (Strimzi)','elasticsearch.k8s.elastic.co/Elasticsearch':'Elasticsearch (ECK)',
 'databases.spotahome.com/RedisFailover':'Redis (Spotahome operator)','rabbitmq.com/RabbitmqCluster':'RabbitMQ operator'};
/** An image reference's last path segment, without registry port, tag or digest. */
function imageName(ref){return typeof ref==='string'?ref.replace(/@.*$/,'').replace(/:[^/]*$/,'').split('/').pop():'';}
// First Class Disk IDs are single UUIDs. A VKS guest cluster's paravirtual CSI handle is not: it
// names the Supervisor claim whose PersistentVolume holds the disk ID.
const FCD_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const list=v=>Array.isArray(v)?v:[];

const GI=1024n**3n;
function gib(bytes){return bytes===null?null:Number(bytes*100n/GI)/100;}
/** Hours to copy at a sustained throughput (MiB/s), rounded to 0.1. */
function hours(bytes,mibps){return bytes===null||!(mibps>0)?null:Math.round(Number(bytes)/(mibps*1024*1024)/360)/10;}

/** The workloads that use a claim: declared volumes, and StatefulSet claims named <template>-<set>-<ordinal>. */
function consumers(items,claim){
 const out=new Set(claim.consumers||[]);
 for(const w of items.filter(r=>r.kind==='StatefulSet'&&(r.metadata.namespace||'default')===claim.namespace))
  for(const t of list(w.spec?.volumeClaimTemplates)){const prefix=`${t.metadata?.name}-${w.metadata.name}-`;if(claim.name.startsWith(prefix)&&/^\d+$/.test(claim.name.slice(prefix.length)))out.add(E.id(w));}
 if(claim.kind==='VolumeClaimTemplate')for(const c of claim.consumers||[])out.add(c);
 return [...out];
}

/**
 * The application that owns a claim's data: the workload's operator, or the image of a container
 * that mounts the claim (not a sidecar such as an exporter).
 */
function application(items,id,claim){
 const w=items.find(r=>E.id(r)===id);if(!w)return null;
 for(const o of list(w.metadata.ownerReferences)){const key=`${String(o?.apiVersion||'').split('/')[0]}/${o?.kind}`;if(Object.hasOwn(OPERATORS,key))return {name:OPERATORS[key],how:'the operator\'s own replication or backup on the target',evidence:`owned by ${o.kind} ${o.name}`};}
 const pod=E.pod(w)||{},volumes=list(pod.volumes).filter(v=>v?.persistentVolumeClaim?.claimName===claim.name).map(v=>v.name);
 if(claim.kind==='VolumeClaimTemplate'||(w.kind==='StatefulSet'&&!volumes.length))volumes.push(claim.kind==='VolumeClaimTemplate'?claim.name:(list(w.spec?.volumeClaimTemplates).find(t=>claim.name.startsWith(`${t?.metadata?.name}-${w.metadata.name}-`))?.metadata?.name));
 const containers=[...list(pod.initContainers),...list(pod.containers)].filter(c=>c&&typeof c==='object');
 const mounting=containers.filter(c=>list(c.volumeMounts).some(m=>volumes.includes(m?.name)));
 for(const c of mounting.length?mounting:containers)for(const [re,name,how] of APPS)if(re.test(imageName(c.image)))return {name,how,evidence:`image ${c.image}`};
 return null;
}

/** The target StorageClass to suggest: same name, else the target's default, else a vSphere class. */
function targetClass(dst,sourceClass){
 const classes=(dst?.items||[]).filter(r=>r.kind==='StorageClass');
 const same=classes.find(c=>c.metadata.name===sourceClass);if(same)return {name:same.metadata.name,provisioner:same.provisioner,why:'same name as the source'};
 const def=classes.find(c=>c.metadata?.annotations?.['storageclass.kubernetes.io/is-default-class']==='true');if(def)return {name:def.metadata.name,provisioner:def.provisioner,why:'the target\'s default class'};
 const vs=classes.find(c=>c.provisioner===VSPHERE);if(vs)return {name:vs.metadata.name,provisioner:vs.provisioner,why:'a vSphere class on the target'};
 return null;
}

/**
 * Recommendations for every source volume. options.copyMiBps (default 100) sets the throughput used
 * for estimates; options.rsyncMaxGiB (default 200) is the size above which a backup/restore is
 * preferred to a live file copy; options.vcenter says whether source and target share a vCenter
 * ('same', 'different', or unknown), which an inventory cannot show.
 */
function recommend(sourceRaw,targetRaw,options={}){
 const src=E.normalize(sourceRaw),dst=targetRaw?E.normalize(targetRaw):null,items=src.items;
 const mibps=Number(options.copyMiBps)>0?Number(options.copyMiBps):100,rsyncMax=Number(options.rsyncMaxGiB)>0?Number(options.rsyncMaxGiB):200;
 const vcenter=options.vcenter==='same'||options.vcenter==='different'?options.vcenter:null;
 const rows=[];
 for(const c of S.catalog(src)){
  const pv=items.find(r=>r.kind==='PersistentVolume'&&r.metadata.name===c.sourceVolume);
  const sc=items.find(r=>r.kind==='StorageClass'&&r.metadata.name===c.sourceClass);
  const driver=pv?.spec?.csi?.driver||sc?.provisioner||null,handle=pv?.spec?.csi?.volumeHandle||null;
  const bytes=S.quantity(c.request),users=consumers(items,c);
  const app=users.map(u=>application(items,u,c)).find(Boolean)||null;
  const tc=targetClass(dst,c.sourceClass),block=c.volumeMode==='Block',shared=list(c.accessModes).some(m=>m==='ReadWriteMany'||m==='ReadOnlyMany');
  const fileVolume=typeof handle==='string'&&handle.startsWith('file:'),guestVolume=driver===VSPHERE&&typeof handle==='string'&&!fileVolume&&!FCD_ID.test(handle);
  // Zero-copy keeps the vSphere disk: it needs the bound PersistentVolume (a First Class Disk ID, or
  // for a VKS source the Supervisor claim behind it), a single-writer volume, and a vSphere class on
  // the target. Across vCenters the disk is moved first with a helper VM and vMotion.
  const fcdFits=driver===VSPHERE&&typeof handle==='string'&&!fileVolume&&!shared&&tc?.provisioner===VSPHERE;
  const reasons=[],cautions=[],prerequisites=[],alternatives=[];
  let method;
  if(app){method='app-replication';reasons.push(`${app.name} (${app.evidence}): use ${app.how}. A volume copy of a running database is not consistent.`);}
  else if(fcdFits&&vcenter==='different'){method='vmotion-adoption';reasons.push('vSphere disk on a different vCenter: attach it to a helper VM, move the VM to the target vCenter with vMotion, then detach the disk and register it with the target Supervisor. No file-level copy, but vMotion transfers the disk\'s blocks.');}
  else if(fcdFits){method='fcd-adoption';reasons.push(guestVolume?'VKS volume backed by a vSphere disk: the disk stays in place, and its Supervisor claim is rebuilt for the target cluster. Nothing is copied.':'vSphere CSI volume backed by a First Class Disk: the disk stays in place and is registered with the target Supervisor (CnsRegisterVolume). Nothing is copied.');}
  else if(block){method='velero-kopia';reasons.push('Raw block volume: a file copy cannot move it; use the Velero CSI snapshot data mover (check that your Velero version moves block-mode volumes).');}
  else if(bytes!==null&&bytes>BigInt(Math.floor(rsyncMax))*GI){method='velero-kopia';reasons.push(`Larger than ${rsyncMax} GiB: a backup taken ahead of time and restored on the target keeps the final window predictable.`);}
  else {method='rsync-copy';reasons.push(bytes===null?'File volume of unknown size: a file copy with a final incremental sync.':'File volume: a file copy seeds the target, and a final incremental sync with writers stopped finishes it.');}
  for(const m of Object.keys(METHODS))if(m!==method&&!((m==='fcd-adoption'||m==='vmotion-adoption')&&(!fcdFits||(vcenter==='same'&&m==='vmotion-adoption')||(vcenter==='different'&&m==='fcd-adoption')))&&!(m==='rsync-copy'&&block)&&!(m==='app-replication'&&!app))alternatives.push(m);
  if(method==='fcd-adoption'||method==='vmotion-adoption'){
   if(method==='fcd-adoption'){
    if(vcenter==='same')prerequisites.push('The target Supervisor can reach the datastore that holds the disk, and its storage policy is assigned to the target vSphere Namespace.');
    else {prerequisites.push('Confirm that source and target are on the same vCenter and the target Supervisor can reach the disk\'s datastore.');cautions.push('Whether the clusters share a vCenter is not recorded for this project. If they do not, use vMotion to the target vCenter, then adoption.');}
   } else {
    prerequisites.push('vCenter privileges to create a powered-off helper VM, attach the disk to it, and migrate the VM across vCenters; compatible compute, storage and networking on the target.');
    prerequisites.push('After vMotion, look the disk up again on the target vCenter and register that disk: never reuse the source disk ID.');
    prerequisites.push('The disk\'s storage policy is assigned to the target vSphere Namespace.');
   }
   prerequisites.push(guestVolume?'Kubeconfigs for the source and target Supervisor namespaces: the volume\'s Supervisor claim is found there, and the target claim is created there and bound to a static PersistentVolume in the target cluster.'
    :'A CnsRegisterVolume in the target vSphere Namespace registers the disk as a Supervisor volume, which a static PersistentVolume in the target cluster then uses.');
   if(guestVolume)prerequisites.push(method==='vmotion-adoption'?'Protect the disk with a Supervisor snapshot before the source claim is removed, as in the validated procedure. Do not change the Supervisor PersistentVolume\'s reclaim policy.'
    :'Protect the disk before the source claim is removed, as the validated procedure for your case requires: a Supervisor snapshot when the target cluster uses the same Supervisor namespace; a powered-off helper VM holding the disk, then govc volume.rm -keep, when it uses another namespace (needs vCenter privileges). Do not change the Supervisor PersistentVolume\'s reclaim policy.');
   else if(c.reclaimPolicy!=='Retain')prerequisites.push(`Set the source PersistentVolume's reclaim policy to Retain first (it is ${c.reclaimPolicy}): otherwise deleting the source claim or namespace later deletes the disk the target now uses.`);
   prerequisites.push('Scale the source application to zero and confirm the volume is detached before the target attaches it: both clusters must never mount the disk at once.');
   cautions.push('There is no second copy of the data: take an independent backup first.');
  }
  if(method==='rsync-copy'||method==='velero-kopia'){
   if(!tc)prerequisites.push('Choose a target StorageClass: none was found in the target inventory.');
   prerequisites.push('Stop or quiesce the writers for the final sync, and record the point after which only the target accepts writes.');
  }
  if(method==='velero-kopia')prerequisites.push('Velero with a data mover on both clusters, sharing an object store (for example vSAN S3 or MinIO).');
  if(method==='rsync-copy')prerequisites.push('The source cluster can reach a temporary LoadBalancer on VKS over SSH, TCP 22 by default (pv-migrate with --rsync-push: the source pushes, so nothing is opened on the source).');
  if(shared)cautions.push('Shared (ReadWriteMany) volume: every writer must stop for the final sync, and the target class must support ReadWriteMany (vSAN File Services or NFS).');
  if(driver===VSPHERE&&!handle&&!app)cautions.push('vSphere volume, but its PersistentVolume was not in the inventory: adoption needs the disk ID, so a copy is recommended until it is collected.');
  if(fileVolume)cautions.push('vSAN file share (file volume): adoption does not apply; copy the files.');
  if(bytes===null&&c.request!=='Unspecified')cautions.push(`Size "${c.request}" could not be read; estimates are unavailable.`);
  rows.push({id:c.id,kind:c.kind,namespace:c.namespace,name:c.name,request:c.request,gib:gib(bytes),accessModes:list(c.accessModes),volumeMode:c.volumeMode,reclaimPolicy:c.reclaimPolicy,
   sourceClass:c.sourceClass,driver,consumers:users,application:app,
   method,label:METHODS[method].label,strategy:METHODS[method].strategy,downtime:METHODS[method].downtime,reference:METHODS[method].reference,vksSource:guestVolume,
   reasons,cautions,prerequisites,alternatives,
   targetClass:tc,copyHours:METHODS[method].copies?hours(bytes,mibps):null,counted:true});
 }
 // A StatefulSet template and the claims made from it describe the same storage: when claims exist,
 // the template follows them and is left out of totals; otherwise it counts once per replica.
 for(const t of rows.filter(r=>r.kind==='VolumeClaimTemplate')){
  const [ns,,set]=t.id.split('/'),prefix=`${t.name}-${set}-`;
  const claims=rows.filter(r=>r.kind==='PersistentVolumeClaim'&&r.namespace===ns&&r.name.startsWith(prefix)&&/^\d+$/.test(r.name.slice(prefix.length)));
  if(claims.length){
   const first=claims[0];t.counted=false;
   Object.assign(t,{method:first.method,label:first.label,strategy:first.strategy,downtime:first.downtime,reference:first.reference,copyHours:null});
   t.reasons=[`Covered by its ${claims.length} claim${claims.length>1?'s':''} (${claims.map(c=>c.name).join(', ')}); follow their plan. New replicas get claims from this template.`];
  } else {
   const sts=items.find(r=>r.kind==='StatefulSet'&&(r.metadata.namespace||'default')===ns&&r.metadata.name===set),replicas=Number.isInteger(sts?.spec?.replicas)?sts.spec.replicas:1;
   t.replicas=replicas;if(t.gib!==null)t.gib=Math.round(t.gib*replicas*100)/100;if(t.copyHours!==null)t.copyHours=Math.round(t.copyHours*replicas*10)/10;
   t.cautions.push(`No claims from this template were observed; sizes and estimates assume ${replicas} replica${replicas>1?'s':''}.`);
  }
 }
 const total=m=>rows.filter(r=>r.method===m&&r.counted).reduce((a,r)=>a+(r.gib||0),0);
 return {schemaVersion:1,copyMiBps:mibps,rsyncMaxGiB:rsyncMax,vcenter,rows,
  totals:Object.fromEntries(Object.keys(METHODS).map(m=>[m,{volumes:rows.filter(r=>r.method===m&&r.counted).length,gib:Math.round(total(m)*100)/100}]))};
}

/**
 * Ways to move one set of volumes (an application group), side by side: how long the copying takes,
 * and how much of it falls inside the downtime. Planning figures only, from the volumes' sizes and
 * the throughput the project assumes; a volume's size is what it was provisioned with, since an
 * inventory does not say how full it is.
 *
 * rows: recommendation rows (from recommend) of the volumes; options.copyMiBps is the assumed
 * throughput, options.parallel how many direct copies run at once. A method is offered for the set
 * only when it fits every volume.
 */
function compare(rows,options={}){
 const mibps=Number(options.copyMiBps)>0?Number(options.copyMiBps):100,parallel=Math.max(1,Math.floor(Number(options.parallel)||1));
 const volumes=rows.filter(r=>r.kind==='PersistentVolumeClaim'),n=volumes.length;
 const sized=volumes.every(v=>typeof v.gib==='number'),total=sized?volumes.reduce((a,v)=>a+v.gib,0):null;
 // Minutes to pass `gib` once at the assumed throughput.
 const pass=g=>g===null?null:Math.ceil(g*1024/mibps/60);
 const once=pass(total),each=5,batches=Math.ceil(n/parallel);
 const fits=m=>volumes.filter(v=>v.method===m||v.alternatives.includes(m)).length;
 const out=[];
 const add=(method,o)=>{const f=fits(method);out.push({method,label:METHODS[method].label,strategy:METHODS[method].strategy,fits:f,fitsAll:n>0&&f===n,aheadMinutes:null,downtimeMinutes:null,passes:0,...o});};
 if(!n)return {copyMiBps:mibps,parallel,volumes:0,gib:0,methods:[],shortestDowntime:null,leastCopying:null};
 add('fcd-adoption',{passes:0,aheadMinutes:0,downtimeMinutes:n*each,
  notes:['No data is copied: each vSphere disk stays where it is and is registered with the target. The time is the same for any size.','Allow about '+each+' minutes of work per volume. There is no second copy of the data: back it up first.']});
 add('rsync-copy',{passes:1,aheadMinutes:once,downtimeMinutes:batches*2,downtimePlus:'the changes since the first copy',
  notes:['One pass, source to target. The first copy runs while the application runs; only the final pass, which sends what changed since, falls in the downtime.','Up to '+parallel+' cop'+(parallel===1?'y runs':'ies run')+' at once. Needs a data login per namespace on each cluster.']});
 add('velero-kopia',{passes:3,aheadMinutes:0,downtimeMinutes:once===null?null:once*3,
  notes:['Three passes, all inside the downtime: the source clones each volume from its snapshot at its full size, the clone is uploaded to S3, and the target downloads it.','Needs no connection between the clusters, only S3. On vSphere the clone alone can take as long as a copy.']});
 add('vmotion-adoption',{passes:1,aheadMinutes:0,downtimeMinutes:once===null?null:once+n*each,
  notes:['vMotion moves each disk\'s blocks to the target vCenter once, with the application stopped, then the disk is registered there.']});
 add('app-replication',{passes:0,
  notes:['The application copies its own data to replicas on the target while it runs. The time depends on the application; the downtime is the switch of writers.']});
 const ranked=out.filter(m=>m.fitsAll&&m.downtimeMinutes!==null).sort((a,b)=>a.downtimeMinutes-b.downtimeMinutes);
 // Two different bests: the shortest stop of the application, and the least data moved in all.
 const work=m=>(m.aheadMinutes||0)+m.downtimeMinutes,least=[...ranked].sort((a,b)=>a.passes-b.passes||work(a)-work(b));
 return {copyMiBps:mibps,parallel,volumes:n,gib:total===null?null:Math.round(total*100)/100,methods:out.filter(m=>m.fits>0),
  shortestDowntime:ranked.length?ranked[0].method:null,leastCopying:least.length?least[0].method:null};
}
/**
 * How each workload of a group moves, for the group's page: one line per workload with the least that
 * has to be done for it. rows: recommendation rows of the group's volumes, each with `chosen`, the
 * method decided for it (or null). Suggested where nothing is decided: keep the volume in sync with the
 * direct copy when a file copy can move it, else Velero. A way that copies less is named beside it.
 */
function workloadPlan(rows,workloads){
 return workloads.map(id=>{
  const [ns]=id.split('/'),mine=rows.filter(r=>r.kind==='PersistentVolumeClaim'&&(r.consumers.includes(id)||(r.namespace===ns&&r.consumers.includes(id.slice(ns.length+1)))));
  if(!mine.length)return {workload:id,volumes:0,gib:0,way:'redeploy',decided:true,downtime:'none for data',why:'No volumes: it is deployed on the target and traffic is switched.',less:null};
  const wayOf=r=>r.chosen||(r.volumeMode!=='Block'?'rsync-copy':'velero-kopia'),ways=[...new Set(mine.map(wayOf))],sized=mine.every(r=>typeof r.gib==='number');
  const way=ways.length===1?ways[0]:'mixed',offers=m=>mine.every(r=>r.method===m||r.alternatives.includes(m));
  const TEXT={'rsync-copy':['the last changes only','Copied while the application runs and kept in sync; only what changed since the last pass is copied with it stopped.'],
   'velero-kopia':['the whole backup and restore','Backed up to S3 and restored with the application stopped throughout.'],
   'fcd-adoption':['minutes, whatever the size','The vSphere disk stays where it is and is registered with the target. Nothing is copied. Assisted: you run the script.'],
   'vmotion-adoption':['while vMotion moves the disk','The disk is moved to the target vCenter, then registered there. Assisted.'],
   'app-replication':['the switch of writers','The application copies its own data to the target. You set this up.'],mixed:['set by its slowest volume','Its volumes are decided for different methods.']};
  const [downtime,why]=TEXT[way]||['not known','Decided as '+way+'.'];
  const app=mine.map(r=>r.application).find(Boolean);
  const less=way==='fcd-adoption'||way==='app-replication'?null:offers('fcd-adoption')?'Zero-copy adoption may fit (vSphere disks), if both clusters reach the same datastore.':app?app.name+' can replicate its own data: '+app.how+'.':null;
  return {workload:id,volumes:mine.length,gib:sized?Math.round(mine.reduce((a,r)=>a+r.gib,0)*100)/100:null,way,decided:mine.every(r=>r.chosen),downtime,why,less};
 });
}
root.MigrationDataMover={recommend,compare,workloadPlan,METHODS};if(typeof module!=='undefined')module.exports=root.MigrationDataMover;
})(typeof window!=='undefined'?window:globalThis);
