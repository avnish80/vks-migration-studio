#!/usr/bin/env python3
"""Steps of an application group's cutover to a target cluster that need a cluster: capturing the
group's objects with Velero while the application still runs, checking that it is stopped, bringing
the objects up on the target, and checking that the target is ready.

  cutover-runner.py capture --request request.json --out receipt.json [--progress file]
  cutover-runner.py frozen  --request request.json --out receipt.json
  cutover-runner.py bringup --request request.json --out receipt.json [--progress file]
  cutover-runner.py check   --request request.json --out receipt.json

Rules this runner keeps:
  - On the source it creates one Velero Backup object and nothing else. It never scales, stops,
    labels or deletes anything there: stopping the application is the operator's step, which
    "frozen" only verifies.
  - The backup holds the namespaces' objects (workloads, Services, configuration, Secrets) and no
    volume data; claims and volumes move separately. Velero writes it to the source's own S3
    location. This runner never reads a Secret or ConfigMap itself.
  - On the target it creates one Velero Restore. Nothing that already exists there is overwritten
    (existingResourcePolicy none), and it refuses when a workload of the group is already there and
    was not brought up by this cutover.
  - No cluster-scoped object is backed up or restored. Nothing is forced or deleted.
"""
import argparse,datetime,importlib.util,json,os,re,signal,sys,time
from pathlib import Path

# The Velero plumbing (kubectl, identity, backup locations, waiting) is the volume mover's.
_spec=importlib.util.spec_from_file_location('velero_runner',str(Path(__file__).with_name('velero-runner.py')))
V=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(V)
Refused,Kubectl,get,kubectl,NAME=V.Refused,V.Kubectl,V.get,V.kubectl,V.NAME

LABEL='vks-migration-studio.io/cutover'
# Never part of the objects backup or restore: volumes (moved separately), what controllers recreate,
# what is only history, and what belongs to a run that is over.
EXCLUDED=['persistentvolumeclaims','persistentvolumes','pods','replicasets.apps','controllerrevisions.apps','endpoints','endpointslices.discovery.k8s.io','events','events.events.k8s.io',
 'jobs.batch','leases.coordination.k8s.io','volumesnapshots.snapshot.storage.k8s.io','volumesnapshotcontents.snapshot.storage.k8s.io',
 'certificaterequests.cert-manager.io','orders.acme.cert-manager.io','challenges.acme.cert-manager.io']
SCALABLE={'Deployment':'deployments.apps','StatefulSet':'statefulsets.apps'}
KINDS={**SCALABLE,'DaemonSet':'daemonsets.apps','CronJob':'cronjobs.batch'}

def validate_request(r):
    if not isinstance(r,dict) or r.get('kind')!='CutoverRequest':raise Refused('Invalid cutover request')
    r.setdefault('workloads',[]);r.setdefault('claims',[])
    for side in ('source','target'):
        s=r.get(side)
        if not isinstance(s,dict):raise Refused('Invalid cutover request')
        ctx=s.get('context')
        if not isinstance(ctx,str) or not ctx or len(ctx)>300 or ctx.startswith('-') or re.search(r'\s',ctx):raise Refused('Invalid context name')
        if not isinstance(s.get('clusterUid'),str) or not s['clusterUid']:raise Refused('The cluster identity of the '+side+' is not known; check the cluster on the Clusters page first.')
        if not isinstance(s.get('veleroNamespace','velero'),str) or not NAME.match(s.get('veleroNamespace','velero')):raise Refused('Invalid Velero namespace')
    if r['source']['clusterUid']==r['target']['clusterUid']:raise Refused('Source and target are the same cluster.')
    if not isinstance(r.get('name'),str) or not re.fullmatch(r'[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?',r['name']):raise Refused('Invalid cutover request')
    if not isinstance(r.get('attempt',1),int) or not 1<=r.get('attempt',1)<=99:raise Refused('Invalid cutover request')
    ns=r.get('namespaces')
    if not isinstance(ns,list) or not ns or len(ns)>50 or not all(isinstance(n,str) and NAME.match(n) and len(n)<=63 for n in ns):raise Refused('This group has no namespaces to cut over.')
    for w in r.get('workloads',[]) if isinstance(r.get('workloads'),list) else [None]:
        if not isinstance(w,dict) or w.get('kind') not in KINDS or w.get('namespace') not in ns or not isinstance(w.get('name'),str) or not NAME.match(w['name']):raise Refused('Invalid workload in the cutover request')
    for c in r.get('claims',[]) if isinstance(r.get('claims'),list) else [None]:
        if not isinstance(c,dict) or c.get('namespace') not in ns or not isinstance(c.get('name'),str) or not NAME.match(c['name']):raise Refused('Invalid claim in the cutover request')
    if not isinstance(r.get('partial',False),bool):raise Refused('Invalid cutover request')
    return r

