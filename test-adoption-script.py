#!/usr/bin/env python3
"""The generated zero-copy adoption runbook, run stage by stage against a fake kubectl that behaves
like a source VKS cluster, a target VKS cluster and their Supervisor (no cluster needed)."""
import json,os,stat,subprocess,sys,tempfile
from pathlib import Path
ROOT=Path(__file__).parent
FAKE_KUBECTL=r'''#!/usr/bin/env python3
import json,os,re,sys
f=os.environ['FAKE_STATE'];state=json.load(open(f))
args=sys.argv[1:]
def take(flag):
    if flag in args:
        i=args.index(flag);v=args[i+1];del args[i:i+2];return v
    return None
ctx=take('--context');ns=take('-n');output=take('-o')
c=state.get(ctx)
if c is None:sys.stderr.write('error: context "%s" does not exist\n'%ctx);sys.exit(1)
state.setdefault('calls',[]).append(ctx+': '+' '.join(args))
def save():json.dump(state,open(f,'w'))
KIND={'pvc':'pvc','persistentvolumeclaim':'pvc','pv':'pv','persistentvolume':'pv','pod':'pod','pods':'pod','namespace':'namespace','volumesnapshot':'volumesnapshot',
 'volumesnapshotclass':'volumesnapshotclass','volumeattachments':'volumeattachment','clusters.cluster.x-k8s.io':'cluster'}
NAMESPACED={'pvc','pod','volumesnapshot','cluster'}
def key(kind,name):return kind+'/'+((ns or 'default')+'/' if kind in NAMESPACED else '')+name
def path(o,p):
    for part in p.strip('{}').strip('.').split('.'):
        o=o.get(part) if isinstance(o,dict) else None
        if o is None:return ''
    return str(o).lower() if isinstance(o,bool) else str(o)
def fail(msg):save();sys.stderr.write(msg+'\n');sys.exit(1)
def scalar(v):
    v=v.strip()
    if v.startswith('['):return [scalar(x) for x in v[1:-1].split(',') if x.strip()]
    if len(v)>1 and v[0]==v[-1]=='"':return v[1:-1]
    if v in('true','false'):return v=='true'
    return int(v) if v.isdigit() else v
def block(lines,i,indent):
    # The small YAML subset the runbook writes: nested maps, lists of scalars or maps, quoted and flow values.
    if lines[i][0]==indent and lines[i][1].startswith('- '):
        out=[]
        while i<len(lines) and lines[i][0]==indent and lines[i][1].startswith('- '):
            rest=lines[i][1][2:]
            if ':' in rest and not rest.startswith('"'):
                lines[i]=(indent+2,rest);item,i=block(lines,i,indent+2);out.append(item)
            else:out.append(scalar(rest));i+=1
        return out,i
    out={}
    while i<len(lines) and lines[i][0]==indent and not lines[i][1].startswith('- '):
        k,_,v=lines[i][1].partition(':');i+=1
        if v.strip():out[k]=scalar(v)
        elif i<len(lines) and lines[i][0]>indent or (i<len(lines) and lines[i][0]==indent and lines[i][1].startswith('- ')):out[k],i=block(lines,i,lines[i][0])
        else:out[k]=None
    return out,i
def documents(text):
    for doc in text.split('\n---\n'):
        lines=[(len(l)-len(l.lstrip()),l.strip()) for l in doc.split('\n') if l.strip()]
        yield block(lines,0,0)[0]
flags=[a for a in args if a.startswith('--')];rest=[a for a in args if not a.startswith('--')]
verb=rest[0] if rest else ''
if c.get('down'):fail('Unable to connect to the server')
if verb=='cluster-info':print('Kubernetes control plane is running');save();sys.exit(0)
objects=c.setdefault('objects',{})
if verb=='get':
    kind=KIND[rest[1]]
    if kind in c.get('forbidden',[]):fail('Error from server (Forbidden): cannot get '+kind)
    if len(rest)>2:
        o=objects.get(key(kind,rest[2]))
        if o is None:
            if '--ignore-not-found' in flags:save();sys.exit(0)
            fail('Error from server (NotFound): %s "%s" not found'%(rest[1],rest[2]))
        if output=='name':print(kind+'/'+rest[2])
        elif output and output.startswith('jsonpath='):sys.stdout.write(path(o,output.split('=',1)[1]))
        else:print(rest[2])
        save();sys.exit(0)
    items=[o for k,o in objects.items() if k.startswith(kind+'/') and (kind not in NAMESPACED or k.startswith(kind+'/'+(ns or 'default')+'/'))]
    if kind=='pod':
        for o in items:print(o['metadata']['name']+'='+''.join((v.get('persistentVolumeClaim') or {}).get('claimName','')+',' for v in o['spec'].get('volumes',[])))
    elif kind=='volumeattachment':
        for o in items:print(o['spec']['source']['persistentVolumeName'])
    elif output=='name':
        for o in items:print(kind+'/'+o['metadata']['name'])
    save();sys.exit(0)
if verb=='delete':
    kind=KIND[rest[1]];k=key(kind,rest[2])
    if k not in objects:
        if '--ignore-not-found' in flags:save();sys.exit(0)
        fail('Error from server (NotFound)')
    if k in c.get('stuck',[]):objects[k].setdefault('metadata',{})['deletionTimestamp']='2026-01-01T00:00:00Z';fail('error: timed out waiting for the condition')
    del objects[k];print(rest[1]+' "'+rest[2]+'" deleted');save();sys.exit(0)
if verb=='apply':
    text=sys.stdin.read();parsed=list(documents(text))
    try:
        import yaml
        assert parsed==list(yaml.safe_load_all(text)),'the test parser and PyYAML disagree'
    except ImportError:pass
    for o in parsed:
        kind=KIND[o['kind'].lower()];name=o['metadata']['name']
        global_ns=o['metadata'].get('namespace') or ns or 'default'
        k=kind+'/'+(global_ns+'/' if kind in NAMESPACED else '')+name
        if kind=='pvc':
            pv=objects.get('pv/'+o['spec'].get('volumeName',''))
            ref=(pv or {}).get('spec',{}).get('claimRef',{})
            o['status']={'phase':'Bound' if pv and ref.get('name')==name and ref.get('namespace')==global_ns and not c.get('neverBinds') else 'Pending'}
        if kind=='volumesnapshot':o['status']={'readyToUse':not c.get('snapshotNeverReady')}
        if kind=='pod':o['status']={'ready':True}
        objects[k]=o;print(o['kind'].lower()+'/'+name+' created')
    save();sys.exit(0)
if verb=='wait':
    cond=[a for a in flags if a.startswith('--for=')][0][6:];kind,name=rest[1].split('/');o=objects.get(key(KIND[kind],name))
    if o is None:fail('Error from server (NotFound)')
    if cond=='condition=Ready':ok=o.get('status',{}).get('ready')
    else:
        m=re.match(r"jsonpath='?(\{[^}]*\})'?=(.*)",cond);ok=path(o,m.group(1))==m.group(2)
    if not ok:fail('error: timed out waiting for the condition on '+rest[1])
    print(rest[1]+' condition met');save();sys.exit(0)
if verb=='exec':print('total 8\n-rw-rw-r-- 1 1000 1000 4 first.txt');save();sys.exit(0)
fail('fake kubectl: unsupported: '+' '.join(args))
'''
INVENTORY={'kind':'List','items':[
 {'apiVersion':'v1','kind':'Namespace','metadata':{'name':'shop'}},
 {'apiVersion':'apps/v1','kind':'Deployment','metadata':{'name':'web','namespace':'shop'},'spec':{'replicas':1,'selector':{'matchLabels':{'app':'web'}},'template':{'metadata':{'labels':{'app':'web'}},'spec':{'containers':[{'name':'c','image':'r/web:1'}],'volumes':[{'name':'d','persistentVolumeClaim':{'claimName':'data'}}]}}}},
 {'apiVersion':'v1','kind':'PersistentVolumeClaim','metadata':{'name':'data','namespace':'shop'},'spec':{'accessModes':['ReadWriteOnce'],'storageClassName':'vsan','volumeName':'pvc-1111','resources':{'requests':{'storage':'5Gi'}}}},
 {'apiVersion':'v1','kind':'PersistentVolume','metadata':{'name':'pvc-1111'},'spec':{'capacity':{'storage':'5Gi'},'accessModes':['ReadWriteOnce'],'persistentVolumeReclaimPolicy':'Delete','claimRef':{'namespace':'shop','name':'data'},'csi':{'driver':'csi.vsphere.vmware.com','fsType':'ext4','volumeHandle':'aaaa1111-bbbb2222'}}},
]}
FCD='6f1e2d3c-0000-4000-8000-123456789abc'

