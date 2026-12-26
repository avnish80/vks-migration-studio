#!/usr/bin/env python3
"""rehearsal-runner.py against a fake kubectl that behaves like two clusters with Velero (no cluster needed)."""
import json,os,stat,subprocess,sys,tempfile
from pathlib import Path
ROOT=Path(__file__).parent
FAKE_KUBECTL=r'''#!/usr/bin/env python3
import json,os,sys
f=os.environ['FAKE_STATE'];state=json.load(open(f))
args=sys.argv[1:];ctx=[a for a in args if a.startswith('--context=')][0].split('=',1)[1]
args=[a for a in args if not a.startswith('--context=') and not a.startswith('--request-timeout')]
c=state[ctx];state.setdefault('calls',[]).append(ctx+' '+' '.join(a for a in args if a not in('-o','json')))
def save():json.dump(state,open(f,'w'))
def opt(k):return args[args.index(k)+1] if k in args else None
def out(o):
    if o is None:save();sys.stderr.write('Error from server (NotFound): not found');sys.exit(1)
    save();print(json.dumps(o));sys.exit(0)
ns=opt('-n')
if args[:2]==['auth','can-i']:
    no=args[3].split('.')[0] in c.get('cannot',[]);save();print('no' if no else 'yes');sys.exit(1 if no else 0)
if args[0]=='get':
    kind=args[1].split('.')[0];rest=args[2:];names=[a for i,a in enumerate(rest) if a not in('-n','-o','json') and (i==0 or rest[i-1] not in('-n','-o'))]
    store=c.setdefault(kind,{})
    if names:out(store.get((ns+'/' if ns else '')+names[0]))
    out({'items':[o for k,o in store.items() if not ns or k.startswith(ns+'/')]})
if args[0]=='create':
    o=json.load(sys.stdin);kind=o['kind'];name=o['metadata']['name'];n=o['metadata']['namespace']
    if c.get('nocreate')==kind:save();sys.stderr.write('Error from server (Forbidden): no');sys.exit(1)
    key={'Backup':'backups','Restore':'restores','NetworkPolicy':'networkpolicies'}[kind]
    c.setdefault(key,{})[n+'/'+name]=o;c.setdefault('created',[]).append(kind+'/'+name)
    if kind=='Backup':
        phase=c.get('backupPhase','Completed');o['status']={'phase':phase,'errors':0 if phase=='Completed' else 3,'progress':{'itemsBackedUp':42}}
        if ctx=='src' and state.get('sync',True):state['dst-velero'].setdefault('backups',{})['velero/'+name]=o
    if kind=='Restore':
        spec=o['spec'];to=spec.get('namespaceMapping') or {};phase=(c.get('restorePhase') or {}).get(name.rsplit('-',1)[1],'Completed')
        o['status']={'phase':phase,'errors':0 if phase=='Completed' else 2,'warnings':1}
        for real in spec['includedNamespaces']:
            there=to.get(real,real)
            # Velero makes the namespace from the one in the backup: the target's own for the claims, the source's otherwise.
            origin=(c if spec.get('restorePVs') else state['src'])['namespace'].get(real,{})
            c['namespace'].setdefault(there,{'metadata':{'name':there,'labels':dict(origin.get('metadata',{}).get('labels') or {})}})
            if spec.get('restorePVs'):
                for k,obj in list(c.get('pvc',{}).items()):
                    if k.split('/')[0]==real and k.split('/')[1] not in c.get('lose',[]):new=json.loads(json.dumps(obj));new['metadata']['namespace']=there;c['pvc'][there+'/'+k.split('/')[1]]=new
            elif 'includedResources' not in spec:
                for res in ('deployments','statefulsets','services'):
                    for k,obj in state['src'].get(res,{}).items():
                        if k.split('/')[0]!=real:continue
                        new=json.loads(json.dumps(obj));new['metadata']['namespace']=there;new['metadata'].setdefault('labels',{})['velero.io/restore-name']=name
                        if res!='services':new['status']={'readyReplicas':0 if k.split('/')[1] in c.get('notReady',[]) else new['spec'].get('replicas',1)}
                        c.setdefault(res,{})[there+'/'+k.split('/')[1]]=new
    out(o)
save();sys.stderr.write('unsupported '+' '.join(args));sys.exit(2)
'''
def bsl(name,prefix,mode=None,default=False):
    return {'metadata':{'name':name},'spec':{'provider':'aws','objectStorage':{'bucket':'b','prefix':prefix},'config':{'s3Url':'https://s3','region':'r'},**({'accessMode':mode} if mode else {}),'default':default},'status':{'phase':'Available'}}