def listed(context,resource,ns,what=None):return (get(context,[resource,'-n',ns],what) or {}).get('items',[])
def objects_backup(r):return r['name']+'-objects'

# What a service mesh writes into every namespace for its own cluster (Istio's root certificate and
# revocation list carry this label) belongs to the source cluster and is left out of the capture.
NOT_MESH_ISSUED={'matchExpressions':[{'key':'istio.io/config','operator':'NotIn','values':['true']}]}

def capture(r,receipt,progress_file):
    """One backup of the namespaces' objects, taken while the application runs so that it is restored running."""
    src=r['source'];sns=src.get('veleroNamespace','velero');name=objects_backup(r)
    receipt['sourceLocation'],receipt['targetLocation']=V.velero_checks(r,receipt['checks'])
    census=[]
    for ns in r['namespaces']:
        n=get(src['context'],['namespace',ns])
        if not n or n.get('metadata',{}).get('deletionTimestamp'):raise Refused('Namespace '+ns+' does not exist on the source.')
        for kind,resource in SCALABLE.items():
            for o in listed(src['context'],resource,ns,kind+'s in '+ns):census.append({'namespace':ns,'kind':kind,'name':o['metadata']['name'],'replicas':o.get('spec',{}).get('replicas',1)})
    expected={(w['namespace'],w['kind'],w['name']) for w in r['workloads'] if w['kind'] in SCALABLE}
    missing=sorted(n+'/'+k+'/'+x for n,k,x in expected-{(c['namespace'],c['kind'],c['name']) for c in census})
    if missing:raise Refused('These workloads of the group are not on the source any more: '+', '.join(missing[:5])+'. Collect the source again and review the group.')
    if census and not any(c['replicas'] for c in census):raise Refused('Every Deployment and StatefulSet in '+', '.join(r['namespaces'])+' is scaled to zero. Capture the objects while the application runs: they are restored as they are captured, and would come up stopped.')
    receipt['replicas']=census
    stopped=sorted(c['namespace']+'/'+c['kind']+'/'+c['name'] for c in census if not c['replicas'])
    receipt['checks'].append({'name':'workloads running','ok':True,'detail':str(len(census))+' Deployments and StatefulSets'+('; scaled to zero now, and will be restored so: '+', '.join(stopped[:5]) if stopped else '')})
    backup={'apiVersion':'velero.io/v1','kind':'Backup','metadata':{'name':name,'namespace':sns,'labels':{LABEL:r['cutoverId']}},
        'spec':{'includedNamespaces':r['namespaces'],'excludedResources':EXCLUDED,'labelSelector':NOT_MESH_ISSUED,'includeClusterResources':False,'snapshotVolumes':False,'snapshotMoveData':False,'defaultVolumesToFsBackup':False,
                'storageLocation':receipt['sourceLocation'],'ttl':r.get('ttl','168h0m0s')}}
    if get(src['context'],['backups.velero.io','-n',sns,name]) is not None:raise Refused('The objects backup '+name+' already exists on the source. Capture again under a new attempt.')
    try:kubectl(src['context'],['create','-f','-'],json.dumps(backup))
    except Kubectl:raise Refused('The objects backup could not be created on the source: the Velero login is not allowed to, or Velero rejected it.')
    receipt['backup']=name;receipt['status']='Failed'
    done=V.wait_phase(src['context'],'backups.velero.io',sns,name,int(r.get('timeoutSeconds',3600)),lambda o,phase:V.progress(progress_file,'Backup of the objects: '+V.say(phase)))
    status=done.get('status',{});receipt['backupPhase']=status.get('phase');receipt['items']=(status.get('progress') or {}).get('itemsBackedUp')
    receipt['backupErrors']=status.get('errors',0);receipt['backupWarnings']=status.get('warnings',0)
    if status.get('phase')!='Completed':raise Refused('The objects backup ended as '+str(status.get('phase'))+' ('+str(status.get('errors',0))+' errors). Look at it with: velero backup describe '+name+' --details')
    receipt['status']='Passed'