def fresh():
    src_pv=INVENTORY['items'][3];src_pvc=dict(INVENTORY['items'][2],status={'phase':'Bound'})
    return {
     'src':{'objects':{'pvc/shop/data':src_pvc,'pv/pvc-1111':src_pv,'namespace/shop':{'metadata':{'name':'shop'}},
       'pod/shop/web-1':{'metadata':{'name':'web-1'},'spec':{'volumes':[{'name':'cfg'},{'name':'d','persistentVolumeClaim':{'claimName':'data'}}]}},
       'pod/shop/other':{'metadata':{'name':'other'},'spec':{'volumes':[{'name':'x','persistentVolumeClaim':{'claimName':'data-2'}}]}},
       'volumeattachment/a1':{'metadata':{'name':'a1'},'spec':{'source':{'persistentVolumeName':'pvc-1111'}}}}},
     'dst':{'objects':{'namespace/shop':{'metadata':{'name':'shop'}}}},
     'sup':{'objects':{'pvc/tenant-a/aaaa1111-bbbb2222':{'metadata':{'name':'aaaa1111-bbbb2222'},'spec':{'volumeName':'pvc-sup-9'},'status':{'phase':'Bound'}},
       'pv/pvc-sup-9':{'metadata':{'name':'pvc-sup-9'},'spec':{'csi':{'volumeHandle':FCD}}},
       'volumesnapshotclass/volumesnapshotclass-delete':{'metadata':{'name':'volumesnapshotclass-delete'}},
       'cluster/tenant-a/source':{'metadata':{'name':'source'}},'cluster/tenant-a/target':{'metadata':{'name':'target'}}}},
    }

