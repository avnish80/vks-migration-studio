#!/usr/bin/env python3
"""Moves the volumes of an application group to a target cluster with Velero: one backup on the source
with the volume data moved to S3 (CSI snapshot data movement), then one restore of the claims on the
target. Follows the VKS validated procedure for Velero with S3-compatible storage.

  velero-runner.py preflight --request request.json --out receipt.json
  velero-runner.py move      --request request.json --out receipt.json [--progress file]

Rules this runner keeps:
  - Nothing on the source is changed except for the Backup object it creates in the Velero namespace
    (Velero then takes and removes its own temporary snapshots). No label is put on any source object.
  - The applications must be stopped: it refuses while any Pod uses a claim it would move.
  - It restores claims and volumes only, never workloads, and never over a claim that already exists.
  - The target reads the source's backups through a read-only backup location.
  - Nothing is forced. A check that cannot be answered counts as failed.
"""
import argparse,datetime,json,os,re,signal,subprocess,sys,time
from pathlib import Path

LABEL='migration-studio.openai/move'
NAME=re.compile(r'^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$')
STOP=[]

def now():return datetime.datetime.now(datetime.timezone.utc).isoformat()
class Refused(Exception):
    """A check failed, or a step did not complete."""
class Kubectl(RuntimeError):
    def __init__(self,message,stderr=''):super().__init__(message);self.stderr=stderr

def kubectl(context,args,body=None,timeout=60):
    try:result=subprocess.run(['kubectl','--context='+context,'--request-timeout=30s']+args,input=body,capture_output=True,text=True,timeout=timeout)
    except subprocess.TimeoutExpired:raise Kubectl('kubectl did not answer in time')
    if result.returncode:raise Kubectl('kubectl request failed',result.stderr)
    return result.stdout

def get(context,args,what=None):
    """One object or list as a dict, None when it does not exist. Any other failure is an error."""
    try:return json.loads(kubectl(context,['get']+args+['-o','json']))
    except Kubectl as e:
        what=what or ' '.join(a for a in args if not a.startswith('-'))
        if 'Forbidden' in e.stderr or 'forbidden' in e.stderr:raise Refused('The Velero login is not allowed to read '+what+'. Bring its permissions up to date with: scripts/velero-kubeconfig.sh <context> source|target --refresh')
        if 'Error from server (NotFound)' in e.stderr:return None
        if "doesn't have a resource type" in e.stderr or 'the server could not find the requested resource' in e.stderr:raise Refused('The cluster has no '+what+': is Velero (data protection) installed there?')
        raise Refused('The cluster did not answer a request for '+what+'.')

def validate_request(r):
    if not isinstance(r,dict) or r.get('kind')!='VeleroMoveRequest':raise Refused('Invalid move request')
    for side in ('source','target'):
        s=r.get(side)
        if not isinstance(s,dict):raise Refused('Invalid move request')
        ctx=s.get('context')
        if not isinstance(ctx,str) or not ctx or len(ctx)>300 or ctx.startswith('-') or re.search(r'\s',ctx):raise Refused('Invalid context name')
        if not isinstance(s.get('clusterUid'),str) or not s['clusterUid']:raise Refused('The cluster identity of the '+side+' is not known; check the cluster on the Clusters page first.')
        if not isinstance(s.get('veleroNamespace','velero'),str) or not NAME.match(s.get('veleroNamespace','velero')):raise Refused('Invalid Velero namespace')
    if r['source']['clusterUid']==r['target']['clusterUid']:raise Refused('Source and target are the same cluster.')
    if not isinstance(r.get('name'),str) or not re.fullmatch(r'[a-z0-9]([a-z0-9-]{0,50}[a-z0-9])?',r['name']):raise Refused('Invalid move request')
    claims=r.get('claims')
    if not isinstance(claims,list) or not claims:raise Refused('This group has no volumes to move.')
    for c in claims:
        if not isinstance(c,dict) or not all(isinstance(c.get(k),str) and NAME.match(c[k]) for k in ('namespace','name')):raise Refused('Invalid claim in the move request')
        if c.get('targetClass') is not None and (not isinstance(c['targetClass'],str) or not NAME.match(c['targetClass'])):raise Refused('Invalid target StorageClass name')
    return r