def workload(ns,name,replicas=2):return {'metadata':{'namespace':ns,'name':name,'labels':{'app':name}},'spec':{'replicas':replicas}}
def pod(ns,name,claim=None,phase='Running'):return {'metadata':{'namespace':ns,'name':name},'spec':{'volumes':[{'persistentVolumeClaim':{'claimName':claim}}] if claim else []},'status':{'phase':phase}}
def claim(ns,name,phase='Bound'):return {'metadata':{'namespace':ns,'name':name},'spec':{'volumeName':'pv-'+name},'status':{'phase':phase}}
def velero():return {'deployment':{'velero/velero':{'status':{'readyReplicas':1}}},'daemonset':{'velero/node-agent':{'status':{'numberReady':3}}}}
def snapclass(name,marked=False):return {'metadata':{'name':name,'labels':{'velero.io/csi-volumesnapshot-class':'true'} if marked else {}},'driver':'csi.vsphere.vmware.com'}
def fresh():
    return {
     'src':{**velero(),'namespace':{'kube-system':{'metadata':{'uid':'uid-src'}},'shop':{'metadata':{'name':'shop','labels':{'team':'shop'}}}},
       'backupstoragelocations':{'velero/main':bsl('main','src/',default=True)},
       'deployments':{'shop/web':workload('shop','web',3)},'statefulsets':{'shop/db':workload('shop','db',1)},
       'services':{'shop/web':{'metadata':{'namespace':'shop','name':'web'},'spec':{'type':'LoadBalancer','ports':[{'port':443}]}}},
       'pods':{'shop/web-1':pod('shop','web-1'),'shop/db-0':pod('shop','db-0','data')}},
     'dst':{**velero(),'namespace':{'kube-system':{'metadata':{'uid':'uid-dst'}},'shop':{'metadata':{'name':'shop','labels':{'pod-security.kubernetes.io/enforce':'baseline'}}}},
       'backupstoragelocations':{'velero/studio-source':bsl('studio-source','src/','ReadOnly'),'velero/own':bsl('own','dst/',default=True)},
       'pvc':{'shop/data':claim('shop','data')},'pv':{'pv-data':{'spec':{'csi':{'driver':'csi.vsphere.vmware.com'}}}},
       'volumesnapshotclasses':{'snap':snapclass('snap')},'pods':{}},
    }
def request(**over):
    r={'kind':'RehearsalRequest','rehearsalId':'r-1','name':'studio-reh-abc','attempt':1,'timeoutSeconds':30,'syncSeconds':6,'readySeconds':2,'pollSeconds':1,
       'source':{'context':'src','clusterUid':'uid-src','veleroNamespace':'velero'},'target':{'context':'dst-velero','clusterUid':'uid-dst','veleroNamespace':'velero'},
       'namespaces':['shop'],'workloads':[{'namespace':'shop','kind':'Deployment','name':'web'},{'namespace':'shop','kind':'StatefulSet','name':'db'}],'claims':[{'namespace':'shop','name':'data'}]}
    r.update(over);return r