class World:
    def __init__(self,options=None):
        self.dir=Path(tempfile.mkdtemp(prefix='adoption-'));(self.dir/'bin').mkdir()
        k=self.dir/'bin'/'kubectl';k.write_text(FAKE_KUBECTL);k.chmod(k.stat().st_mode|stat.S_IEXEC)
        self.state=self.dir/'state.json';self.save(fresh())
        opts={'sourceContext':'src','targetContext':'dst','supervisorContext':'sup','supervisorNamespace':'tenant-a'}
        opts.update(options or {})
        out=subprocess.run(['node','-e','const A=require(process.argv[1]);const r=A.runbook(JSON.parse(process.argv[2]),"shop/PersistentVolumeClaim/data",JSON.parse(process.argv[3]));if(!r.ok)throw Error(r.reasons.join(" "));process.stdout.write(JSON.stringify(r))',
            str(ROOT/'dist'/'adoption.js'),json.dumps(INVENTORY),json.dumps(opts)],capture_output=True,text=True,check=True)
        self.book=json.loads(out.stdout);self.script=self.dir/self.book['filename'];self.script.write_text(self.book['script'])
    def load(self):return json.loads(self.state.read_text())
    def save(self,s):self.state.write_text(json.dumps(s))
    def change(self,fn):s=self.load();fn(s);self.save(s)
    def run(self,stage,answer='',env=None):
        e=dict(os.environ,PATH=str(self.dir/'bin')+os.pathsep+os.environ['PATH'],FAKE_STATE=str(self.state));e.update(env or {})
        return subprocess.run(['bash',str(self.script),stage],input=answer,capture_output=True,text=True,cwd=self.dir,env=e)
    def calls(self):return self.load().get('calls',[])
    def has(self,ctx,key):return key in self.load()[ctx]['objects']
    def stop_app(self):
        def f(s):
            del s['src']['objects']['pod/shop/web-1'];del s['src']['objects']['volumeattachment/a1']
        self.change(f)

