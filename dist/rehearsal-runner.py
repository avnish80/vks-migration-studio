#!/usr/bin/env python3
"""A rehearsal of an application group's cutover: the group is brought up on the target a second
time, in side namespaces, on a copy of the data that is already there, while the application keeps
running on the source. It answers "will it come up on the target, and how long does that take"
without any downtime.

  rehearsal-runner.py up    --request request.json --out receipt.json [--progress file]
  rehearsal-runner.py check --request request.json --out receipt.json
  rehearsal-runner.py ended --request request.json --out receipt.json

Rules this runner keeps:
  - On the source it creates one Velero Backup of the namespaces' objects (no volume data), exactly
    as a cutover's capture does, and nothing else.
  - On the target it never touches the group's real namespaces or the claims the sync writes to. It
    has Velero snapshot those claims (CSI snapshots, no upload to S3) and restore them as new claims
    in "<namespace>-rehearsal". Velero creates the snapshot objects this needs, which are
    cluster-scoped.
  - A side namespace must not exist beforehand: nothing of anybody else's is ever mixed into a
    rehearsal, and nothing that exists is overwritten.
  - Before a single Pod is started, each side namespace gets a NetworkPolicy that lets its Pods
    talk to each other and to DNS and to nothing else: the rehearsed application has the real
    configuration and Secrets, and must not reach the systems the running application uses. What
    would route traffic or ask the outside for something (Ingresses, HTTPProxies, Gateway and mesh
    routes, certificates, the source's own NetworkPolicies) is not restored at all.
  - It deletes nothing. Ending a rehearsal is the operator's step (deleting the side namespaces),
    which "ended" only verifies.
"""
import argparse,importlib.util,json,os,signal,sys,time
from pathlib import Path

_spec=importlib.util.spec_from_file_location('cutover_runner',str(Path(__file__).with_name('cutover-runner.py')))
C=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(C)
V=C.V;Refused,Kubectl,get,kubectl,NAME=V.Refused,V.Kubectl,V.get,V.kubectl,V.NAME

LABEL='migration-studio.openai/rehearsal'
SUFFIX='-rehearsal'
POLICY='migration-studio-rehearsal'
SNAPSHOT_MARK='velero.io/csi-volumesnapshot-class'
CLAIM_RESOURCES=['namespaces','persistentvolumeclaims','persistentvolumes','volumesnapshots.snapshot.storage.k8s.io','volumesnapshotcontents.snapshot.storage.k8s.io','volumesnapshotclasses.snapshot.storage.k8s.io']
# Never brought into a rehearsal: what would route traffic to it, ask the outside for something in the
# application's name, or open the isolation again.
NOT_REHEARSED=['networkpolicies.networking.k8s.io','ingresses.networking.k8s.io','httpproxies.projectcontour.io',
 'gateways.gateway.networking.k8s.io','httproutes.gateway.networking.k8s.io','grpcroutes.gateway.networking.k8s.io','tlsroutes.gateway.networking.k8s.io','tcproutes.gateway.networking.k8s.io','udproutes.gateway.networking.k8s.io',
 'gateways.networking.istio.io','virtualservices.networking.istio.io','serviceentries.networking.istio.io','certificates.cert-manager.io']

def side(ns):return ns+SUFFIX

def validate_request(r):
    if not isinstance(r,dict) or r.get('kind')!='RehearsalRequest':raise Refused('Invalid rehearsal request')
    if not isinstance(r.get('rehearsalId'),str) or not r['rehearsalId']:raise Refused('Invalid rehearsal request')
    C.validate_request(dict(r,kind='CutoverRequest'))
    r.setdefault('workloads',[]);r.setdefault('claims',[])
    long=[n for n in r['namespaces'] if len(side(n))>63]
    if long:raise Refused('The name of namespace '+long[0]+' is too long to add "'+SUFFIX+'" to it.')
    clash=[n for n in r['namespaces'] if side(n) in r['namespaces']]
    if clash:raise Refused('Namespace '+side(clash[0])+' is itself part of this group, so it cannot be used for the rehearsal of '+clash[0]+'.')
    return r