def selects(selector,labels):
    """Whether a workload's own label selector matches a Pod. An operator this cannot read counts as a match:
    a Pod is never taken for somebody else's on a guess. An empty selector selects nothing here."""
    exact=(selector or {}).get('matchLabels') or {};rules=(selector or {}).get('matchExpressions') or []
    if not exact and not rules:return False
    if any(labels.get(k)!=v for k,v in exact.items()):return False
    for e in rules:
        k=e.get('key');op=e.get('operator');values=e.get('values') or []
        if op=='In' and labels.get(k) not in values:return False
        if op=='NotIn' and k in labels and labels[k] in values:return False
        if op=='Exists' and k not in labels:return False
        if op=='DoesNotExist' and k in labels:return False
    return True

def of_group(r,ns,pods):
    """The Pods in a namespace that belong to the group: those its workloads select or own, and any that mounts one of its claims."""
    context=r['source']['context'];selectors=[];cron=[w['name'] for w in r['workloads'] if w['namespace']==ns and w['kind']=='CronJob'];owners=set()
    for w in r['workloads']:
        if w['namespace']!=ns or w['kind']=='CronJob':continue
        owners.add((w['kind'],w['name']))
        o=get(context,[KINDS[w['kind']],'-n',ns,w['name']],w['kind']+'s in '+ns)
        if o is not None:selectors.append(o.get('spec',{}).get('selector'))
    claims={c['name'] for c in r['claims'] if c['namespace']==ns};mine=[]
    for p in pods:
        refs=p['metadata'].get('ownerReferences') or [];labels=p['metadata'].get('labels') or {}
        mounts={(v.get('persistentVolumeClaim') or {}).get('claimName') for v in p.get('spec',{}).get('volumes') or []}
        if mounts&claims or any(selects(s,labels) for s in selectors) or any((o.get('kind'),o.get('name')) in owners for o in refs) or any(o.get('kind')=='Job' and any(re.fullmatch(re.escape(c)+r'-\d+',str(o.get('name'))) for c in cron) for o in refs):mine.append(p)
    return mine

def ago(stamp):
    """How long ago an API timestamp was, the way people say it; '' when it cannot be read."""
    try:secs=(datetime.datetime.now(datetime.timezone.utc)-datetime.datetime.fromisoformat(str(stamp).replace('Z','+00:00'))).total_seconds()
    except (TypeError,ValueError):return ''
    return str(int(secs))+' s' if secs<90 else str(int(round(secs/60)))+' min'

def volume_pods(context,r):
    """The Pods on the target that mount one of the group's claims, per claim."""
    mine={(c['namespace'],c['name']) for c in r['claims']};by={}
    for ns in r['namespaces']:
        for p in listed(context,'pods',ns,'Pods in '+ns):
            md=p.get('metadata',{});st=p.get('status',{})
            for v in p.get('spec',{}).get('volumes') or []:
                name=(v.get('persistentVolumeClaim') or {}).get('claimName')
                if name and (ns,name) in mine:
                    by.setdefault((ns,name),[]).append({'namespace':ns,'pod':md.get('name'),'claim':name,'node':p.get('spec',{}).get('nodeName'),'ending':md.get('deletionTimestamp'),
                        'copy':(md.get('labels') or {}).get('app.kubernetes.io/name')=='pv-migrate','phase':st.get('phase'),'started':any(c.get('state',{}).get('running') for c in st.get('containerStatuses') or [])})
    return by

def holders(context,r):
    """What still holds a volume of the group on the target after its copy: the copy's own Pods, and any Pod that
    is ending. While one is there, the volume cannot be attached for the application on another node."""
    return sorted((h for pods in volume_pods(context,r).values() for h in pods if h['copy'] or h['ending']),key=lambda h:(h['namespace'],h['pod'] or ''))

def say_holder(h):
    kind='The copy Pod ' if h['copy'] else 'Pod '
    return kind+h['namespace']+'/'+str(h['pod'])+(' on node '+str(h['node']) if h['node'] else '')+' still holds the volume '+h['claim']+((' (ending for '+ago(h['ending'])+')') if h['ending'] and ago(h['ending']) else '')

STUCK=' The node is not removing it: look at that node. Do not force-delete the Pod; the node would still hold the volume.'