def ok(r,text=None):
    assert r.returncode==0,(r.stdout,r.stderr)
    if text:assert text in r.stdout,(text,r.stdout)
def stopped(r,text):
    assert r.returncode==1,(r.stdout,r.stderr)
    assert 'STOP:' in r.stderr and text in r.stderr,(text,r.stderr)
def writes(w):return [c for c in w.calls() if c.split(': ',1)[1].split()[0] in('apply','delete')]

# The whole procedure, in order.
w=World()
assert w.run('nonsense').returncode==2
r=w.run('discover');ok(r,'Nothing was changed')
for needle in('shop/data','pvc-1111','5Gi','tenant-a/aaaa1111-bbbb2222','pvc-sup-9',FCD,'cluster/source','cluster/target'):assert needle in r.stdout,(needle,r.stdout)
assert writes(w)==[],writes(w)
assert (w.dir/'adopt-shop-data.state').read_text()=='SUP_PV=pvc-sup-9\nFCD=%s\nSIZE=5Gi\n'%FCD

# The application still runs: no snapshot, no deletion.
stopped(w.run('snapshot'),'Pods still use claim shop/data on the source: web-1')
w.change(lambda s:s['src']['objects'].pop('pod/shop/web-1'))
stopped(w.run('snapshot'),'still attached to a node')
stopped(w.run('remove-source','shop/data\n'),'still attached')
assert writes(w)==[],writes(w)
w.change(lambda s:s['src']['objects'].pop('volumeattachment/a1'))

# No snapshot yet: the source is not touched.
stopped(w.run('remove-source','shop/data\n'),'Run the snapshot stage first')
assert w.has('src','pvc/shop/data')
ok(w.run('snapshot'),'is ready')
snap=w.load()['sup']['objects']['volumesnapshot/tenant-a/aaaa1111-bbbb2222-studio-adopt']
assert snap['spec']=={'volumeSnapshotClassName':'volumesnapshotclass-delete','source':{'persistentVolumeClaimName':'aaaa1111-bbbb2222'}},snap

# Adopting before the source is removed is refused; so is a wrong or empty confirmation.
stopped(w.run('adopt'),'The source still has claim shop/data')
stopped(w.run('remove-source','data\n'),'Not confirmed')
stopped(w.run('remove-source',''),'Not confirmed')
assert w.has('src','pvc/shop/data') and w.has('src','pv/pvc-1111')
ok(w.run('remove-source','shop/data\n'),'still Bound to disk '+FCD)
assert not w.has('src','pvc/shop/data') and not w.has('src','pv/pvc-1111')
assert w.has('sup','pvc/tenant-a/aaaa1111-bbbb2222') and w.has('sup','pv/pvc-sup-9')
assert all(c.startswith('src: ') for c in writes(w) if ' delete ' in c),writes(w)

ok(w.run('adopt'),'is Bound on the target')
t=w.load()['dst']['objects']
pv,pvc=t['pv/studio-adopted-shop-data'],t['pvc/shop/data']
assert pv['spec']['csi']=={'driver':'csi.vsphere.vmware.com','fsType':'ext4','volumeHandle':'aaaa1111-bbbb2222','volumeAttributes':{'type':'vSphere CNS Block Volume'}},pv
assert pv['spec']['persistentVolumeReclaimPolicy']=='Retain' and pv['spec']['storageClassName']=='' and pv['spec']['capacity']=={'storage':'5Gi'}
assert pv['spec']['claimRef']=={'namespace':'shop','name':'data'} and pv['spec']['accessModes']==['ReadWriteOnce']
assert pvc['spec']['volumeName']=='studio-adopted-shop-data' and pvc['spec']['storageClassName']=='' and pvc['spec']['resources']=={'requests':{'storage':'5Gi'}}
assert pvc['metadata']['annotations']=={'migration-studio.openai/adopted-from':'shop/data'}
stopped(w.run('adopt'),'The target already has claim')