def mapped(r):
    """The request as the cutover's check reads it, pointed at the side namespaces. Only the group's own workloads and claims are looked at."""
    return dict(r,namespaces=[side(n) for n in r['namespaces']],partial=True,
        workloads=[dict(w,namespace=side(w['namespace'])) for w in r['workloads']],claims=[dict(c,namespace=side(c['namespace'])) for c in r['claims']])

def can(context,verb,resource,ns):
    try:return kubectl(context,['auth','can-i',verb,resource,'-n',ns]).strip()=='yes'
    except Kubectl:return False

def admin(context):return context[:-7] if context.endswith('-velero') else context

def isolation(ns,peers,mesh):
    """Pods of the rehearsal reach each other and DNS, and nothing else reaches them."""
    among=[{'namespaceSelector':{'matchExpressions':[{'key':'kubernetes.io/metadata.name','operator':'In','values':sorted(peers)}]}}]
    dns=[{'protocol':'UDP','port':53},{'protocol':'TCP','port':53}]
    egress=[{'to':among},{'to':[{'namespaceSelector':{'matchLabels':{'kubernetes.io/metadata.name':'kube-system'}}}],'ports':dns},{'to':[{'ipBlock':{'cidr':'169.254.0.0/16'}}],'ports':dns}]
    # In a mesh a Pod is not ready before its sidecar has reached the control plane.
    if mesh:egress.append({'to':[{'namespaceSelector':{'matchLabels':{'kubernetes.io/metadata.name':'istio-system'}}}]})
    return {'apiVersion':'networking.k8s.io/v1','kind':'NetworkPolicy','metadata':{'name':POLICY,'namespace':ns,'labels':{LABEL:'isolation'}},
        'spec':{'podSelector':{},'policyTypes':['Ingress','Egress'],'ingress':[{'from':among}],'egress':egress}}

