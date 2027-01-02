#!/usr/bin/env python3
"""cutover-runner.py against a fake kubectl that behaves like two clusters with Velero (no cluster needed)."""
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
if args[0]=='get':
    kind=args[1].split('.')[0];rest=args[2:];names=[a for i,a in enumerate(rest) if a not in('-n','-o','json') and (i==0 or rest[i-1] not in('-n','-o'))]
    if kind in c.get('forbidden',[]):save();sys.stderr.write('Error from server (Forbidden): no');sys.exit(1)
    if kind in c.get('missingKinds',[]):save();sys.stderr.write("error: the server doesn't have a resource type \"x\"");sys.exit(1)
    store=c.setdefault(kind,{})
    if names:out(store.get((ns+'/' if ns else '')+names[0]))
    out({'items':[o for k,o in store.items() if not ns or k.startswith(ns+'/')]})
if args[0]=='create':
    o=json.load(sys.stdin);kind=o['kind'];name=o['metadata']['name'];n=o['metadata']['namespace']
    if c.get('nocreate')==kind:save();sys.stderr.write('Error from server (Forbidden): no');sys.exit(1)
    key={'Backup':'backups','Restore':'restores'}[kind]
    c.setdefault(key,{})[n+'/'+name]=o;c.setdefault('created',[]).append(kind+'/'+name)
    if kind=='Backup':
        phase=c.get('backupPhase','Completed');o['status']={'phase':phase,'errors':0 if phase=='Completed' else 3,'progress':{'itemsBackedUp':42}}
        if state.get('sync',True):state['dst'].setdefault('backups',{})[state['dst'].get('veleroNs','velero')+'/'+name]=o
    if kind=='Restore':
        phase=c.get('restorePhase','Completed');o['status']={'phase':phase,'errors':0 if phase=='Completed' else 2,'warnings':1}
        # What Velero would restore: the source's workloads and Services of the included namespaces, labelled with the restore.
        for res in ('deployments','statefulsets','daemonsets','cronjobs','services'):
            for k,obj in state['src'].get(res,{}).items():
                if k.split('/')[0] not in o['spec']['includedNamespaces'] or k in c.get(res,{}) or k.split('/')[1] in c.get('lose',[]):continue
                new=json.loads(json.dumps(obj));new['metadata'].setdefault('labels',{})['velero.io/restore-name']=name
                if res in('deployments','statefulsets'):new['status']={'readyReplicas':0 if c.get('notReady') else new['spec'].get('replicas',1)}
                if res=='services' and new['spec'].get('type')=='LoadBalancer':new['status']={'loadBalancer':{'ingress':[] if c.get('noAddress') else [{'ip':'192.0.2.50'}]}}
                c.setdefault(res,{})[k]=new
    out(o)