def identity(side,s,checks):
    system=get(s['context'],['namespace','kube-system'])
    ok=(system or {}).get('metadata',{}).get('uid')==s['clusterUid']
    checks.append({'name':side+' cluster identity','ok':ok,'detail':'' if ok else 'The login "'+s['context']+'" reaches a different cluster than the one registered.'})
    if not ok:raise Refused(checks[-1]['detail'])

def location_key(bsl):
    spec=bsl.get('spec',{});store=spec.get('objectStorage',{})
    return (spec.get('provider'),store.get('bucket'),(store.get('prefix') or '').strip('/'),(spec.get('config') or {}).get('s3Url'),(spec.get('config') or {}).get('region'))

def velero_checks(r,checks):
    """Velero on both sides, the source's backup location, and a read-only view of it on the target."""
    src=r['source'];dst=r['target'];sns=src.get('veleroNamespace','velero');tns=dst.get('veleroNamespace','velero')
    for side,s,ns in (('source',src,sns),('target',dst,tns)):
        d=get(s['context'],['deployment','-n',ns,'velero'])
        if not d or not d.get('status',{}).get('readyReplicas'):raise Refused('Velero is not running in namespace '+ns+' on the '+side+'. Enable data protection there first.')
        agents=get(s['context'],['daemonset','-n',ns,'node-agent'])
        if not agents or not agents.get('status',{}).get('numberReady'):raise Refused('The Velero node agent is not running on the '+side+': volume data cannot be moved to or from S3 without it.')
    lists=get(src['context'],['backupstoragelocations.velero.io','-n',sns],'Velero backup locations') or {}
    available=[b for b in lists.get('items',[]) if b.get('status',{}).get('phase')=='Available' and b.get('spec',{}).get('accessMode','ReadWrite')!='ReadOnly']
    wanted=src.get('backupLocation')
    chosen=[b for b in available if b['metadata']['name']==wanted] if wanted else ([b for b in available if b.get('spec',{}).get('default')] or available)
    if not chosen:raise Refused('The source has no writable, Available Velero backup location'+(' named '+wanted if wanted else '')+'.')
    if len(chosen)>1 and not wanted:raise Refused('The source has several backup locations ('+', '.join(b['metadata']['name'] for b in chosen)+') and none is the default. Set STUDIO_VELERO_SOURCE_LOCATION to the one to use.')
    source_bsl=chosen[0]
    checks.append({'name':'source backup location','ok':True,'detail':source_bsl['metadata']['name']+': bucket '+str(location_key(source_bsl)[1])+', prefix '+(location_key(source_bsl)[2] or '(none)')})
    tl=get(dst['context'],['backupstoragelocations.velero.io','-n',tns],'Velero backup locations') or {}
    same=[b for b in tl.get('items',[]) if location_key(b)==location_key(source_bsl)]
    if not same:raise Refused('The target has no backup location for the source\'s backups (bucket '+str(location_key(source_bsl)[1])+', prefix '+(location_key(source_bsl)[2] or '(none)')+'). Create it once with: scripts/velero-source-location.sh <source-context> <target-context>')
    view=same[0]
    if view.get('spec',{}).get('accessMode')!='ReadOnly':raise Refused('The target\'s backup location "'+view['metadata']['name']+'" for the source\'s backups is not read-only. Recreate it with scripts/velero-source-location.sh.')
    if view.get('status',{}).get('phase')!='Available':raise Refused('The target\'s backup location "'+view['metadata']['name']+'" is not Available: the target cannot read the source\'s backups. Check its credentials and the S3 address.')
    checks.append({'name':'target view of the source backups','ok':True,'detail':view['metadata']['name']+' (read-only)'})
    return source_bsl['metadata']['name'],view['metadata']['name']

