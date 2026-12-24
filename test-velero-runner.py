#!/usr/bin/env python3
"""velero-runner.py against a fake kubectl that behaves like two clusters with Velero (no cluster needed)."""
import copy,json,os,stat,subprocess,sys,tempfile
from pathlib import Path
ROOT=Path(__file__).parent
FAKE_KUBECTL=r'''#!/usr/bin/env python3
import json,os,sys
f=os.environ['FAKE_STATE'];state=json.load(open(f))
args=sys.argv[1:];ctx=[a for a in args if a.startswith('--context=')][0].split('=',1)[1]
args=[a for a in args if not a.startswith('--context=') and not a.startswith('--request-timeout')]
c=state[ctx]
def save():json.dump(state,open(f,'w'))
def opt(k):return args[args.index(k)+1] if k in args else None
def out(o):
    if o is None:sys.stderr.write('Error from server (NotFound): not found');sys.exit(1)
    print(json.dumps(o));sys.exit(0)
if c.get('forbidden'):sys.stderr.write('Error from server (Forbidden): no');sys.exit(1)
ns=opt('-n')
if args[0]=='get':
    kind=args[1].split('.')[0];names=[a for i,a in enumerate(args[2:]) if a not in('-n','-o','json','-l') and args[2:][i-1] not in('-n','-o','-l')]
    store=c.setdefault(kind,{})
    if kind in c.get('missingKinds',[]):sys.stderr.write("error: the server doesn't have a resource type \"x\"");sys.exit(1)
    if names:out(store.get((ns+'/' if ns else '')+names[0]))
    sel=opt('-l')
    items=[o for k,o in store.items() if (not ns or k.startswith(ns+'/'))]
    if sel:k,v=sel.split('=');items=[o for o in items if o['metadata'].get('labels',{}).get(k)==v]
    out({'items':items})
if args[0]=='create':
    o=json.load(sys.stdin);kind=o['kind'];name=o['metadata']['name'];n=o['metadata'].get('namespace')
    key={'Backup':'backups','Restore':'restores','ConfigMap':'configmap'}[kind]
    if c.get('nocreate')==kind:sys.stderr.write('Error from server (Forbidden): no');sys.exit(1)
    if n+'/'+name in c.setdefault(key,{}):sys.stderr.write('Error from server (AlreadyExists): exists');sys.exit(1)
    c[key][n+'/'+name]=o;c.setdefault('created',[]).append(kind+'/'+name)
    if kind=='Backup':
        o['status']={'phase':c.get('backupPhase','Completed'),'errors':0 if c.get('backupPhase','Completed')=='Completed' else 2}
        if c.get('operationsFailed'):o['status'].update({'backupItemOperationsAttempted':3,'backupItemOperationsFailed':c['operationsFailed']})
        claims=[k for k in c['pvc'] if k.split('/')[0] in o['spec']['includedNamespaces']]
        for i,k in enumerate(claims[:c.get('uploads',len(claims))]):
            c.setdefault('datauploads',{})[n+'/du'+str(i)]={'metadata':{'name':'du'+str(i),'labels':{'velero.io/backup-name':name}},'status':{'phase':'Completed','progress':{'bytesDone':100,'totalBytes':100}}}
        if state.get('sync',True):state['dst'].setdefault('backups',{})[state['dst'].get('veleroNs','velero')+'/'+name]=o
    if kind=='Restore':
        o['status']={'phase':c.get('restorePhase','Completed'),'errors':0}
        rules=[]
        if o['spec'].get('resourceModifier'):rules=json.loads(c['configmap'][n+'/'+o['spec']['resourceModifier']['name']]['data']['rules.yaml'])['resourceModifierRules']
        for k,p in state['src']['pvc'].items():
            pns,pname=k.split('/')
            if pns not in o['spec']['includedNamespaces'] or pname in c.get('lose',[]):continue
            sc=p['spec'].get('storageClassName')
            for rule in rules:
                import re
                if pns in rule['conditions']['namespaces'] and re.match(rule['conditions']['resourceNameRegex'],pname):sc=rule['patches'][0]['value']
            c.setdefault('pvc',{})[k]={'metadata':{'name':pname,'namespace':pns,'uid':'t-'+pname,'labels':{'velero.io/restore-name':name}},'spec':{'storageClassName':sc},'status':{'phase':'Bound'}}
    save();out(o)
if args[0]=='delete':
    c.get('configmap',{}).pop(ns+'/'+args[args.index('configmap')+3] if False else ns+'/'+[a for a in args if a.endswith('-classes')][0],None);c.setdefault('deleted',[]).append('configmap');save();sys.exit(0)
sys.stderr.write('unsupported '+' '.join(args));sys.exit(2)
'''
def bsl(name,prefix,mode=None,phase='Available',default=False):
    return {'metadata':{'name':name},'spec':{'provider':'aws','objectStorage':{'bucket':'b','prefix':prefix},'config':{'s3Url':'https://s3','region':'r'},**({'accessMode':mode} if mode else {}),'default':default},'status':{'phase':phase}}