class World:
    def __init__(self):
        self.dir=Path(tempfile.mkdtemp(prefix='rehearsal-'));(self.dir/'bin').mkdir()
        k=self.dir/'bin'/'kubectl';k.write_text(FAKE_KUBECTL);k.chmod(k.stat().st_mode|stat.S_IEXEC)
        s=fresh();s['dst-velero']=s.pop('dst');self.state=self.dir/'state.json';self.save(s);self.n=0
    def load(self):return json.loads(self.state.read_text())
    def save(self,s):self.state.write_text(json.dumps(s))
    def change(self,fn):s=self.load();fn(s);self.save(s)
    def run(self,command,req=None):
        self.n+=1;rq=self.dir/('request-%d.json'%self.n);out=self.dir/('receipt-%d.json'%self.n);rq.write_text(json.dumps(req if req is not None else request()))
        e=dict(os.environ,PATH=str(self.dir/'bin')+os.pathsep+os.environ['PATH'],FAKE_STATE=str(self.state))
        p=subprocess.run([sys.executable,'-B',str(ROOT/'dist'/'rehearsal-runner.py'),command,'--request',str(rq),'--out',str(out),'--progress',str(self.dir/'progress.txt')],capture_output=True,text=True,env=e,timeout=120)
        receipt=json.loads(out.read_text());assert (p.returncode==0)==(receipt['status']=='Passed'),(p.returncode,receipt,p.stderr)
        return receipt
    def dst(self):return self.load()['dst-velero']
    def created(self,ctx):return self.load()[ctx].get('created',[])
def refused(r,text,status='Refused'):assert r['status']==status and text in r.get('reason',''),r
def passed(r):assert r['status']=='Passed',r

T='dst-velero'
# ---- a rehearsal that comes up
w=World()
r=w.run('up');passed(r)
assert r['ready'] is True and r['namespaces']==['shop-rehearsal'] and isinstance(r['readySeconds'],int),r
assert r['backup']=='studio-reh-abc-objects' and r['dataBackup']=='studio-reh-abc-data' and r['restores']==['studio-reh-abc-data','studio-reh-abc-up'],r
d=w.dst()
# The source gets the objects backup and nothing else; it expires by itself.
assert w.created('src')==['Backup/studio-reh-abc-objects']
ob=w.load()['src']['backups']['velero/studio-reh-abc-objects']
assert ob['spec']['ttl']=='24h0m0s' and ob['spec']['snapshotVolumes'] is False and ob['metadata']['labels']=={'migration-studio.openai/cutover':'r-1'}
# On the target, in this order: snapshot the claims, copy them into the side namespace, cut it off, and only then the objects.
assert w.created(T)==['Backup/studio-reh-abc-data','Restore/studio-reh-abc-data','NetworkPolicy/migration-studio-rehearsal','Restore/studio-reh-abc-up'],w.created(T)
b=d['backups']['velero/studio-reh-abc-data']
assert b['spec']['snapshotVolumes'] is True and b['spec']['snapshotMoveData'] is False and b['spec']['defaultVolumesToFsBackup'] is False,'snapshots only: no volume data goes to S3'
assert b['spec']['storageLocation']=='own' and b['spec']['includedNamespaces']==['shop'] and 'persistentvolumeclaims' in b['spec']['includedResources'] and 'deployments.apps' not in b['spec']['includedResources']
# The only snapshot class is not marked for Velero, so the backup names it.
assert b['metadata']['annotations']=={'velero.io/csi-volumesnapshot-class_csi.vsphere.vmware.com':'snap'} and b['metadata']['labels']=={'migration-studio.openai/rehearsal':'r-1'}
for name in ('studio-reh-abc-data','studio-reh-abc-up'):
    x=d['restores']['velero/'+name]['spec']
    assert x['namespaceMapping']=={'shop':'shop-rehearsal'} and x['includedNamespaces']==['shop'] and x['existingResourcePolicy']=='none',x