WHAT={'backups':'backup','restores':'restore'}
# Velero's phase names, in plain words.
PHASES={'New':'queued','InProgress':'in progress','WaitingForPluginOperations':'moving the volume data','WaitingForPluginOperationsPartiallyFailed':'moving the remaining volume data (at least one volume failed)',
    'Finalizing':'finishing','FinalizingPartiallyFailed':'finishing (at least one volume failed)','Completed':'completed','PartiallyFailed':'partially failed','Failed':'failed','FailedValidation':'rejected by Velero'}
def say(phase):return PHASES.get(phase,str(phase))

def waiting_for_node(claims,binding,context):
    """What to tell the operator when restored claims wait for a node that no Pod will ever choose, or None."""
    stuck=[p for p in claims if p.get('status',{}).get('phase')=='Pending' and not p.get('spec',{}).get('volumeName')
        and any(k.startswith('velero.io/') for k in (p.get('spec',{}).get('selector') or {}).get('matchLabels',{}))
        and binding.get(p.get('spec',{}).get('storageClassName'))=='WaitForFirstConsumer'
        and 'volume.kubernetes.io/selected-node' not in p.get('metadata',{}).get('annotations',{})]
    if not stuck:return None
    by_ns={}
    for p in stuck:by_ns.setdefault(p['metadata']['namespace'],[]).append(p['metadata']['name'])
    classes=sorted({p['spec']['storageClassName'] for p in stuck})
    return ('Waiting for you: '+str(len(stuck))+' claim'+('s' if len(stuck)>1 else '')+' use'+('' if len(stuck)>1 else 's')+' '+', '.join(classes)+', which binds only when a Pod uses the claim, and this restore brings no Pods. '
        'Name a worker node of the target for each (in the zone the application will run in) and the downloads start. Name them all now: Velero runs one download per node at a time and queues the rest, and a claim left unnamed holds up the others. Each large download needs a few GiB of free local disk on its node. '
        +' ; '.join('kubectl --context '+(context[:-7] if context.endswith('-velero') else context)+' -n '+ns+' annotate pvc '+' '.join(sorted(names))+' volume.kubernetes.io/selected-node=<node>' for ns,names in sorted(by_ns.items())))