def pvc(ns,name,sc='vsan'):return {'metadata':{'namespace':ns,'name':name,'uid':'s-'+name},'spec':{'volumeName':'pv-'+name,'storageClassName':sc},'status':{'phase':'Bound','capacity':{'storage':'5Gi'}}}
def pv(name,driver='csi.vsphere.vmware.com'):return {'metadata':{'name':'pv-'+name},'spec':{'csi':{'driver':driver}}}
def cluster(uid,**extra):
    return {'namespace':{'kube-system':{'metadata':{'uid':uid}},'shop':{'metadata':{'name':'shop'}},'shop-db':{'metadata':{'name':'shop-db'}}},
            'deployment':{'velero/velero':{'status':{'readyReplicas':1}}},'daemonset':{'velero/node-agent':{'status':{'numberReady':3}}},
            'pods':{},'pvc':{},'pv':{},'storageclass':{'vsan':{},'fast':{}},**extra}
BASE={'src':cluster('S',backupstoragelocations={'velero/main':bsl('main','src/')},
                    pvc={'shop/uploads':pvc('shop','uploads'),'shop-db/pgdata':pvc('shop-db','pgdata')},pv={'pv-uploads':pv('uploads'),'pv-pgdata':pv('pgdata')},
                    volumesnapshotclasses={'vsc':{'metadata':{'name':'vsc','labels':{}},'driver':'csi.vsphere.vmware.com'}}),
      'dst':cluster('T',backupstoragelocations={'velero/main':bsl('main','dst/'),'velero/studio-source':bsl('studio-source','src','ReadOnly')})}
REQUEST={'kind':'VeleroMoveRequest','moveId':'0123abcd','name':'studio-0123abcd-1','source':{'context':'src','clusterUid':'S'},'target':{'context':'dst','clusterUid':'T'},'syncSeconds':6,
         'claims':[{'namespace':'shop','name':'uploads','targetClass':'fast'},{'namespace':'shop-db','name':'pgdata','targetClass':None}]}
work=Path(tempfile.mkdtemp());bin_dir=work/'bin';bin_dir.mkdir()
k=bin_dir/'kubectl';k.write_text(FAKE_KUBECTL);k.chmod(k.stat().st_mode|stat.S_IEXEC)
n=0
def run(command,request=None,state=None):
    global n;n+=1;d=work/str(n);d.mkdir()
    (d/'state.json').write_text(json.dumps(state if state is not None else BASE));(d/'request.json').write_text(json.dumps(request if request is not None else REQUEST))
    e={**os.environ,'PATH':str(bin_dir)+os.pathsep+os.environ['PATH'],'FAKE_STATE':str(d/'state.json')}
    p=subprocess.run([sys.executable,'-B',str(ROOT/'dist'/'velero-runner.py'),command,'--request',str(d/'request.json'),'--out',str(d/'receipt.json'),'--progress',str(d/'progress.txt')],env=e,capture_output=True,text=True)
    receipt=json.loads((d/'receipt.json').read_text())
    assert (p.returncode==0)==(receipt['status']=='Passed'),(p.returncode,receipt,p.stderr)
    return receipt,json.loads((d/'state.json').read_text())
def changed(**paths):
    s=copy.deepcopy(BASE)
    for path,value in paths.items():
        o=s;keys=path.split('__')
        for key in keys[:-1]:o=o[key]
        o[keys[-1]]=value
    return s
def req(**over):return {**copy.deepcopy(REQUEST),**over}
def refused(r,text,status='Refused'):assert r['status']==status and text in r['reason'],r

# Preflight creates nothing.
r,after=run('preflight')
assert r['status']=='Passed' and 'created' not in after['src'] and 'created' not in after['dst'],r
assert r['sourceLocation']=='main' and r['targetLocation']=='studio-source' and r['namespaces']==['shop','shop-db'] and r['snapshotClasses']=={'csi.vsphere.vmware.com':'vsc'}