def frozen(r,receipt):
    """Read-only: the application is stopped on the source when no Pod runs in the group's namespaces. For a group
    that is only part of its namespaces, when none of its own Pods runs and none uses its claims."""
    src=r['source'];running=[];partial=r.get('partial') is True
    for ns in r['namespaces']:
        pods=listed(src['context'],'pods',ns,'Pods in '+ns)
        for p in of_group(r,ns,pods) if partial else pods:
            if p.get('status',{}).get('phase') not in ('Succeeded','Failed'):running.append(ns+'/'+p['metadata']['name'])
    receipt['running']=sorted(running)[:50];receipt['runningCount']=len(running)
    if running:raise Refused(str(len(running))+' Pod'+('s' if len(running)!=1 else '')+' still run on the source: '+', '.join(sorted(running)[:5])+('…' if len(running)>5 else '')+'. Scale the application to zero there and wait for its Pods to end.')
    # Which claims these are: one deleted and made again under the same name is not the one an earlier copy moved.
    receipt['sourceClaims']=[]
    for c in r['claims']:
        o=get(src['context'],['pvc','-n',c['namespace'],c['name']])
        if o and o['metadata'].get('uid'):receipt['sourceClaims'].append({'namespace':c['namespace'],'name':c['name'],'uid':o['metadata']['uid']})
    receipt['checks'].append({'name':'application stopped','ok':True,'detail':('No Pod of this group runs in ' if partial else 'No Pod runs in ')+', '.join(r['namespaces'])+' on the source.'})
    receipt['status']='Passed'

def bringup(r,receipt,progress_file):
    """One restore of the captured objects on the target, after the claims are there."""
    dst=r['target'];tns=dst.get('veleroNamespace','velero');backup=objects_backup(r);name=r['name']+'-up-'+str(r.get('attempt',1))
    for ns in r['namespaces']:
        t=get(dst['context'],['namespace',ns])
        if t and t.get('metadata',{}).get('deletionTimestamp'):raise Refused('Namespace '+ns+' is being deleted on the target.')
    absent=[c['namespace']+'/'+c['name'] for c in r['claims'] if get(dst['context'],['pvc','-n',c['namespace'],c['name']]) is None]
    if absent:raise Refused('These claims are not on the target yet: '+', '.join(absent[:5])+'. Move the data first.')
    foreign=[]
    for w in r['workloads']:
        o=get(dst['context'],[KINDS[w['kind']],'-n',w['namespace'],w['name']])
        # A workload from an earlier attempt of this cutover is ours; anything else is somebody's.
        if o is not None and not str((o['metadata'].get('labels') or {}).get('velero.io/restore-name','')).startswith(r['name']+'-up-'):foreign.append(w['namespace']+'/'+w['kind']+'/'+w['name'])
    if foreign:raise Refused('These workloads already exist on the target and were not brought up by this cutover: '+', '.join(foreign[:5])+'. If they are left from a pilot, clean the pilot up first.')
    receipt['checks'].append({'name':'target is free','ok':True,'detail':str(len(r['claims']))+' claims present; no foreign workload of the group'})
    # The copy's own Pods take a moment to go after a final copy. Restoring before they are gone leaves the
    # application waiting for a volume that is still attached elsewhere, which is downtime for nothing.
    deadline=time.time()+int(r.get('holdSeconds',120))
    while True:
        held=holders(dst['context'],r)
        if not held:break
        if V.STOP:raise Refused('The engine was stopped before the restore began. Nothing was brought up.')
        if time.time()>=deadline:
            receipt['held']=held
            raise Refused(say_holder(held[0])+('; '+str(len(held)-1)+' more like it' if len(held)>1 else '')+'. Nothing was brought up, so the application can still be started on the source.'+STUCK+' Bring up again once it is gone.')
        V.progress(progress_file,'Waiting for the volume to be free: '+say_holder(held[0])+'.')
        time.sleep(3)
    V.progress(progress_file,'Waiting for the target to see the objects backup.')
    deadline=time.time()+int(r.get('syncSeconds',900))
    while get(dst['context'],['backups.velero.io','-n',tns,backup]) is None:
        if time.time()>deadline:raise Refused('The target does not see the objects backup '+backup+'. Check its read-only backup location, and that the capture step completed.')
        if V.STOP:raise Refused('The engine was stopped before the restore began. Nothing was brought up.')
        time.sleep(5)
    if get(dst['context'],['restores.velero.io','-n',tns,name]) is not None:raise Refused('The restore '+name+' already exists on the target. Bring up again under a new attempt.')
    restore={'apiVersion':'velero.io/v1','kind':'Restore','metadata':{'name':name,'namespace':tns,'labels':{LABEL:r['cutoverId']}},
        'spec':{'backupName':backup,'includedNamespaces':r['namespaces'],'excludedResources':EXCLUDED,'includeClusterResources':False,'restorePVs':False,'existingResourcePolicy':'none'}}
    try:kubectl(dst['context'],['create','-f','-'],json.dumps(restore))
    except Kubectl:raise Refused('The restore could not be created on the target: the Velero login is not allowed to, or Velero rejected it. Nothing was brought up.')
    receipt['restore']=name;receipt['status']='Failed'
    ended=V.wait_phase(dst['context'],'restores.velero.io',tns,name,int(r.get('timeoutSeconds',3600)),lambda o,phase:V.progress(progress_file,'Restore of the objects: '+V.say(phase)))
    rs=ended.get('status',{});receipt['restorePhase']=rs.get('phase');receipt['restoreErrors']=rs.get('errors',0);receipt['restoreWarnings']=rs.get('warnings',0)
    if rs.get('phase')!='Completed':raise Refused('The restore of the objects ended as '+str(rs.get('phase'))+' ('+str(rs.get('errors',0))+' errors): some objects may be missing on the target. Look at it with: velero restore describe '+name+' --details')
    receipt['status']='Passed'