def claim_checks(r,checks):
    """Every claim Bound on the source and unused; none of them present on the target; one snapshot class per driver."""
    src=r['source'];dst=r['target'];facts=[];drivers={}
    classes=get(src['context'],['volumesnapshotclasses.snapshot.storage.k8s.io'],'VolumeSnapshotClasses') or {}
    by_driver={}
    for c in classes.get('items',[]):by_driver.setdefault(c.get('driver'),[]).append(c)
    namespaces=sorted({c['namespace'] for c in r['claims']})
    for ns in namespaces:
        t=get(dst['context'],['namespace',ns])
        if not t or t.get('metadata',{}).get('deletionTimestamp'):raise Refused('Namespace '+ns+' does not exist on the target. Create it with the labels, quotas and policies it needs first.')
        # Velero selects by namespace: every claim in it is backed up and restored, so every one must be meant to move.
        listed=get(src['context'],['pvc','-n',ns]) or {}
        expected={c['name'] for c in r['claims'] if c['namespace']==ns}
        extra=sorted(p['metadata']['name'] for p in listed.get('items',[]) if p['metadata']['name'] not in expected)
        if extra:raise Refused('Namespace '+ns+' has claims that are not part of this move: '+', '.join(extra[:5])+('…' if len(extra)>5 else '')+'. Velero moves a whole namespace: give them the Velero decision and add their workloads to the group, or move them out first.')
        pods=get(src['context'],['pods','-n',ns]) or {}
        using=sorted({p['metadata']['name'] for p in pods.get('items',[]) if any((v.get('persistentVolumeClaim') or {}).get('claimName') in expected for v in p.get('spec',{}).get('volumes',[]) or [])})
        if using:raise Refused('Pods in namespace '+ns+' on the source still use the claims: '+', '.join(using[:5])+'. Scale the applications to zero and wait for their Pods to end.')
    for c in r['claims']:
        where=c['namespace']+'/'+c['name']
        pvc=get(src['context'],['pvc','-n',c['namespace'],c['name']])
        if not pvc or pvc['metadata'].get('deletionTimestamp') or pvc.get('status',{}).get('phase')!='Bound':raise Refused('The source claim '+where+' does not exist or is not Bound.')
        pv=get(src['context'],['pv',pvc['spec']['volumeName']])
        driver=((pv or {}).get('spec',{}).get('csi') or {}).get('driver')
        if not driver:raise Refused('The source claim '+where+' is not a CSI volume: Velero cannot snapshot it and move its data. Use a direct copy for it.')
        options=by_driver.get(driver,[])
        marked=[o for o in options if o['metadata'].get('labels',{}).get('velero.io/csi-volumesnapshot-class')=='true']
        pick=(marked or options)
        if not pick:raise Refused('The source has no VolumeSnapshotClass for '+driver+' (claim '+where+').')
        if len(pick)>1:raise Refused('The source has several VolumeSnapshotClasses for '+driver+' and none is marked for Velero.')
        drivers[driver]=pick[0]['metadata']['name']
        if get(dst['context'],['pvc','-n',c['namespace'],c['name']]) is not None:raise Refused('The claim '+where+' already exists on the target. Velero does not restore over an existing claim: remove it there if it is left from an earlier attempt, or leave this claim out.')
        target_class=c.get('targetClass') or pvc['spec'].get('storageClassName')
        if not target_class or get(dst['context'],['storageclass',target_class]) is None:raise Refused('StorageClass '+str(target_class)+' for '+where+' does not exist on the target. Record a target class in the claim\'s decision.')
        facts.append({'namespace':c['namespace'],'name':c['name'],'uid':pvc['metadata']['uid'],'size':pvc.get('status',{}).get('capacity',{}).get('storage'),'sourceClass':pvc['spec'].get('storageClassName'),'targetClass':target_class})
    checks.append({'name':'claims','ok':True,'detail':str(len(facts))+' claim'+('s' if len(facts)!=1 else '')+' in '+', '.join(namespaces)+'; no Pod uses them; none exists on the target'})
    checks.append({'name':'snapshot classes','ok':True,'detail':', '.join(d+' → '+n for d,n in sorted(drivers.items()))})
    return facts,namespaces,drivers

def progress(path,text):
    if not path:return
    try:
        with open(path+'.tmp','w') as f:f.write(text)
        os.replace(path+'.tmp',path)
    except OSError:pass

def wait_phase(context,kind,ns,name,timeout,on_wait,done=('Completed','PartiallyFailed','Failed','FailedValidation')):
    """Waits for a Backup or Restore to end. Returns the object."""
    deadline=time.time()+timeout;missing=0
    while True:
        o=get(context,[kind,'-n',ns,name])
        if o is None:
            missing+=1
            if missing>5:raise Refused('The '+WHAT.get(kind.split('.')[0],kind.split('.')[0])+' '+name+' was deleted in Velero while it was running, so the move stopped. '+('Nothing was restored.' if kind.startswith('backups') else 'The backup is still in S3; remove the claims this restore left on the target before running the move again.'))
        else:
            missing=0;phase=o.get('status',{}).get('phase','New')
            if phase in done:return o
            on_wait(o,phase)
        if STOP:raise Refused('The engine was stopped during the move. The '+kind.split('.')[0]+' '+name+' keeps running in Velero; look at it there before trying again.')
        if time.time()>deadline:raise Refused('The '+kind.split('.')[0]+' '+name+' did not finish in the time allowed. It may still be running in Velero.')
        time.sleep(5)

def transferred(context,ns,kind,label):
    """Bytes done and total over the data movements of one backup or restore, or None when not readable."""
    try:items=(get(context,[kind,'-n',ns,'-l',label]) or {}).get('items',[])
    except Refused:return None
    done=sum(int((i.get('status',{}).get('progress') or {}).get('bytesDone') or 0) for i in items)
    total=sum(int((i.get('status',{}).get('progress') or {}).get('totalBytes') or 0) for i in items)
    return done,total,len(items),sum(1 for i in items if i.get('status',{}).get('phase')=='Completed')