# A move: one backup of the namespaces' claims with data moved to S3, then a restore of claims only, with the class mapped where it differs.
r,after=run('move')
assert r['status']=='Passed' and r['backup']==r['restore']=='studio-0123abcd-1' and r['uploadedBytes']==200,r
b=after['src']['backups']['velero/studio-0123abcd-1']
WAIT='1440m0s'   # the move's default allowance, one day
assert b['spec']=={'includedNamespaces':['shop','shop-db'],'includedResources':['persistentvolumeclaims','persistentvolumes'],'snapshotMoveData':True,'storageLocation':'main','ttl':'168h0m0s','itemOperationTimeout':WAIT,'csiSnapshotTimeout':WAIT},b['spec']
# Velero's own wait for the uploads is set to the time the move is allowed, on the backup and the restore:
# with the server default (one hour on some installations) a slow clone ends the backup while it still uploads.
assert after['dst']['restores']['velero/studio-0123abcd-1']['spec']['itemOperationTimeout']==WAIT
assert b['metadata']['annotations']=={'velero.io/csi-volumesnapshot-class_csi.vsphere.vmware.com':'vsc'},'the snapshot class is named on the backup, not labelled on the source'
assert after['src']['created']==['Backup/studio-0123abcd-1'],'nothing else is created on the source'
rs=after['dst']['restores']['velero/studio-0123abcd-1']['spec']
assert rs['backupName']=='studio-0123abcd-1' and rs['includedResources']==['persistentvolumeclaims','persistentvolumes'] and rs['existingResourcePolicy']=='none' and rs['restorePVs'] is True
assert rs['resourceModifier']=={'kind':'ConfigMap','name':'studio-0123abcd-1-classes'} and after['dst']['configmap']=={},'the mapping is removed afterwards'
assert [(c['name'],c['outcome'],c['restoredClass']) for c in r['claims']]==[('uploads','restored','fast'),('pgdata','restored','vsan')],r['claims']
# No mapping object when every class keeps its name.
r,after=run('move',req(claims=[{'namespace':'shop','name':'uploads','targetClass':'vsan'},{'namespace':'shop-db','name':'pgdata','targetClass':'vsan'}]))
assert r['status']=='Passed' and 'resourceModifier' not in after['dst']['restores']['velero/studio-0123abcd-1']['spec'] and after['dst']['created']==['Restore/studio-0123abcd-1']

# Checks that refuse before anything is created.
def nothing(after):assert 'created' not in after['src'] and 'created' not in after['dst']
for state,text in (
    (changed(dst__namespace={'kube-system':{'metadata':{'uid':'X'}}}),'different cluster'),
    (changed(src__deployment={}),'Velero is not running'),
    (changed(dst__daemonset={}),'node agent is not running on the target'),
    (changed(src__missingKinds=['backupstoragelocations']),'is Velero (data protection) installed'),
    (changed(src__backupstoragelocations={'velero/main':bsl('main','src/',phase='Unavailable')}),'no writable, Available'),
    (changed(src__backupstoragelocations={'velero/a':bsl('a','src/'),'velero/b':bsl('b','other/')}),'several backup locations'),
    (changed(dst__backupstoragelocations={'velero/main':bsl('main','dst/')}),'scripts/velero-source-location.sh'),
    (changed(dst__backupstoragelocations={'velero/v':bsl('v','src/')}),'is not read-only'),
    (changed(dst__backupstoragelocations={'velero/v':bsl('v','src/','ReadOnly','Unavailable')}),'is not Available'),
    (changed(dst__namespace={'kube-system':{'metadata':{'uid':'T'}},'shop':{'metadata':{}}}),'Namespace shop-db does not exist on the target'),
    (changed(src__pvc={**BASE['src']['pvc'],'shop/cache':pvc('shop','cache')}),'claims that are not part of this move: cache'),
    (changed(src__pods={'shop/web-0':{'metadata':{'name':'web-0'},'spec':{'volumes':[{'persistentVolumeClaim':{'claimName':'uploads'}}]}}}),'Scale the applications to zero'),
    (changed(src__pv={'pv-uploads':{'metadata':{},'spec':{'nfs':{}}},'pv-pgdata':pv('pgdata')}),'is not a CSI volume'),
    (changed(src__volumesnapshotclasses={}),'no VolumeSnapshotClass'),
    (changed(dst__pvc={'shop/uploads':pvc('shop','uploads')}),'already exists on the target'),
    (changed(dst__storageclass={'vsan':{}}),'StorageClass fast'),
    (changed(src__forbidden=True),'not allowed'),
):
    r,after=run('move',state=state);refused(r,text);nothing(after)