def monitoring(s):
    """Whether a Service is only there to be scraped: named for metrics, or with every port named so."""
    names=[str(p.get('name') or '') for p in s.get('spec',{}).get('ports',[])]
    word=lambda n:any(w in n.lower() for w in ('metrics','prometheus','exporter'))
    return word(s['metadata']['name'].rsplit('-',1)[-1]) or (bool(names) and all(word(n) for n in names))

def check(r,receipt):
    """Read-only: every workload of the group is on the target and ready, every claim Bound; and where traffic can now go."""
    dst=r['target'];workloads=[];claims=[];addresses=[];waiting=[];partial=r.get('partial') is True;mine={(c['namespace'],c['name']) for c in r['claims']}
    expected={(w['namespace'],w['kind'],w['name']) for w in r['workloads']};seen=set()
    for ns in r['namespaces']:
        for kind,resource in KINDS.items():
            for o in listed(dst['context'],resource,ns,kind+'s in '+ns):
                s=o.get('status',{});spec=o.get('spec',{})
                if kind=='CronJob':desired=ready=None
                elif kind=='DaemonSet':desired=s.get('desiredNumberScheduled',0);ready=s.get('numberReady',0)
                else:desired=spec.get('replicas',1);ready=s.get('readyReplicas',0)
                key=(ns,kind,o['metadata']['name'])
                if partial and key not in expected:continue   # somebody else's workload in the same namespace
                seen.add(key)
                workloads.append({'namespace':ns,'kind':kind,'name':key[2],'desired':desired,'ready':ready,'expected':key in expected})
                if desired is not None and ready!=desired:waiting.append(ns+'/'+kind+'/'+key[2]+' ('+str(ready)+' of '+str(desired)+' ready)')
        for p in listed(dst['context'],'pvc',ns,'claims in '+ns):
            if partial and (ns,p['metadata']['name']) not in mine:continue
            claims.append({'namespace':ns,'name':p['metadata']['name'],'phase':p.get('status',{}).get('phase')})
            if p.get('status',{}).get('phase')!='Bound':waiting.append(ns+'/claim '+p['metadata']['name']+' ('+str(p.get('status',{}).get('phase'))+')')
        for s in listed(dst['context'],'services',ns,'Services in '+ns):
            mark={'monitoring':True} if monitoring(s) else {}
            if s.get('spec',{}).get('type') in ('ClusterIP','NodePort') and s.get('spec',{}).get('clusterIP') not in (None,'','None'):
                # Reachable inside the cluster only: listed so that the operator sees what exists, never waited for.
                addresses.append({'namespace':ns,'kind':'Service','name':s['metadata']['name'],'hosts':[],'addresses':[],'internal':s['spec'].get('type'),'ports':[p.get('port') for p in s['spec'].get('ports',[])],**mark})
            if s.get('spec',{}).get('type')=='LoadBalancer':
                where=[i.get('ip') or i.get('hostname') for i in (s.get('status',{}).get('loadBalancer',{}).get('ingress') or [])]
                addresses.append({'namespace':ns,'kind':'Service','name':s['metadata']['name'],'hosts':[],'addresses':[w for w in where if w],'ports':[p.get('port') for p in s['spec'].get('ports',[])],**mark})
                if not any(where) and not partial:waiting.append(ns+'/Service/'+s['metadata']['name']+' (no load balancer address yet)')
        for i in listed(dst['context'],'ingresses.networking.k8s.io',ns,'Ingresses in '+ns):
            where=[x.get('ip') or x.get('hostname') for x in (i.get('status',{}).get('loadBalancer',{}).get('ingress') or [])]
            addresses.append({'namespace':ns,'kind':'Ingress','name':i['metadata']['name'],'hosts':[x.get('host') for x in i.get('spec',{}).get('rules',[]) if x.get('host')],'addresses':[w for w in where if w],'ports':[]})
        try:proxies=listed(dst['context'],'httpproxies.projectcontour.io',ns)
        except Refused:proxies=[]   # no Contour on the target, or not readable: not part of readiness
        for h in proxies:
            fqdn=(h.get('spec',{}).get('virtualhost') or {}).get('fqdn')
            where=[x.get('ip') or x.get('hostname') for x in (h.get('status',{}).get('loadBalancer',{}).get('ingress') or [])]
            if fqdn:addresses.append({'namespace':ns,'kind':'HTTPProxy','name':h['metadata']['name'],'hosts':[fqdn],'addresses':[w for w in where if w],'ports':[]})
    absent=sorted(n+'/'+k+'/'+x for n,k,x in expected-seen)
    receipt['workloads']=workloads;receipt['targetClaims']=claims;receipt['addresses']=addresses;receipt['absent']=absent;receipt['waiting']=waiting[:50]
    missing_claims=sorted(c['namespace']+'/'+c['name'] for c in r['claims'] if (c['namespace'],c['name']) not in {(x['namespace'],x['name']) for x in claims})
    if absent:raise Refused('These workloads of the group are not on the target: '+', '.join(absent[:5])+('…' if len(absent)>5 else '')+'.')
    if missing_claims:raise Refused('These claims of the group are not on the target: '+', '.join(missing_claims[:5])+'.')
    if waiting:
        # Say why, where it can be seen: a Pod that waits for a volume another Pod still holds on another node.
        why=[]
        for pods in volume_pods(dst['context'],r).values():
            wants=[p for p in pods if not p['ending'] and not p['started'] and p['phase']=='Pending']
            holds=[p for p in pods if (p['ending'] or p['copy']) and any(p['node']!=w['node'] for w in wants)]
            if wants and holds:why.append(wants[0]['namespace']+'/'+str(wants[0]['pod'])+' waits for its volume: '+say_holder(holds[0])+'.')
        receipt['blockedBy']=why[:10]
        if why:raise Refused('Not ready yet on the target: '+', '.join(waiting[:5])+('…' if len(waiting)>5 else '')+'. '+' '.join(why[:3])+STUCK)
        raise Refused('Not ready yet on the target: '+', '.join(waiting[:5])+('…' if len(waiting)>5 else '')+'. Check again in a moment; if it stays, look at the Pods there.')
    receipt['checks'].append({'name':'target ready','ok':True,'detail':str(len(workloads))+' workloads ready, '+str(len(claims))+' claims Bound'})
    receipt['status']='Passed'

def execute(command,r,progress_file=None):
    t0=time.time()
    receipt={'kind':'CutoverResult','schemaVersion':1,'command':command,'cutoverId':r.get('cutoverId') if isinstance(r,dict) else None,'startedAt':V.now(),'status':'Refused','checks':[]}
    try:
        validate_request(r)
        if command in ('capture','frozen'):V.identity('source',r['source'],receipt['checks'])
        if command in ('capture','bringup','check'):V.identity('target',r['target'],receipt['checks'])
        if command=='capture':capture(r,receipt,progress_file)
        elif command=='frozen':frozen(r,receipt)
        elif command=='bringup':bringup(r,receipt,progress_file)
        else:check(r,receipt)
    except Refused as e:receipt['reason']=str(e)
    except Exception as e:
        receipt['status']='Failed' if receipt.get('backup') or receipt.get('restore') else 'Refused'
        receipt['reason']='Unexpected error: '+type(e).__name__
    receipt['finishedAt']=V.now();receipt['seconds']=round(time.time()-t0,1)
    return receipt

def main():
    p=argparse.ArgumentParser();p.add_argument('command',choices=['capture','frozen','bringup','check']);p.add_argument('--request',required=True);p.add_argument('--out',required=True);p.add_argument('--progress')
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