def broken(context,ns,kind,label):
    """The data movements of one backup or restore that have already failed or were cancelled: name and Velero's message."""
    try:items=(get(context,[kind,'-n',ns,'-l',label]) or {}).get('items',[])
    except Refused:return []
    return [(i['metadata']['name'],str(i.get('status',{}).get('message') or '')[:200]) for i in items if i.get('status',{}).get('phase') in ('Failed','Canceled')]

def size(n):
    for unit in ('B','KiB','MiB','GiB','TiB'):
        if n<1024 or unit=='TiB':return ('%.1f %s'%(n,unit)) if unit!='B' else str(int(n))+' B'
        n/=1024

def move(r,receipt,progress_file):
    src=r['source'];dst=r['target'];sns=src.get('veleroNamespace','velero');tns=dst.get('veleroNamespace','velero')
    timeout=int(r.get('timeoutSeconds',86400));name=r['name'];facts=receipt['claims'];labels={LABEL:r['moveId']}
    wait_for=str(max(1,timeout//60))+'m0s'
    backup={'apiVersion':'velero.io/v1','kind':'Backup','metadata':{'name':name,'namespace':sns,'labels':labels,
        # The snapshot class is named here, so nothing has to be labelled on the source.
        'annotations':{'velero.io/csi-volumesnapshot-class_'+d:n for d,n in receipt['snapshotClasses'].items()}},
        'spec':{'includedNamespaces':receipt['namespaces'],'includedResources':['persistentvolumeclaims','persistentvolumes'],'snapshotMoveData':True,
                'storageLocation':receipt['sourceLocation'],'ttl':r.get('ttl','168h0m0s'),
                # Velero ends a backup when its own wait for the uploads runs out (the server default, one hour
                # on some installations), even while the uploads are still running. The wait is set here to the
                # time this move is allowed, so that a slow snapshot clone or a large volume is waited for.
                'itemOperationTimeout':wait_for,'csiSnapshotTimeout':wait_for}}
    try:kubectl(src['context'],['create','-f','-'],json.dumps(backup))
    except Kubectl as e:raise Refused('The backup could not be created on the source'+(': a backup with this name already exists.' if 'AlreadyExists' in e.stderr else ': the Velero login is not allowed to, or Velero rejected it.'))
    receipt['backup']=name;receipt['status']='Failed';started=time.time()
    def backing(o,phase):
        t=transferred(src['context'],sns,'datauploads.velero.io','velero.io/backup-name='+name)
        progress(progress_file,'Backup '+say(phase)+(': '+size(t[0])+' of '+size(t[1])+' uploaded, '+str(t[3])+' of '+str(t[2])+' volumes done' if t and t[2] else ''))
        # One failed upload already decides the move: it is said now, not when Velero gives up on the rest.
        bad=broken(src['context'],sns,'datauploads.velero.io','velero.io/backup-name='+name)
        if bad:raise Refused('The upload of '+str(len(bad))+' volume'+('s' if len(bad)>1 else '')+' failed in Velero ('+bad[0][0]+(': '+bad[0][1] if bad[0][1] else '')+'), so this move cannot complete. Nothing was restored, and the source is unchanged. The backup '+name+' may still be running for the other volumes: delete it in Velero with a DeleteBackupRequest before moving again, or move these volumes with the direct copy.')
    done=wait_phase(src['context'],'backups.velero.io',sns,name,timeout,backing)
    status=done.get('status',{});receipt['backupPhase']=status.get('phase');receipt['backupErrors']=status.get('errors',0);receipt['backupWarnings']=status.get('warnings',0)
    if status.get('phase')=='PartiallyFailed' and status.get('backupItemOperationsFailed'):
        raise Refused('The backup ended as PartiallyFailed: '+str(status['backupItemOperationsFailed'])+' of '+str(status.get('backupItemOperationsAttempted','?'))+' volume uploads did not finish within the time Velero waited for them. Nothing was restored, and the source is unchanged. On vSphere each volume is first cloned from its snapshot at its full size, which can take long. Run the move again; if it ends the same way, raise the node agent\'s --data-mover-prepare-timeout on the source, or move these volumes with the direct copy.')
    if status.get('phase')!='Completed':raise Refused('The backup ended as '+str(status.get('phase'))+' ('+str(status.get('errors',0))+' errors'+(': '+status['failureReason'] if status.get('failureReason') else '')+'). Nothing was restored. Look at it with: velero backup describe '+name+' --details')
    uploads=transferred(src['context'],sns,'datauploads.velero.io','velero.io/backup-name='+name)
    if uploads is not None and uploads[2]<len(facts):raise Refused('The backup completed but moved the data of only '+str(uploads[2])+' of '+str(len(facts))+' volumes to S3. Nothing was restored. Check that snapshot data movement is enabled in Velero.')
    receipt['uploadedBytes']=uploads[0] if uploads else None
    progress(progress_file,'Backup completed. Waiting for the target to see it.')
    deadline=time.time()+int(r.get('syncSeconds',900))
    while get(dst['context'],['backups.velero.io','-n',tns,name]) is None:
        if time.time()>deadline:raise Refused('The target did not see the backup within '+str(int(r.get('syncSeconds',900))//60)+' minutes. Check its read-only backup location "'+receipt['targetLocation']+'".')
        if STOP:raise Refused('The engine was stopped before the restore began. The backup '+name+' is complete; nothing was restored.')
        time.sleep(5)
    # Claims whose StorageClass has another name on the target get it replaced as they are restored.
    rules=[{'conditions':{'groupResource':'persistentvolumeclaims','resourceNameRegex':'^'+re.escape(f['name'])+'$','namespaces':[f['namespace']]},
            'patches':[{'operation':'replace','path':'/spec/storageClassName','value':f['targetClass']}]} for f in facts if f['targetClass']!=f['sourceClass']]
    restore={'apiVersion':'velero.io/v1','kind':'Restore','metadata':{'name':name,'namespace':tns,'labels':labels},
        'spec':{'backupName':name,'includedNamespaces':receipt['namespaces'],'includedResources':['persistentvolumeclaims','persistentvolumes'],'restorePVs':True,'existingResourcePolicy':'none','itemOperationTimeout':wait_for}}
    modifier=None
    try:
        if rules:
            modifier=name+'-classes'
            cm={'apiVersion':'v1','kind':'ConfigMap','metadata':{'name':modifier,'namespace':tns,'labels':labels},'data':{'rules.yaml':json.dumps({'version':'v1','resourceModifierRules':rules},indent=1)}}
            try:kubectl(dst['context'],['create','-f','-'],json.dumps(cm))
            except Kubectl:
                modifier=None;raise Refused('The StorageClass mapping could not be created on the target. Nothing was restored.')
            restore['spec']['resourceModifier']={'kind':'ConfigMap','name':modifier}
        try:kubectl(dst['context'],['create','-f','-'],json.dumps(restore))
        except Kubectl:raise Refused('The restore could not be created on the target: the Velero login is not allowed to, or Velero rejected it. Nothing was restored.')
        receipt['restore']=name
        binding={}
        def restoring(o,phase):
            t=transferred(dst['context'],tns,'datadownloads.velero.io','velero.io/restore-name='+name)
            line='Restore '+say(phase)+(': '+size(t[0])+' of '+size(t[1])+' downloaded, '+str(t[3])+' of '+str(t[2])+' volumes done' if t and t[2] else '')
            # A claim on a class that binds only when a Pod uses it never starts downloading here, because
            # this restore brings no Pods. The operator names the node; the engine changes nothing on a claim.
            try:
                restored=[]
                for c in facts:
                    p=get(dst['context'],['pvc','-n',c['namespace'],c['name']])
                    if p:
                        cls=p.get('spec',{}).get('storageClassName')
                        if cls and cls not in binding:binding[cls]=((get(dst['context'],['storageclass',cls]) or {}).get('volumeBindingMode'))
                        restored.append(p)
                hint=waiting_for_node(restored,binding,dst['context'])
                if hint:line+='. '+hint
            except Refused:pass
            progress(progress_file,line)
            bad=broken(dst['context'],tns,'datadownloads.velero.io','velero.io/restore-name='+name)
            if bad:raise Refused('The download of '+str(len(bad))+' volume'+('s' if len(bad)>1 else '')+' failed in Velero ('+bad[0][0]+(': '+bad[0][1] if bad[0][1] else '')+'), so this move cannot complete. The backup is still in S3. Delete the restore '+name+' and the claims it left on the target before moving again; a node that is short of local disk is a common cause.')
        ended=wait_phase(dst['context'],'restores.velero.io',tns,name,timeout,restoring)
    finally:
        if modifier:
            try:kubectl(dst['context'],['delete','configmap','-n',tns,modifier,'--ignore-not-found'])
            except Kubectl:receipt['warning']='The StorageClass mapping ConfigMap '+modifier+' could not be removed from namespace '+tns+' on the target.'
    rs=ended.get('status',{});receipt['restorePhase']=rs.get('phase');receipt['restoreErrors']=rs.get('errors',0);receipt['restoreWarnings']=rs.get('warnings',0)
    # What counts is each claim on the target: restored by this restore, with the class it should have.
    missing=[]
    for f in facts:
        t=get(dst['context'],['pvc','-n',f['namespace'],f['name']])
        if t is None:f['outcome']='missing';missing.append(f['namespace']+'/'+f['name']);continue
        f['targetUid']=t['metadata']['uid'];f['targetPhase']=t.get('status',{}).get('phase');f['restoredClass']=t['spec'].get('storageClassName')
        mine=t['metadata'].get('labels',{}).get('velero.io/restore-name')==name
        f['outcome']='restored' if mine and f['restoredClass']==f['targetClass'] else 'wrong-class' if mine else 'not-ours'
        if f['outcome']!='restored':missing.append(f['namespace']+'/'+f['name'])
    if rs.get('phase')!='Completed' or missing:
        raise Refused('The restore ended as '+str(rs.get('phase'))+(' and these claims are not as expected on the target: '+', '.join(missing[:8]) if missing else '')+'. Look at it with: velero restore describe '+name+' --details')
    receipt['status']='Passed'
    # What was moved and how long the whole move took, as a measurement for planning the next one.
    if receipt.get('uploadedBytes') and time.time()>started:receipt['mibPerSecond']=round(receipt['uploadedBytes']/1048576/(time.time()-started),1)

def execute(command,r,progress_file):
    t0=time.time()
    receipt={'kind':'VeleroMoveResult','schemaVersion':1,'command':command,'moveId':r.get('moveId') if isinstance(r,dict) else None,'startedAt':now(),'status':'Refused','checks':[],'claims':[]}
    try:
        validate_request(r)
        identity('source',r['source'],receipt['checks']);identity('target',r['target'],receipt['checks'])
        receipt['sourceLocation'],receipt['targetLocation']=velero_checks(r,receipt['checks'])
        receipt['claims'],receipt['namespaces'],receipt['snapshotClasses']=claim_checks(r,receipt['checks'])
        if command=='preflight':receipt['status']='Passed'
        else:move(r,receipt,progress_file)
    except Refused as e:receipt['reason']=str(e)
    except Exception as e:
        receipt['status']='Failed' if receipt.get('backup') else 'Refused'
        receipt['reason']='Unexpected error: '+type(e).__name__
    receipt['finishedAt']=now();receipt['seconds']=round(time.time()-t0,1)
    return receipt

def main():
    p=argparse.ArgumentParser();p.add_argument('command',choices=['preflight','move']);p.add_argument('--request',required=True);p.add_argument('--out',required=True);p.add_argument('--progress')
    a=p.parse_args()
    signal.signal(signal.SIGTERM,lambda *_:STOP.append(1))
    try:r=json.loads(Path(a.request).read_text())
    except (OSError,ValueError):r={}
    receipt=execute(a.command,r,a.progress)
    tmp=a.out+'.tmp'
    with open(tmp,'w') as f:json.dump(receipt,f,indent=1)
    os.replace(tmp,a.out)
    return 0 if receipt['status']=='Passed' else 1

if __name__=='__main__':sys.exit(main())