def target_checks(r,receipt):
    """Everything that can refuse a rehearsal, before anything is created anywhere."""
    dst=r['target'];tns=dst.get('veleroNamespace','velero');ctx=dst['context']
    for ns in r['namespaces']:
        if get(ctx,['namespace',side(ns)]) is not None:
            raise Refused('Namespace '+side(ns)+' already exists on the target. A rehearsal only runs in namespaces it made itself: if it is left from an earlier rehearsal, delete it first (kubectl --context '+admin(ctx)+' delete namespace '+side(ns)+').')
    refresh='Bring the Velero login of the target up to date first: scripts/velero-kubeconfig.sh '+admin(ctx)+' target --refresh'
    if not can(ctx,'create','networkpolicies.networking.k8s.io',side(r['namespaces'][0])):raise Refused('The Velero login may not create the NetworkPolicy that cuts a rehearsal off from the network. '+refresh)
    plan={'location':None,'annotations':{}}
    if not r['claims']:
        receipt['checks'].append({'name':'target is free','ok':True,'detail':'No side namespace exists; this group has no volumes to copy.'});return plan
    if not can(ctx,'create','backups.velero.io',tns):raise Refused('The Velero login may not create the snapshot backup of the claims on the target. '+refresh)
    locations=(get(ctx,['backupstoragelocations.velero.io','-n',tns],'Velero backup locations') or {}).get('items',[])
    writable=[b for b in locations if b.get('status',{}).get('phase')=='Available' and b.get('spec',{}).get('accessMode','ReadWrite')!='ReadOnly']
    chosen=[b for b in writable if b.get('spec',{}).get('default')] or writable
    if not chosen:raise Refused('The target has no writable, Available Velero backup location of its own. The record of the claims\' snapshots is kept there (no volume data is uploaded).')
    if len(chosen)>1:raise Refused('The target has several writable backup locations ('+', '.join(b['metadata']['name'] for b in chosen)+') and none is the default.')
    plan['location']=chosen[0]['metadata']['name']
    by_driver={}
    for c in (get(ctx,['volumesnapshotclasses.snapshot.storage.k8s.io'],'VolumeSnapshotClasses') or {}).get('items',[]):by_driver.setdefault(c.get('driver'),[]).append(c)
    wanted={}
    for ns in r['namespaces']:
        mine={c['name'] for c in r['claims'] if c['namespace']==ns}
        pods=(get(ctx,['pods','-n',ns],'Pods in '+ns) or {}).get('items',[])
        using=sorted({p['metadata']['name'] for p in pods if p.get('status',{}).get('phase') not in ('Succeeded','Failed') and any((v.get('persistentVolumeClaim') or {}).get('claimName') in mine for v in p.get('spec',{}).get('volumes') or [])})
        if using:raise Refused('Pods in namespace '+ns+' on the target use the claims right now: '+', '.join(using[:5])+'. A copy may be running; start the rehearsal when it has ended.')
    for c in r['claims']:
        where=c['namespace']+'/'+c['name']
        pvc=get(ctx,['pvc','-n',c['namespace'],c['name']])
        if not pvc or pvc['metadata'].get('deletionTimestamp') or pvc.get('status',{}).get('phase')!='Bound':raise Refused('The claim '+where+' is not on the target yet, or not Bound. A rehearsal runs on a copy of the data that is already there: sync the group first.')
        pv=get(ctx,['pv',pvc['spec']['volumeName']])
        driver=((pv or {}).get('spec',{}).get('csi') or {}).get('driver')
        if not driver:raise Refused('The claim '+where+' on the target is not a CSI volume, so it cannot be snapshotted for a rehearsal.')
        options=by_driver.get(driver,[])
        marked=[o for o in options if (o['metadata'].get('labels') or {}).get(SNAPSHOT_MARK)=='true']
        if len(marked)>1 or (not marked and len(options)>1):raise Refused('The target has several VolumeSnapshotClasses for '+driver+' and '+('more than one' if marked else 'none')+' is marked for Velero. Label one: kubectl --context '+admin(ctx)+' label volumesnapshotclass <name> '+SNAPSHOT_MARK+'=true')
        if not options:raise Refused('The target has no VolumeSnapshotClass for '+driver+' (claim '+where+'), so its volumes cannot be snapshotted for a rehearsal.')
        wanted[driver]=(marked or options)[0]['metadata']['name']
        # A class that is not marked for Velero is named on the backup itself.
        if not marked:plan['annotations'][SNAPSHOT_MARK+'_'+driver]=wanted[driver]
    receipt['checks'].append({'name':'target is free','ok':True,'detail':'No side namespace exists; '+str(len(r['claims']))+' claim'+('s' if len(r['claims'])!=1 else '')+' Bound and unused on the target'})
    receipt['checks'].append({'name':'snapshot classes','ok':True,'detail':', '.join(d+' → '+n for d,n in sorted(wanted.items()))+'; record kept in '+plan['location']})
    return plan

def create(ctx,o,what):
    try:kubectl(ctx,['create','-f','-'],json.dumps(o))
    except Kubectl:raise Refused(what+' could not be created on the target: the Velero login is not allowed to, or it was rejected.')

def finished(ctx,kind,tns,name,timeout,progress_file,what,describe):
    done=V.wait_phase(ctx,kind,tns,name,timeout,lambda o,phase:V.progress(progress_file,what+': '+V.say(phase)))
    s=done.get('status',{})
    if s.get('phase')!='Completed':raise Refused(what+' ended as '+str(s.get('phase'))+' ('+str(s.get('errors',0))+' errors). Look at it with: velero '+describe+' describe '+name+' --details')
    return s

def ready(r):
    """None when every workload of the group is ready in the side namespaces, otherwise what it waits for."""
    probe={'checks':[]}
    try:C.check(mapped(r),probe);return None,probe
    except Refused as e:return str(e).replace(' on the target',' in the rehearsal'),probe