up=d['restores']['velero/studio-reh-abc-up']['spec']
assert up['backupName']=='studio-reh-abc-objects' and up['restorePVs'] is False and up['includeClusterResources'] is False
# Nothing that routes traffic, asks the outside for something, or opens the isolation is brought along; nor the claims a second time.
for res in ('networkpolicies.networking.k8s.io','ingresses.networking.k8s.io','httpproxies.projectcontour.io','httproutes.gateway.networking.k8s.io','virtualservices.networking.istio.io','certificates.cert-manager.io','persistentvolumeclaims','pods'):assert res in up['excludedResources'],res
np=d['networkpolicies']['shop-rehearsal/migration-studio-rehearsal']['spec']
assert np['podSelector']=={} and np['policyTypes']==['Ingress','Egress']
among=[{'namespaceSelector':{'matchExpressions':[{'key':'kubernetes.io/metadata.name','operator':'In','values':['shop-rehearsal']}]}}]
assert np['ingress']==[{'from':among}] and np['egress'][0]=={'to':among} and len(np['egress'])==3
assert all(e.get('ports')==[{'protocol':'UDP','port':53},{'protocol':'TCP','port':53}] for e in np['egress'][1:]),'beyond its own namespaces a rehearsal reaches DNS only'
# The real namespace and its claim are as they were; the copy is in the side namespace, with the target namespace's own labels.
assert sorted(d['pvc'])==['shop-rehearsal/data','shop/data'] and 'shop/web' not in d.get('deployments',{}) and sorted(d['deployments'])==['shop-rehearsal/web']
assert d['namespace']['shop-rehearsal']['metadata']['labels']=={'pod-security.kubernetes.io/enforce':'baseline'}
assert [c['name'] for c in r['checks']]==['source cluster identity','target cluster identity','target is free','snapshot classes','source backup location','target view of the source backups','workloads running','claims copied','cut off from the network','came up'],[c['name'] for c in r['checks']]
calls=w.load()['calls']
assert not any(c.startswith('src ') and (' delete ' in c or ' patch ' in c or ' scale ' in c) for c in calls) and not any(' delete ' in c for c in calls),'nothing is deleted or changed'
assert not any('secret' in c.lower() or 'configmap' in c.lower() for c in calls),'no Secret or ConfigMap is read'

# A second rehearsal cannot run into the first, and the check and the end only look.
refused(w.run('up',request(name='studio-reh-abd')),'Namespace shop-rehearsal already exists on the target')
before=len(w.created(T))
c=w.run('check');passed(c);assert c['ready'] is True and len(c['workloads'])==2
e=w.run('ended');refused(e,'Still on the target: shop-rehearsal');assert e['left']==['shop-rehearsal']
w.change(lambda s:s[T]['namespace']['shop-rehearsal']['metadata'].update(deletionTimestamp='x'))
refused(w.run('ended'),'shop-rehearsal (being deleted)')
w.change(lambda s:s[T]['namespace'].pop('shop-rehearsal'))
passed(w.run('ended'));assert len(w.created(T))==before

# ---- it does not come up: that is the rehearsal's finding, not a failure to run it
w=World();w.change(lambda s:s[T].update(notReady=['db']))
r=w.run('up');passed(r)
assert r['ready'] is False and 'shop-rehearsal/StatefulSet/db (0 of 1 ready)' in r['waiting'] and 'in the rehearsal' in r['waiting'] and 'readySeconds' not in r,r
c=w.run('check');passed(c);assert c['ready'] is False
w.change(lambda s:s[T]['statefulsets']['shop-rehearsal/db'].update(status={'readyReplicas':1}))
assert w.run('check')['ready'] is True

# ---- a group without volumes: the namespace comes from the objects, and is cut off before the workloads arrive
w=World()
r=w.run('up',request(claims=[]));passed(r)
assert w.created(T)==['Restore/studio-reh-abc-ns','NetworkPolicy/migration-studio-rehearsal','Restore/studio-reh-abc-up'] and 'dataBackup' not in r
assert w.dst()['restores']['velero/studio-reh-abc-ns']['spec']['includedResources']==['namespaces','serviceaccounts']
assert w.dst()['namespace']['shop-rehearsal']['metadata']['labels']=={'team':'shop'}

# ---- a mesh namespace may also reach the mesh's control plane, or its Pods would never be ready
w=World();w.change(lambda s:s[T]['namespace']['shop']['metadata']['labels'].update({'istio-injection':'enabled'}))
passed(w.run('up'))
assert w.dst()['networkpolicies']['shop-rehearsal/migration-studio-rehearsal']['spec']['egress'][3]=={'to':[{'namespaceSelector':{'matchLabels':{'kubernetes.io/metadata.name':'istio-system'}}}]}