save();sys.stderr.write('unsupported '+' '.join(args));sys.exit(2)
'''
def bsl(name,prefix,mode=None,default=False):
    return {'metadata':{'name':name},'spec':{'provider':'aws','objectStorage':{'bucket':'b','prefix':prefix},'config':{'s3Url':'https://s3','region':'r'},**({'accessMode':mode} if mode else {}),'default':default},'status':{'phase':'Available'}}
def workload(ns,name,replicas=2):return {'metadata':{'namespace':ns,'name':name,'labels':{'app':name}},'spec':{'replicas':replicas}}
def pod(ns,name,phase='Running'):return {'metadata':{'namespace':ns,'name':name},'status':{'phase':phase}}
def claim(ns,name,phase='Bound'):return {'metadata':{'namespace':ns,'name':name},'status':{'phase':phase}}
def velero():return {'deployment':{'velero/velero':{'status':{'readyReplicas':1}}},'daemonset':{'velero/node-agent':{'status':{'numberReady':3}}}}
def fresh():
    return {
     'src':{**velero(),'namespace':{'kube-system':{'metadata':{'uid':'uid-src'}},'shop':{'metadata':{'name':'shop'}}},
       'backupstoragelocations':{'velero/main':bsl('main','src/',default=True)},
       'deployments':{'shop/web':workload('shop','web',3),'shop/worker':workload('shop','worker',1)},'statefulsets':{'shop/db':workload('shop','db',1)},
       'services':{'shop/web':{'metadata':{'namespace':'shop','name':'web'},'spec':{'type':'LoadBalancer','ports':[{'port':443}]}},'shop/db':{'metadata':{'namespace':'shop','name':'db'},'spec':{'type':'ClusterIP','ports':[{'port':5432}]}}},
       'pods':{'shop/web-1':pod('shop','web-1'),'shop/db-0':pod('shop','db-0'),'shop/migrate-xyz':pod('shop','migrate-xyz','Succeeded')}},
     'dst':{**velero(),'namespace':{'kube-system':{'metadata':{'uid':'uid-dst'}},'shop':{'metadata':{'name':'shop'}}},
       'backupstoragelocations':{'velero/studio-source':bsl('studio-source','src/','ReadOnly')},'pvc':{'shop/data':claim('shop','data')}},
    }
def request(**over):
    r={'kind':'CutoverRequest','cutoverId':'c-1','name':'studio-cut-abc','attempt':1,'timeoutSeconds':30,'syncSeconds':6,
       'source':{'context':'src','clusterUid':'uid-src','veleroNamespace':'velero'},'target':{'context':'dst','clusterUid':'uid-dst','veleroNamespace':'velero'},
       'namespaces':['shop'],'workloads':[{'namespace':'shop','kind':'Deployment','name':'web'},{'namespace':'shop','kind':'Deployment','name':'worker'},{'namespace':'shop','kind':'StatefulSet','name':'db'}],'claims':[{'namespace':'shop','name':'data'}]}
    r.update(over);return r

class World:
    def __init__(self):
        self.dir=Path(tempfile.mkdtemp(prefix='cutover-'));(self.dir/'bin').mkdir()
        k=self.dir/'bin'/'kubectl';k.write_text(FAKE_KUBECTL);k.chmod(k.stat().st_mode|stat.S_IEXEC)
        self.state=self.dir/'state.json';self.save(fresh());self.n=0
    def load(self):return json.loads(self.state.read_text())
    def save(self,s):self.state.write_text(json.dumps(s))
    def change(self,fn):s=self.load();fn(s);self.save(s)
    def run(self,command,req=None):
        self.n+=1;rq=self.dir/('request-%d.json'%self.n);out=self.dir/('receipt-%d.json'%self.n);rq.write_text(json.dumps(req if req is not None else request()))
        e=dict(os.environ,PATH=str(self.dir/'bin')+os.pathsep+os.environ['PATH'],FAKE_STATE=str(self.state))
        p=subprocess.run([sys.executable,'-B',str(ROOT/'dist'/'cutover-runner.py'),command,'--request',str(rq),'--out',str(out),'--progress',str(self.dir/'progress.txt')],capture_output=True,text=True,env=e,timeout=120)
        receipt=json.loads(out.read_text());assert (p.returncode==0)==(receipt['status']=='Passed'),(p.returncode,receipt,p.stderr)
        return receipt
    def created(self,ctx):return self.load()[ctx].get('created',[])
    def stop_app(self):self.change(lambda s:[s['src']['pods'].pop(k) for k in ('shop/web-1','shop/db-0')])
def refused(r,text,status='Refused'):assert r['status']==status and text in r.get('reason',''),r
def passed(r):assert r['status']=='Passed',r

# ---- the whole sequence
w=World()
r=w.run('capture');passed(r)
assert r['backup']=='studio-cut-abc-objects' and r['items']==42 and r['sourceLocation']=='main' and r['targetLocation']=='studio-source'
assert sorted((c['kind'],c['name'],c['replicas']) for c in r['replicas'])==[('Deployment','web',3),('Deployment','worker',1),('StatefulSet','db',1)]
b=w.load()['src']['backups']['velero/studio-cut-abc-objects']
assert b['spec']['includedNamespaces']==['shop'] and b['spec']['includeClusterResources'] is False and b['spec']['storageLocation']=='main'
assert b['spec']['snapshotVolumes'] is False and b['spec']['snapshotMoveData'] is False and b['spec']['defaultVolumesToFsBackup'] is False,'no volume data in the objects backup'
for res in ('persistentvolumeclaims','persistentvolumes','pods','replicasets.apps','jobs.batch','events'):assert res in b['spec']['excludedResources'],res
# What a mesh issues per cluster (Istio's root certificate and revocation list) is left on the source.
assert b['spec']['labelSelector']=={'matchExpressions':[{'key':'istio.io/config','operator':'NotIn','values':['true']}]}
assert 'includedResources' not in b['spec'] and b['metadata']['labels']=={'vks-migration-studio.io/cutover':'c-1'}
assert w.created('src')==['Backup/studio-cut-abc-objects'] and w.created('dst')==[]
refused(w.run('capture'),'already exists on the source')

# The application still runs: frozen says which Pods; finished Pods do not count.
r=w.run('frozen');refused(r,'2 Pods still run on the source: shop/db-0, shop/web-1');assert r['runningCount']==2
w.stop_app();r=w.run('frozen');passed(r);assert r['running']==[]

r=w.run('bringup');passed(r);assert r['restore']=='studio-cut-abc-up-1' and r['restoreWarnings']==1
rs=w.load()['dst']['restores']['velero/studio-cut-abc-up-1']
assert rs['spec']=={'backupName':'studio-cut-abc-objects','includedNamespaces':['shop'],'excludedResources':b['spec']['excludedResources'],'includeClusterResources':False,'restorePVs':False,'existingResourcePolicy':'none'}
assert w.created('dst')==['Restore/studio-cut-abc-up-1']

r=w.run('check');passed(r)
assert sorted((x['kind'],x['name'],x['desired'],x['ready'],x['expected']) for x in r['workloads'])==[('Deployment','web',3,3,True),('Deployment','worker',1,1,True),('StatefulSet','db',1,1,True)]
assert r['addresses']==[{'namespace':'shop','kind':'Service','name':'web','hosts':[],'addresses':['192.0.2.50'],'ports':[443]}] and r['targetClaims']==[{'namespace':'shop','name':'data','phase':'Bound'}]
# Nothing but one Backup on the source and one Restore on the target was ever written, and nothing deleted, patched or scaled.
verbs={c.split()[1] for c in w.load()['calls']};assert verbs=={'get','create'},verbs
assert [c for c in w.load()['calls'] if ' create' in c]==['src create -f -','dst create -f -']
# The runner never asks for a Secret or ConfigMap.
assert not any('secret' in c.lower() or 'configmap' in c.lower() for c in w.load()['calls'])

# A second attempt after a partial restore: what the first one brought up is ours, the rest is restored.
w=World();passed(w.run('capture'));w.stop_app()
w.change(lambda s:s['dst'].update(restorePhase='PartiallyFailed',lose=['db']))
r=w.run('bringup');refused(r,'ended as PartiallyFailed (2 errors)','Failed');assert r['restore']=='studio-cut-abc-up-1'
refused(w.run('check'),'not on the target: shop/StatefulSet/db')
refused(w.run('bringup'),'restore studio-cut-abc-up-1 already exists')
w.change(lambda s:(s['dst'].pop('restorePhase'),s['dst'].pop('lose')))
r=w.run('bringup',request(attempt=2));passed(r);assert r['restore']=='studio-cut-abc-up-2'
passed(w.run('check',request(attempt=2)))

# ---- capture refuses
w=World();w.change(lambda s:[o['spec'].update(replicas=0) for res in ('deployments','statefulsets') for o in s['src'][res].values()])
refused(w.run('capture'),'is scaled to zero. Capture the objects while the application runs');assert w.created('src')==[]
w=World();w.change(lambda s:s['src']['deployments']['shop/worker']['spec'].update(replicas=0))
r=w.run('capture');passed(r);assert 'scaled to zero now, and will be restored so: shop/Deployment/worker' in r['checks'][-1]['detail']
w=World();w.change(lambda s:s['src']['statefulsets'].pop('shop/db'))
refused(w.run('capture'),'not on the source any more: shop/StatefulSet/db')
w=World();w.change(lambda s:s['dst']['backupstoragelocations'].clear())
refused(w.run('capture'),'The target has no backup location for the source');assert w.created('src')==[]
w=World();w.change(lambda s:s['src'].update(backupPhase='PartiallyFailed'))
refused(w.run('capture'),'objects backup ended as PartiallyFailed (3 errors)','Failed')
w=World();w.change(lambda s:s['src'].update(nocreate='Backup'))
refused(w.run('capture'),'could not be created on the source')
w=World();w.change(lambda s:s['src'].update(forbidden=['deployments']))
refused(w.run('capture'),'not allowed to read Deployments in shop. Bring its permissions up to date with: scripts/velero-kubeconfig.sh <context> source|target --refresh')
w=World();refused(w.run('capture',request(source={'context':'src','clusterUid':'other','veleroNamespace':'velero'})),'reaches a different cluster')
w=World();refused(w.run('capture',request(namespaces=['ghost'],workloads=[],claims=[])),'Namespace ghost does not exist on the source')

# ---- bring-up refuses
w=World();passed(w.run('capture'))
w.change(lambda s:s['dst']['pvc'].clear())
refused(w.run('bringup'),'claims are not on the target yet: shop/data. Move the data first');assert w.created('dst')==[]
w=World();passed(w.run('capture'))
w.change(lambda s:s['dst'].update(deployments={'shop/web':{'metadata':{'namespace':'shop','name':'web','labels':{'migration-studio.openai/pilot':'p1'}},'spec':{'replicas':1}}}))
refused(w.run('bringup'),'already exist on the target and were not brought up by this cutover: shop/Deployment/web');assert w.created('dst')==[]
w=World();w.change(lambda s:s.update(sync=False));passed(w.run('capture'))
refused(w.run('bringup'),'The target does not see the objects backup studio-cut-abc-objects');assert w.created('dst')==[]
w=World();passed(w.run('capture'));w.change(lambda s:s['dst'].update(nocreate='Restore'))
refused(w.run('bringup'),'could not be created on the target')

# ---- check: not ready, no address, an unbound claim; Contour missing is not a failure, a stateless group needs no claim
w=World();passed(w.run('capture'));w.change(lambda s:s['dst'].update(notReady=True));passed(w.run('bringup'))
r=w.run('check');refused(r,'Not ready yet on the target');assert 'shop/Deployment/web (0 of 3 ready)' in r['waiting']
w=World();passed(w.run('capture'));w.change(lambda s:s['dst'].update(noAddress=True));passed(w.run('bringup'))
refused(w.run('check'),'shop/Service/web (no load balancer address yet)')
w=World();passed(w.run('capture'));passed(w.run('bringup'));w.change(lambda s:s['dst']['pvc']['shop/data']['status'].update(phase='Pending'))
refused(w.run('check'),'shop/claim data (Pending)')
w=World();passed(w.run('capture'));passed(w.run('bringup'));w.change(lambda s:s['dst'].update(missingKinds=['httpproxies']))
passed(w.run('check'))
w=World();passed(w.run('capture'));passed(w.run('bringup'))
w.change(lambda s:s['dst'].update(httpproxies={'shop/web':{'metadata':{'namespace':'shop','name':'web'},'spec':{'virtualhost':{'fqdn':'shop.example.com'}},'status':{'loadBalancer':{'ingress':[{'ip':'192.0.2.9'}]}}}},ingresses={'shop/api':{'metadata':{'namespace':'shop','name':'api'},'spec':{'rules':[{'host':'api.example.com'}]},'status':{}}}))
r=w.run('check');passed(r)
assert {'namespace':'shop','kind':'HTTPProxy','name':'web','hosts':['shop.example.com'],'addresses':['192.0.2.9'],'ports':[]} in r['addresses'] and {'namespace':'shop','kind':'Ingress','name':'api','hosts':['api.example.com'],'addresses':[],'ports':[]} in r['addresses']
w=World();w.change(lambda s:s['dst']['pvc'].clear());passed(w.run('capture',request(claims=[])));passed(w.run('bringup',request(claims=[])));passed(w.run('check',request(claims=[])))

# ---- requests that are not valid are refused before any cluster is asked
w=World()
for bad in ({'kind':'Other'},request(name='Bad Name'),request(namespaces=[]),request(namespaces=['shop','--all']),request(workloads=[{'namespace':'other','kind':'Deployment','name':'web'}]),request(workloads=[{'namespace':'shop','kind':'Pod','name':'x'}]),
            request(claims=[{'namespace':'shop','name':'a b'}]),request(attempt=0),request(target={'context':'dst','clusterUid':'uid-src'}),request(source={'context':'-x','clusterUid':'u'})):
    for command in ('capture','frozen','bringup','check'):assert w.run(command,bad)['status']=='Refused'
assert 'calls' not in w.load()
import importlib.util
spec=importlib.util.spec_from_file_location('cutover_runner',str(ROOT/'dist'/'cutover-runner.py'));M=importlib.util.module_from_spec(spec);spec.loader.exec_module(M)
# A Service that is only there to be scraped is marked, so the views can keep it apart from where traffic goes.
svc=lambda name,ports:{'metadata':{'name':name},'spec':{'ports':ports}}
assert M.monitoring(svc('altinity-clickhouse-operator-metrics',[{'port':8888},{'port':9999}]))
assert M.monitoring(svc('web',[{'name':'http-metrics','port':9090}]))
assert not M.monitoring(svc('web',[{'name':'http','port':80},{'name':'metrics','port':9090}])) and not M.monitoring(svc('clickhouse-clickhouse',[{'port':8123}])) and not M.monitoring(svc('x',[]))
# A group that is only part of its namespace: other Pods may run, its own may not, nor any that mounts its claims.
part=dict(partial=True,workloads=[{'namespace':'shop','kind':'Deployment','name':'web'},{'namespace':'shop','kind':'CronJob','name':'nightly'}])
def prepared(s):
    s['src']['deployments']['shop/web']['spec']['selector']={'matchLabels':{'app':'web'}}
    s['src']['pods']={'shop/web-1':{**pod('shop','web-1')},'shop/db-0':pod('shop','db-0')}
    s['src']['pods']['shop/web-1']['metadata']['labels']={'app':'web'}
w=World();w.change(prepared)
refused(w.run('frozen',request(**part)),'shop/web-1');refused(w.run('frozen'),'2 Pods still run')
def held(s):s['src']['pods'].pop('shop/web-1');s['src']['pvc']={'shop/data':{'metadata':{'namespace':'shop','name':'data','uid':'u-1'}}}
w.change(held);r=w.run('frozen',request(**part));passed(r);assert r['sourceClaims']==[{'namespace':'shop','name':'data','uid':'u-1'}],r
refused(w.run('frozen'),'shop/db-0')
def mounting(s):s['src']['pods']['shop/other-1']={**pod('shop','other-1'),'spec':{'volumes':[{'persistentVolumeClaim':{'claimName':'data'}}]}}
w.change(mounting);refused(w.run('frozen',request(**part)),'shop/other-1')
def cron(s):s['src']['pods'].pop('shop/other-1');s['src']['pods']['shop/nightly-29-x']={**pod('shop','nightly-29-x')};s['src']['pods']['shop/nightly-29-x']['metadata']['ownerReferences']=[{'kind':'Job','name':'nightly-29'}]
w.change(cron);refused(w.run('frozen',request(**part)),'shop/nightly-29-x')
assert M.selects({'matchLabels':{'a':'1'},'matchExpressions':[{'key':'b','operator':'In','values':['x']}]},{'a':'1','b':'x'}) and not M.selects({'matchExpressions':[{'key':'b','operator':'NotIn','values':['x']}]},{'b':'x'})
assert not M.selects({},{'a':'1'}) and M.selects({'matchExpressions':[{'key':'b','operator':'Strange'}]},{'a':'1'})
# On the target only the group's own workloads and claims have to be ready.
def target(s):
    s['dst']['deployments']={'shop/web':{**workload('shop','web',1),'status':{'readyReplicas':1}},'shop/other':{**workload('shop','other',1),'status':{'readyReplicas':0}}}
    s['dst']['pvc']['shop/theirs']=claim('shop','theirs','Pending')
w=World();w.change(target);only=dict(partial=True,workloads=[{'namespace':'shop','kind':'Deployment','name':'web'}])
r=w.run('check',request(**only));passed(r);assert [x['name'] for x in r['workloads']]==['web'] and [c['name'] for c in r['targetClaims']]==['data'],r
refused(w.run('check',request(workloads=only['workloads'])),'Not ready yet')
# ---- a volume the copy has not let go of: the bring-up waits for it, and refuses while it is held
import datetime
def holder(name,node='node-a',ending=None,copy=True,claim_name='data'):
    return {'metadata':{'namespace':'shop','name':name,'labels':{'app.kubernetes.io/name':'pv-migrate'} if copy else {},**({'deletionTimestamp':ending} if ending else {})},
            'spec':{'nodeName':node,'volumes':[{'persistentVolumeClaim':{'claimName':claim_name}}]},'status':{'phase':'Running','containerStatuses':[{'state':{'running':{}}}]}}
long_ago=(datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(minutes=12)).strftime('%Y-%m-%dT%H:%M:%SZ')
w=World();passed(w.run('capture'));w.stop_app()
w.change(lambda s:s['dst'].setdefault('pods',{}).update({'shop/pv-migrate-x-dest-sshd':holder('pv-migrate-x-dest-sshd',ending=long_ago),'shop/other':holder('other',copy=False,claim_name='unrelated')}))
r=w.run('bringup',request(holdSeconds=1))
refused(r,'The copy Pod shop/pv-migrate-x-dest-sshd on node node-a still holds the volume data (ending for 12 min). Nothing was brought up, so the application can still be started on the source.')
assert 'Do not force-delete the Pod' in r['reason'] and 'Bring up again once it is gone.' in r['reason'],r
assert [h['pod'] for h in r['held']]==['pv-migrate-x-dest-sshd'] and w.created('dst')==[],'nothing is restored while the volume is held'
# Once it is gone, the same attempt brings the group up: a Pod that only references another claim never held it back.
w.change(lambda s:s['dst']['pods'].pop('shop/pv-migrate-x-dest-sshd'))
r=w.run('bringup',request(holdSeconds=1));passed(r);assert w.created('dst')==['Restore/studio-cut-abc-up-1']
# A copy Pod that is only slow to go is waited for, not refused.
w=World();passed(w.run('capture'));w.stop_app()
w.change(lambda s:s['dst'].setdefault('pods',{}).update({'shop/pv-migrate-y':holder('pv-migrate-y')}))
import threading,time as _t
threading.Timer(2.0,lambda:w.change(lambda s:s['dst']['pods'].pop('shop/pv-migrate-y'))).start()
t0=_t.time();r=w.run('bringup',request(holdSeconds=30));passed(r);assert _t.time()-t0>=1.5 and 'held' not in r,'it waited for the Pod to go and then restored'

# ---- the target check says what holds a volume when the application waits for it on another node
w=World();passed(w.run('capture'));w.stop_app();w.change(lambda s:s['dst'].update(notReady=True));passed(w.run('bringup'))
def stuck(s):
    s['dst'].setdefault('pods',{}).update({'shop/db-0':{'metadata':{'namespace':'shop','name':'db-0'},'spec':{'nodeName':'node-b','volumes':[{'persistentVolumeClaim':{'claimName':'data'}}]},'status':{'phase':'Pending'}},
      'shop/pv-migrate-x-dest-sshd':holder('pv-migrate-x-dest-sshd',ending=long_ago)})
w.change(stuck)
r=w.run('check');refused(r,'shop/db-0 waits for its volume: The copy Pod shop/pv-migrate-x-dest-sshd on node node-a still holds the volume data (ending for 12 min).')
assert 'Not ready yet on the target: shop/Deployment/web (0 of 3 ready)' in r['reason'] and 'look at that node' in r['reason'] and len(r['blockedBy'])==1,r
# Without such a Pod the message stays the general one.
w.change(lambda s:s['dst']['pods'].pop('shop/pv-migrate-x-dest-sshd'))
r=w.run('check');refused(r,'Check again in a moment; if it stays, look at the Pods there.');assert r['blockedBy']==[]
print('cutover runner ok')