def up(r,receipt,progress_file):
    dst=r['target'];tns=dst.get('veleroNamespace','velero');ctx=dst['context'];name=r['name'];timeout=int(r.get('timeoutSeconds',3600))
    sides=[side(n) for n in r['namespaces']];mapping={n:side(n) for n in r['namespaces']};labels={LABEL:r['rehearsalId']}
    receipt['namespaces']=sides;receipt['restores']=[]
    plan=target_checks(r,receipt)
    # The objects, taken exactly as a cutover takes them, while the application runs.
    V.progress(progress_file,'Capturing the objects on the source.')
    C.capture(dict(r,cutoverId=r['rehearsalId'],ttl=r.get('ttl','24h0m0s')),receipt,progress_file)
    receipt['status']='Refused'
    def restore(suffix,backup,spec,what):
        o={'apiVersion':'velero.io/v1','kind':'Restore','metadata':{'name':name+suffix,'namespace':tns,'labels':labels},
           'spec':{'backupName':backup,'includedNamespaces':r['namespaces'],'namespaceMapping':mapping,'existingResourcePolicy':'none',**spec}}
        create(ctx,o,'The restore '+name+suffix)
        receipt['started']=True;receipt['restores'].append(name+suffix)
        return finished(ctx,'restores.velero.io',tns,name+suffix,timeout,progress_file,what,'restore')
    def seen(backup):
        deadline=time.time()+int(r.get('syncSeconds',900))
        while get(ctx,['backups.velero.io','-n',tns,backup]) is None:
            if time.time()>deadline:raise Refused('The target does not see the objects backup '+backup+'. Check its read-only backup location.')
            if V.STOP:raise Refused('The engine was stopped before the rehearsal was brought up.')
            time.sleep(5)
    if r['claims']:
        # A copy of the claims: Velero snapshots them where they are and restores the snapshots under the side namespaces.
        data=name+'-data'
        backup={'apiVersion':'velero.io/v1','kind':'Backup','metadata':{'name':data,'namespace':tns,'labels':labels,**({'annotations':plan['annotations']} if plan['annotations'] else {})},
            'spec':{'includedNamespaces':r['namespaces'],'includedResources':CLAIM_RESOURCES,'snapshotVolumes':True,'snapshotMoveData':False,'defaultVolumesToFsBackup':False,'storageLocation':plan['location'],'ttl':r.get('ttl','24h0m0s')}}
        create(ctx,backup,'The snapshot backup of the claims')
        receipt['dataBackup']=data
        finished(ctx,'backups.velero.io',tns,data,timeout,progress_file,'Snapshot of the claims on the target','backup')
        restore('-data',data,{'restorePVs':True},'Copy of the claims into '+', '.join(sides))
        absent=[side(c['namespace'])+'/'+c['name'] for c in r['claims'] if get(ctx,['pvc','-n',side(c['namespace']),c['name']]) is None]
        if absent:raise Refused('These claims were not copied for the rehearsal: '+', '.join(absent[:5])+'. Look at it with: velero restore describe '+name+'-data --details')
        receipt['checks'].append({'name':'claims copied','ok':True,'detail':str(len(r['claims']))+' from snapshots, into '+', '.join(sides)})
    else:
        # No claim brings the namespaces into being, so the least of the objects does: the service accounts.
        V.progress(progress_file,'Waiting for the target to see the objects backup.');seen(receipt['backup'])
        restore('-ns',receipt['backup'],{'includedResources':['namespaces','serviceaccounts'],'restorePVs':False},'Side namespaces')
    # Cut off before anything runs.
    for s in sides:
        n=get(ctx,['namespace',s])
        if n is None:raise Refused('Namespace '+s+' was not created by the restore, so the rehearsal cannot go on.')
        lab=n.get('metadata',{}).get('labels') or {}
        mesh=lab.get('istio-injection')=='enabled' or 'istio.io/rev' in lab or 'istio.io/dataplane-mode' in lab
        create(ctx,isolation(s,sides,mesh),'The NetworkPolicy that cuts '+s+' off')
        if get(ctx,['networkpolicies.networking.k8s.io','-n',s,POLICY]) is None:raise Refused('The NetworkPolicy that cuts '+s+' off is not there after it was created. Nothing was started.')
    receipt['isolated']=True
    receipt['checks'].append({'name':'cut off from the network','ok':True,'detail':'NetworkPolicy '+POLICY+' in '+', '.join(sides)+': its Pods reach each other and DNS only'})
    V.progress(progress_file,'Waiting for the target to see the objects backup.');seen(receipt['backup'])
    t0=time.time()
    s=restore('-up',receipt['backup'],{'excludedResources':C.EXCLUDED+NOT_REHEARSED,'includeClusterResources':False,'restorePVs':False},'Restore of the objects into '+', '.join(sides))
    receipt['restoreWarnings']=s.get('warnings',0)
    # Now the question a rehearsal answers: does it come up, and how long does that take.
    deadline=t0+int(r.get('readySeconds',900));waits=None
    while True:
        waits,probe=ready(r)
        if waits is None or time.time()>deadline or V.STOP:break
        V.progress(progress_file,'Waiting for the application to come up: '+waits[:200])
        time.sleep(int(r.get('pollSeconds',10)))
    receipt['workloads']=probe.get('workloads',[]);receipt['ready']=waits is None
    if waits is None:
        receipt['readySeconds']=round(time.time()-t0)
        receipt['checks'].append({'name':'came up','ok':True,'detail':str(len(receipt['workloads']))+' workloads ready after '+str(receipt['readySeconds'])+' s'})
    else:receipt['waiting']=waits
    receipt['status']='Passed'

