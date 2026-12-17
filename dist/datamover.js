(function(root){
'use strict';
/*
 * Per-volume data movement recommendations for a migration to VKS. Read-only: this module decides
 * which method fits each persistent volume and why, what the target must provide, and roughly how
 * long a copy would take. Nothing here moves data.
 *
 * Methods, in order of preference when several fit:
 *  - app-replication  the application copies its own data (database or operator replica on the target)
 *  - fcd-adoption     the vSphere disk (First Class Disk) behind the volume is handed to the target as is
 *  - rsync-copy       a file-level copy between two volumes (pv-migrate style), with a short final sync
 *  - velero-kopia     backup on the source and restore on the target (Velero with Kopia or a CSI data mover)
 */
const E=root.MigrationEngine||(typeof require!=='undefined'?require('./engine.js'):null);
const S=root.MigrationStorage||(typeof require!=='undefined'?require('./storage.js'):null);

const METHODS={
 'app-replication':{label:'Application replication',strategy:'Application replication',copies:false,downtime:'Minimal: switch writers to the target replica'},
 'fcd-adoption':{label:'vSphere volume adoption (FCD)',strategy:'vSphere volume adoption (FCD)',copies:false,downtime:'Detach, re-register and attach: the application is down for the move'},
 'rsync-copy':{label:'File copy (rsync)',strategy:'Rsync volume copy',copies:true,downtime:'Short: final incremental sync with writers stopped'},
 'velero-kopia':{label:'Backup and restore (Velero/Kopia)',strategy:'Velero/Kopia backup and restore',copies:true,downtime:'Writers stopped from the final backup until restore completes'},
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
// First Class Disk IDs are single UUIDs. A VKS guest cluster's paravirtual CSI handle is not: its
// disk is a Supervisor volume, which this plan does not adopt automatically.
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
 * preferred to a live file copy.
 */
function recommend(sourceRaw,targetRaw,options={}){
 const src=E.normalize(sourceRaw),dst=targetRaw?E.normalize(targetRaw):null,items=src.items;
 const mibps=Number(options.copyMiBps)>0?Number(options.copyMiBps):100,rsyncMax=Number(options.rsyncMaxGiB)>0?Number(options.rsyncMaxGiB):200;
 const rows=[];
 for(const c of S.catalog(src)){
  const pv=items.find(r=>r.kind==='PersistentVolume'&&r.metadata.name===c.sourceVolume);
  const sc=items.find(r=>r.kind==='StorageClass'&&r.metadata.name===c.sourceClass);
  const driver=pv?.spec?.csi?.driver||sc?.provisioner||null,handle=pv?.spec?.csi?.volumeHandle||null;
  const bytes=S.quantity(c.request),users=consumers(items,c);
  const app=users.map(u=>application(items,u,c)).find(Boolean)||null;
  const tc=targetClass(dst,c.sourceClass),block=c.volumeMode==='Block',shared=list(c.accessModes).some(m=>m==='ReadWriteMany'||m==='ReadOnlyMany');
  const fileVolume=typeof handle==='string'&&handle.startsWith('file:'),guestVolume=driver===VSPHERE&&typeof handle==='string'&&!fileVolume&&!FCD_ID.test(handle);
  // Adoption hands over a known First Class Disk: it needs the bound PersistentVolume's disk ID, a
  // single-writer volume, and a vSphere class on the target.
  const fcdFits=driver===VSPHERE&&typeof handle==='string'&&FCD_ID.test(handle)&&!shared&&tc?.provisioner===VSPHERE;
  const reasons=[],cautions=[],prerequisites=[],alternatives=[];
  let method;
  if(app){method='app-replication';reasons.push(`${app.name} (${app.evidence}): use ${app.how}. A volume copy of a running database is not consistent.`);}
  else if(fcdFits){method='fcd-adoption';reasons.push('vSphere CSI volume on both sides: the disk can be handed over without copying data.');}
  else if(block){method='velero-kopia';reasons.push('Raw block volume: a file copy cannot move it; use a CSI snapshot data mover (Velero 1.12 or later).');}
  else if(bytes!==null&&bytes>BigInt(Math.floor(rsyncMax))*GI){method='velero-kopia';reasons.push(`Larger than ${rsyncMax} GiB: a backup taken ahead of time and restored on the target keeps the final window predictable.`);}
  else {method='rsync-copy';reasons.push(bytes===null?'File volume of unknown size: a file copy with a final incremental sync.':'File volume: a file copy seeds the target, and a final incremental sync with writers stopped finishes it.');}
  for(const m of Object.keys(METHODS))if(m!==method&&!(m==='fcd-adoption'&&!fcdFits)&&!(m==='rsync-copy'&&block)&&!(m==='app-replication'&&!app))alternatives.push(m);
  if(method==='fcd-adoption'){
   prerequisites.push('Source and target run on the same vCenter, and the target Supervisor can reach the datastore that holds the disk.');
   prerequisites.push('In VKS, the disk is registered as a Supervisor volume in the target vSphere Namespace and bound to a static PersistentVolume in the guest cluster.');
   if(c.reclaimPolicy!=='Retain')prerequisites.push(`Set the source PersistentVolume's reclaim policy to Retain first (it is ${c.reclaimPolicy}): otherwise deleting the source claim or namespace later deletes the disk the target now uses.`);
   cautions.push('The source must stop using the volume before the disk is detached; there is no copy to fall back on, so back it up first.');
  }
  if(method==='rsync-copy'||method==='velero-kopia'){
   if(!tc)prerequisites.push('Choose a target StorageClass: none was found in the target inventory.');
   prerequisites.push('Stop or quiesce the writers for the final sync, and record the point after which only the target accepts writes.');
  }
  if(method==='velero-kopia')prerequisites.push('Velero with a data mover on both clusters, sharing an object store (for example vSAN S3 or MinIO).');
  if(method==='rsync-copy')prerequisites.push('A network path for the copy between the clusters (a temporary rsync endpoint or an SSH tunnel), allowed by network policy and the firewall.');
  if(shared)cautions.push('Shared (ReadWriteMany) volume: every writer must stop for the final sync, and the target class must support ReadWriteMany (vSAN File Services or NFS).');
  if(driver===VSPHERE&&!handle&&!app)cautions.push('vSphere volume, but its PersistentVolume was not in the inventory: adoption needs the disk ID, so a copy is recommended until it is collected.');
  if(guestVolume&&!app)cautions.push('VKS guest-cluster volume (paravirtual CSI): its disk is a Supervisor volume, so adoption would go through the Supervisor namespace and is not planned here; a copy is recommended.');
  if(fileVolume)cautions.push('vSAN file share (file volume): adoption does not apply; copy the files.');
  if(bytes===null&&c.request!=='Unspecified')cautions.push(`Size "${c.request}" could not be read; estimates are unavailable.`);
  rows.push({id:c.id,kind:c.kind,namespace:c.namespace,name:c.name,request:c.request,gib:gib(bytes),accessModes:list(c.accessModes),volumeMode:c.volumeMode,reclaimPolicy:c.reclaimPolicy,
   sourceClass:c.sourceClass,driver,consumers:users,application:app,
   method,label:METHODS[method].label,strategy:METHODS[method].strategy,downtime:METHODS[method].downtime,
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
   Object.assign(t,{method:first.method,label:first.label,strategy:first.strategy,downtime:first.downtime,copyHours:null});
   t.reasons=[`Covered by its ${claims.length} claim${claims.length>1?'s':''} (${claims.map(c=>c.name).join(', ')}); follow their plan. New replicas get claims from this template.`];
  } else {
   const sts=items.find(r=>r.kind==='StatefulSet'&&(r.metadata.namespace||'default')===ns&&r.metadata.name===set),replicas=Number.isInteger(sts?.spec?.replicas)?sts.spec.replicas:1;
   t.replicas=replicas;if(t.gib!==null)t.gib=Math.round(t.gib*replicas*100)/100;if(t.copyHours!==null)t.copyHours=Math.round(t.copyHours*replicas*10)/10;
   t.cautions.push(`No claims from this template were observed; sizes and estimates assume ${replicas} replica${replicas>1?'s':''}.`);
  }
 }
 const total=m=>rows.filter(r=>r.method===m&&r.counted).reduce((a,r)=>a+(r.gib||0),0);
 return {schemaVersion:1,copyMiBps:mibps,rsyncMaxGiB:rsyncMax,rows,
  totals:Object.fromEntries(Object.keys(METHODS).map(m=>[m,{volumes:rows.filter(r=>r.method===m&&r.counted).length,gib:Math.round(total(m)*100)/100}]))};
}

root.MigrationDataMover={recommend,METHODS};if(typeof module!=='undefined')module.exports=root.MigrationDataMover;
})(typeof window!=='undefined'?window:globalThis);