ok(w.run('verify'),'first.txt')
reader=w.load()['dst']['objects']['pod/shop/studio-adoption-reader']
assert reader['spec']['securityContext']['runAsUser']==1000 and reader['spec']['securityContext']['runAsNonRoot'] is True
assert reader['spec']['volumes'][0]['persistentVolumeClaim']=={'claimName':'data','readOnly':True} and reader['spec']['containers'][0]['volumeMounts'][0]['readOnly'] is True
ok(w.run('cleanup'));assert not w.has('dst','pod/shop/studio-adoption-reader')
stopped(w.run('release-snapshot','no\n'),'Not confirmed')
ok(w.run('release-snapshot','shop/data\n'),'snapshot is deleted')
assert not w.has('sup','volumesnapshot/tenant-a/aaaa1111-bbbb2222-studio-adopt')
# Nothing on the Supervisor was deleted except the snapshot, and nothing on the target except the reader Pod.
deleted=[c for c in writes(w) if ' delete ' in c]
assert sorted(deleted)==sorted(['src: delete pvc data --wait=true --timeout=5m','src: delete pv pvc-1111 --ignore-not-found --wait=true --timeout=5m',
  'dst: delete pod studio-adoption-reader --ignore-not-found --timeout=5m','sup: delete volumesnapshot aaaa1111-bbbb2222-studio-adopt --timeout=5m']),deleted

# Rollback: after the source is removed, the volume goes back to the source, never while the target holds it.
w=World();w.stop_app();ok(w.run('discover'));ok(w.run('snapshot'));ok(w.run('remove-source','shop/data\n'));ok(w.run('adopt'))
stopped(w.run('restore-source'),'The target still has claim shop/data')
w.change(lambda s:(s['dst']['objects'].pop('pvc/shop/data'),s['dst']['objects'].pop('pv/studio-adopted-shop-data')))
ok(w.run('restore-source'),'back on the source')
back=w.load()['src']['objects']
assert back['pv/studio-restored-shop-data']['spec']['csi']['volumeHandle']=='aaaa1111-bbbb2222' and back['pvc/shop/data']['spec']['volumeName']=='studio-restored-shop-data'
stopped(w.run('restore-source'),'already has claim')
# After the rollback the original volume is gone, so the snapshot may go too.
ok(w.run('release-snapshot','shop/data\n'),'snapshot is deleted')
# Stopping before anything was removed: the claim is intact, the snapshot may go, and nothing on the source was deleted.
w=World();w.stop_app();ok(w.run('discover'));ok(w.run('snapshot'))
ok(w.run('release-snapshot','shop/data\n'),'snapshot is deleted')
assert w.has('src','pvc/shop/data') and w.has('src','pv/pvc-1111') and [c for c in writes(w) if c.startswith('src: ')]==[]