def check(r,receipt):
    """Read-only: whether the rehearsed application is ready now."""
    receipt['namespaces']=[side(n) for n in r['namespaces']]
    waits,probe=ready(r)
    receipt['workloads']=probe.get('workloads',[]);receipt['ready']=waits is None
    if waits is not None:receipt['waiting']=waits
    receipt['status']='Passed'

def ended(r,receipt):
    """Read-only: the side namespaces are gone."""
    ctx=r['target']['context'];left=[]
    for ns in r['namespaces']:
        n=get(ctx,['namespace',side(ns)])
        if n is not None:left.append(side(ns)+(' (being deleted)' if n.get('metadata',{}).get('deletionTimestamp') else ''))
    receipt['left']=left
    if left:raise Refused('Still on the target: '+', '.join(left)+'. Delete the side namespaces, wait until they are gone, and check again.')
    receipt['checks'].append({'name':'rehearsal removed','ok':True,'detail':'No side namespace is left on the target.'})
    receipt['status']='Passed'

def execute(command,r,progress_file=None):
    t0=time.time()
    receipt={'kind':'RehearsalResult','schemaVersion':1,'command':command,'rehearsalId':r.get('rehearsalId') if isinstance(r,dict) else None,'startedAt':V.now(),'status':'Refused','checks':[]}
    try:
        validate_request(r)
        if command=='up':V.identity('source',r['source'],receipt['checks'])
        V.identity('target',r['target'],receipt['checks'])
        if command=='up':up(r,receipt,progress_file)
        elif command=='check':check(r,receipt)
        else:ended(r,receipt)
    except Refused as e:
        receipt['reason']=str(e)
        # Once something was restored on the target, it is there to be looked at and removed: that is a failure, not a refusal.
        receipt['status']='Failed' if receipt.get('started') else 'Refused'
    except Exception as e:
        receipt['status']='Failed' if receipt.get('started') or receipt.get('backup') else 'Refused'
        receipt['reason']='Unexpected error: '+type(e).__name__
    receipt['finishedAt']=V.now();receipt['seconds']=round(time.time()-t0,1)
    return receipt

def main():
    p=argparse.ArgumentParser();p.add_argument('command',choices=['up','check','ended']);p.add_argument('--request',required=True);p.add_argument('--out',required=True);p.add_argument('--progress')
    a=p.parse_args()
    signal.signal(signal.SIGTERM,lambda *_:V.STOP.append(1))
    try:r=json.loads(Path(a.request).read_text())
    except (OSError,ValueError):r={}
    receipt=execute(a.command,r,a.progress)
    tmp=a.out+'.tmp'
    with open(tmp,'w') as f:json.dump(receipt,f,indent=1)
    os.replace(tmp,a.out)
    return 0 if receipt['status']=='Passed' else 1

if __name__=='__main__':sys.exit(main())