r,after=run('move',req(source={**REQUEST['source'],'backupLocation':'b'}),changed(src__backupstoragelocations={'velero/a':bsl('a','x/'),'velero/b':bsl('b','src/')}))
assert r['status']=='Passed' and r['sourceLocation']=='b','a named location settles which of several to use'
for bad in (req(claims=[]),req(name='Bad_Name'),req(target={**REQUEST['target'],'clusterUid':'S'}),req(claims=[{'namespace':'a b','name':'x'}]),{}):
    r,after=run('move',bad);assert r['status']=='Refused',r;nothing(after)

# Failures after the backup began: nothing is restored unless the backup is complete and the target can see it.
r,after=run('move',state=changed(src__backupPhase='PartiallyFailed'))
refused(r,'ended as PartiallyFailed','Failed');assert 'restores' not in after['dst']
# Uploads that Velero stopped waiting for are named as that, with what to do.
r,after=run('move',state=changed(src__backupPhase='PartiallyFailed',src__operationsFailed=2))
refused(r,'2 of 3 volume uploads did not finish within the time Velero waited','Failed');assert 'restores' not in after['dst']
r,after=run('move',state=changed(src__uploads=1))
refused(r,'only 1 of 2 volumes','Failed');assert 'restores' not in after['dst']
r,after=run('move',state={**BASE,'sync':False})
refused(r,'did not see the backup','Failed');assert 'restores' not in after['dst']
r,after=run('move',state=changed(dst__nocreate='Restore'))
refused(r,'restore could not be created','Failed');assert after['dst']['configmap']=={},'the mapping is removed even then'
r,after=run('move',state=changed(dst__restorePhase='PartiallyFailed'))
refused(r,'ended as PartiallyFailed','Failed')
r,after=run('move',state=changed(dst__lose=['pgdata']))
refused(r,'shop-db/pgdata','Failed');assert [c['outcome'] for c in r['claims']]==['restored','missing']
# A restored claim on a late-binding class waits for a node that no Pod will choose: the operator is told what to run.
import importlib.util
spec=importlib.util.spec_from_file_location('velero_runner',str(ROOT/'dist'/'velero-runner.py'));V=importlib.util.module_from_spec(spec);spec.loader.exec_module(V)
def claim(name,cls,**o):
    return {'metadata':{'namespace':'ch','name':name,'annotations':o.get('annotations',{})},'spec':{'storageClassName':cls,'selector':o.get('selector',{'matchLabels':{'velero.io/dynamic-pv-restore':'x'}}),**({'volumeName':o['volume']} if o.get('volume') else {})},'status':{'phase':o.get('phase','Pending')}}
BIND={'late':'WaitForFirstConsumer','now':'Immediate'}
hint=V.waiting_for_node([claim('a','late'),claim('b','late'),claim('k','now')],BIND,'tgt-velero')
assert hint.startswith('Waiting for you: 2 claims use late, which binds only when a Pod uses the claim'),hint
assert hint.endswith('kubectl --context tgt -n ch annotate pvc a b volume.kubernetes.io/selected-node=<node>'),hint
assert 'Name them all now: Velero runs one download per node at a time' in hint,hint
# Velero's phase names are put in plain words.
assert V.say('WaitingForPluginOperationsPartiallyFailed')=='moving the remaining volume data (at least one volume failed)' and V.say('Odd')=='Odd'
# Nothing to say once a node is named, the claim is bound, the class binds at once, or the claim is not one Velero holds back.
assert V.waiting_for_node([claim('a','late',annotations={'volume.kubernetes.io/selected-node':'n1'}),claim('b','late',phase='Bound',volume='pv'),claim('c','now'),claim('d','late',selector=None)],BIND,'tgt')==None
# A data movement that already failed or was cancelled is reported with Velero's own message; the rest is not.
calls=[]
def fake_get(context,args,what=None):
    calls.append(args)
    return {'items':[{'metadata':{'name':'du0'},'status':{'phase':'Completed'}},{'metadata':{'name':'du1'},'status':{'phase':'Failed','message':'no space left on device'}},{'metadata':{'name':'du2'},'status':{'phase':'Canceled'}},{'metadata':{'name':'du3'},'status':{'phase':'InProgress'}}]}
real_get=V.get;V.get=fake_get
assert V.broken('src-velero','velero','datauploads.velero.io','velero.io/backup-name=b')==[('du1','no space left on device'),('du2','')]
assert calls==[['datauploads.velero.io','-n','velero','-l','velero.io/backup-name=b']]
V.get=lambda *a,**k:{'items':[]}
assert V.broken('src-velero','velero','datauploads.velero.io','x=y')==[]
V.get=real_get
print('velero runner ok')