# ---- refusals leave nothing behind
def nothing(w):assert w.created(T)==[] and w.created('src')==[],(w.created(T),w.created('src'))
w=World();w.change(lambda s:s[T].update(cannot=['networkpolicies']))
refused(w.run('up'),'may not create the NetworkPolicy');nothing(w)
assert 'scripts/velero-kubeconfig.sh dst target --refresh' in w.run('up')['reason']
w=World();w.change(lambda s:s[T].update(cannot=['backups']))
refused(w.run('up'),'may not create the snapshot backup');nothing(w)
w=World();w.change(lambda s:s[T]['backupstoragelocations'].pop('velero/own'))
refused(w.run('up'),'no writable, Available Velero backup location of its own');nothing(w)
w=World();w.change(lambda s:s[T]['pvc'].pop('shop/data'))
refused(w.run('up'),'is not on the target yet');nothing(w)
w=World();w.change(lambda s:s[T]['pods'].update({'shop/pv-migrate-x':pod('shop','pv-migrate-x','data')}))
refused(w.run('up'),'use the claims right now: pv-migrate-x');nothing(w)
w=World();w.change(lambda s:s[T]['volumesnapshotclasses'].clear())
refused(w.run('up'),'no VolumeSnapshotClass for csi.vsphere.vmware.com');nothing(w)
w=World();w.change(lambda s:s[T]['volumesnapshotclasses'].update(other=snapclass('other')))
refused(w.run('up'),'several VolumeSnapshotClasses');nothing(w)
# One of several marked for Velero is the one Velero takes by itself: no annotation.
w=World();w.change(lambda s:s[T]['volumesnapshotclasses'].update(other=snapclass('other',True)))
passed(w.run('up'));assert 'annotations' not in w.dst()['backups']['velero/studio-reh-abc-data']['metadata']
refused(World().run('up',request(namespaces=['shop','shop-rehearsal'],workloads=[],claims=[])),'is itself part of this group')
refused(World().run('up',request(namespaces=['n'*60],workloads=[],claims=[])),'too long')
refused(World().run('up',request(kind='CutoverRequest')),'Invalid rehearsal request')
refused(World().run('up',request(target={'context':'dst-velero','clusterUid':'other','veleroNamespace':'velero'})),'reaches a different cluster')

# ---- once something is on the target, a problem is a failure that leaves things to look at and remove
w=World();w.change(lambda s:s[T].update(restorePhase={'data':'PartiallyFailed'}))
r=w.run('up');refused(r,'Copy of the claims into shop-rehearsal ended as PartiallyFailed','Failed')
assert r['restores']==['studio-reh-abc-data'] and 'NetworkPolicy/migration-studio-rehearsal' not in w.created(T),'no workload is brought up on a failed copy'
w=World();w.change(lambda s:s[T].update(lose=['data']))
refused(w.run('up'),'These claims were not copied for the rehearsal: shop-rehearsal/data','Failed')
# The isolation could not be created: the objects are never restored.
w=World();w.change(lambda s:s[T].update(nocreate='NetworkPolicy'))
r=w.run('up');refused(r,'The NetworkPolicy that cuts shop-rehearsal off could not be created','Failed')
assert 'Restore/studio-reh-abc-up' not in w.created(T) and 'shop-rehearsal/web' not in w.dst().get('deployments',{})
w=World();w.change(lambda s:s[T].update(restorePhase={'up':'PartiallyFailed'}))
refused(w.run('up'),'Restore of the objects into shop-rehearsal ended as PartiallyFailed','Failed')
# The target never sees the objects backup.
w=World();w.change(lambda s:s.update(sync=False))
r=w.run('up',request(syncSeconds=1));refused(r,'does not see the objects backup','Failed')
assert 'Restore/studio-reh-abc-up' not in w.created(T)
print('rehearsal runner tests passed')