# The clusters are not as the inventory says, or not in one Supervisor namespace: discover stops and changes nothing.
w=World();w.change(lambda s:s['src']['objects']['pvc/shop/data']['spec'].update(volumeName='pvc-other'))
stopped(w.run('discover'),"bound to 'pvc-other', not pvc-1111")
w=World();w.change(lambda s:s['src']['objects']['pv/pvc-1111']['spec']['csi'].update(volumeHandle='zzzz'))
stopped(w.run('discover'),"points at 'zzzz'")
w=World({'supervisorNamespace':'tenant-b'})
stopped(w.run('discover'),'not in the same Supervisor namespace')
w=World();w.change(lambda s:s['dst']['objects'].update({'pvc/shop/data':{'metadata':{'name':'data'}}}))
stopped(w.run('discover'),'The target already has claim shop/data')
w=World();w.change(lambda s:s['dst']['objects'].pop('namespace/shop'))
stopped(w.run('discover'),'Namespace shop does not exist on the target')
w=World();w.change(lambda s:s['sup']['objects'].pop('volumesnapshotclass/volumesnapshotclass-delete'))
stopped(w.run('discover'),'Snapshot class volumesnapshotclass-delete was not found')
w=World();w.change(lambda s:s['sup'].update(forbidden=['pv']))
stopped(w.run('discover'),'needs to read PersistentVolumes on the Supervisor')
w=World();w.change(lambda s:s['dst'].update(down=True))
stopped(w.run('discover'),'The target cluster does not answer')
for x in (w,):assert writes(x)==[] and not (x.dir/'adopt-shop-data.state').exists()

# Settings are required, and stages need discover first.
w=World({'supervisorContext':'','supervisorNamespace':''})
stopped(w.run('discover'),'Set SUP_CONTEXT')
ok(w.run('discover',env={'SUP_CONTEXT':'sup','SUP_NS':'tenant-a'}))
w=World();w.stop_app()
stopped(w.run('snapshot'),'Run the discover stage first')
stopped(w.run('discover',env={'READER_UID':'0'}),'must not be 0')
stopped(w.run('discover',env={'DST_CONTEXT':'src'}),'Source and target contexts are the same')

# A query that fails is never read as "not there": the target check stops the deletion.
w=World();w.stop_app();ok(w.run('discover'));ok(w.run('snapshot'))
w.change(lambda s:s['dst'].update(down=True))
stopped(w.run('remove-source','shop/data\n'),'Could not query')
assert w.has('src','pvc/shop/data')

# The disk or the Supervisor claim changed after discover, the snapshot is not ready, or a deletion hangs: stop, strip nothing.
w=World();w.stop_app();ok(w.run('discover'))
w.change(lambda s:s['sup'].update(snapshotNeverReady=True))
stopped(w.run('snapshot'),'did not become ready')
stopped(w.run('remove-source','shop/data\n'),'is not ready')
w=World();w.stop_app();ok(w.run('discover'));ok(w.run('snapshot'))
w.change(lambda s:s['sup']['objects']['pv/pvc-sup-9']['spec']['csi'].update(volumeHandle='11111111-0000-4000-8000-000000000000'))
stopped(w.run('remove-source','shop/data\n'),'as first recorded')
assert w.has('src','pvc/shop/data')
w=World();w.stop_app();ok(w.run('discover'));ok(w.run('snapshot'))
w.change(lambda s:s['sup']['objects']['pvc/tenant-a/aaaa1111-bbbb2222']['metadata'].update(deletionTimestamp='2026-01-01T00:00:00Z'))
stopped(w.run('remove-source','shop/data\n'),'is being deleted')
w=World();w.stop_app();ok(w.run('discover'));ok(w.run('snapshot'))
w.change(lambda s:s['src'].update(stuck=['pv/pvc-1111']))
r=w.run('remove-source','shop/data\n');stopped(r,'Do not remove finalizers and do not delete the snapshot')
stopped(w.run('adopt'),'still has PersistentVolume pvc-1111')
stopped(w.run('release-snapshot','shop/data\n'),'still being deleted')
assert w.has('sup','volumesnapshot/tenant-a/aaaa1111-bbbb2222-studio-adopt')
assert not any('patch' in c or 'finalizer' in c for c in w.calls())
w=World();w.stop_app();ok(w.run('discover'));ok(w.run('snapshot'));ok(w.run('remove-source','shop/data\n'))
w.change(lambda s:s['dst'].update(neverBinds=True))
stopped(w.run('adopt'),'did not become Bound')

# The script never patches, labels, scales or edits anything, on any cluster.
verbs={c.split(': ',1)[1].split()[0] for x in [w] for c in x.calls()}
assert verbs<={'get','apply','delete','wait','exec','cluster-info'},verbs
print('adoption script ok')
