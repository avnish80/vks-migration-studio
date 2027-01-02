#!/usr/bin/env python3
"""data-runner.py against a fake kubectl and a fake pv-migrate (no cluster needed)."""
import copy,json,os,stat,subprocess,sys,tempfile
from pathlib import Path
ROOT=Path(__file__).parent
FAKE_KUBECTL='''#!/usr/bin/env python3
import json,os,sys,uuid
state_file=os.environ['FAKE_STATE'];state=json.load(open(state_file))
args=sys.argv[1:];ctx=[a for a in args if a.startswith('--context=')][0].split('=',1)[1]
args=[a for a in args if not a.startswith('--context=') and not a.startswith('--request-timeout')]
c=state.get(ctx)
if c is None:sys.stderr.write('error: context not found');sys.exit(1)
if c.get('forbidden'):sys.stderr.write('Error from server (Forbidden): no');sys.exit(1)
def ns():return args[args.index('-n')+1] if '-n' in args else None
def out(o):
    if o is None:sys.stderr.write('Error from server (NotFound): not found');sys.exit(1)
    print(json.dumps(o));sys.exit(0)
if args[0]=='get':
    kind=args[1];rest=[a for i,a in enumerate(args[2:]) if a not in('-n','-o','json','-l') and args[2:][i-1] not in('-n','-o','-l')]
    name=rest[0] if rest else None
    if kind=='namespace':out(c['namespaces'].get(name))
    if kind=='pvc':out(c['pvcs'].get(ns()+'/'+name))
    if kind=='pv':out(c['pvs'].get(name))
    if kind=='job':out(c.get('jobs',{}).get(ns()+'/'+name))
    if kind=='storageclass':out(c['storageclasses'].get(name))
    if kind=='pods':out({'items':c['pods'].get(ns(),[])})
    if kind=='secrets':out({'items':c['secrets'].get(ns(),[])})
if args[0]=='label':
    if c.get('nolabel'):sys.stderr.write('Error from server (Forbidden): namespaces is forbidden');sys.exit(1)
    labels=c['namespaces'][args[2]]['metadata'].setdefault('labels',{});change=args[3]
    if change.endswith('-'):labels.pop(change[:-1],None)
    else:k,v=change.split('=');labels[k]=v
    c.setdefault('labelled',[]).append(change);json.dump(state,open(state_file,'w'));print('labeled');sys.exit(0)
if args[0]=='logs':
    print('noise');print('STUDIO-VERIFY '+json.dumps(c['verify']));sys.exit(0)
if args[0]=='delete':
    c.setdefault('deleted',[]).append(args[-3] if args[-1]=='--wait=false' else args[-1]);c.get('jobs',{}).pop(ns()+'/'+[a for a in args if a.startswith('studio-verify-')][0],None)
    json.dump(state,open(state_file,'w'));sys.exit(0)
if args[0]=='create':
    o=json.load(sys.stdin)
    if o['kind']=='Job':
        if c.get('nojobs'):sys.stderr.write('Error from server (Forbidden): violates PodSecurity');sys.exit(1)
        o['status']={'failed':1} if c.get('verify')=='fail' else {'succeeded':1}
        c.setdefault('jobs',{})[o['metadata']['namespace']+'/'+o['metadata']['name']]=o;json.dump(state,open(state_file,'w'));out(o)
    sys.stdin=None
if args[0]=='create':
    o=o if 'o' in dir() else json.load(sys.stdin);o['metadata']['uid']='created-'+o['metadata']['name'];o['status']={'phase':'Pending'}
    c['pvcs'][o['metadata']['namespace']+'/'+o['metadata']['name']]=o;json.dump(state,open(state_file,'w'));out(o)
sys.stderr.write('unsupported '+' '.join(args));sys.exit(2)
'''
FAKE_MIGRATE='''#!/usr/bin/env python3
import json,os,sys
json.dump(sys.argv[1:],open(os.environ['FAKE_ARGS'],'w'))
print('copying',flush=True);act=os.environ.get('FAKE_ACT','')
if act.startswith('say:'):print(act[4:],flush=True);act=''
if act=='hang':
    import signal,time
    signal.signal(signal.SIGTERM,lambda *_:(print('cleaned up',flush=True),sys.exit(130)))
    time.sleep(60)
if act.startswith('replace:'):
    f=os.environ['FAKE_STATE'];s=json.load(open(f));ctx,key=act.split(':')[1:];s[ctx]['pvcs'][key]['metadata']['uid']='replaced';json.dump(s,open(f,'w'))
sys.exit(int(os.environ.get('FAKE_EXIT','0')))
'''
def ns(name,uid,level=None):return {'metadata':{'name':name,'uid':uid,'labels':{'pod-security.kubernetes.io/enforce':level} if level else {}},'status':{'phase':'Active'}}
def pvc(nsname,name,uid,volume,modes=('ReadWriteOnce',),labels=None,size='10Gi'):
    return {'metadata':{'namespace':nsname,'name':name,'uid':uid,'labels':labels or {}},'spec':{'volumeName':volume,'accessModes':list(modes),'resources':{'requests':{'storage':size}}},'status':{'phase':'Bound','capacity':{'storage':size}}}
def pv(name,claim_uid,size='10Gi',handle='h'):return {'metadata':{'name':name},'spec':{'capacity':{'storage':size},'claimRef':{'uid':claim_uid},'csi':{'driver':'d','volumeHandle':handle}},'status':{'phase':'Bound'}}
def pod(name,claim,phase='Running'):return {'metadata':{'name':name},'status':{'phase':phase},'spec':{'volumes':[{'persistentVolumeClaim':{'claimName':claim}}]}}
BASE={'src':{'namespaces':{'kube-system':ns('kube-system','S'),'app':ns('app','ns-s')},'pvcs':{'app/data':pvc('app','data','claim-s','pv-s')},'pvs':{'pv-s':pv('pv-s','claim-s')},'pods':{},'secrets':{},'storageclasses':{}},
      'dst':{'namespaces':{'kube-system':ns('kube-system','T'),'app':ns('app','ns-t')},'pvcs':{},'pvs':{},'pods':{},'secrets':{},'storageclasses':{'vsan':{'metadata':{'name':'vsan'}}}}}
REQUEST={'kind':'VolumeCopyRequest','phase':'seed','copyId':'0123abcd-0000-0000-0000-000000000000','operationId':'c0123abcd0000-1','strategy':'loadbalancer','createClass':'vsan',
         'source':{'context':'src','namespace':'app','claim':'data','clusterUid':'S'},'target':{'context':'dst','namespace':'app','claim':'data','clusterUid':'T'}}
work=Path(tempfile.mkdtemp());bin_dir=work/'bin';bin_dir.mkdir()
for name,body in (('kubectl',FAKE_KUBECTL),('pv-migrate',FAKE_MIGRATE)):
    f=bin_dir/name;f.write_text(body);f.chmod(f.stat().st_mode|stat.S_IEXEC)
n=0
def run(command,request=None,state=None,env=None):
    """Returns (receipt, pv-migrate arguments or None, state after)."""
    global n;n+=1;d=work/str(n);d.mkdir()
    (d/'state.json').write_text(json.dumps(state if state is not None else BASE));(d/'request.json').write_text(json.dumps(request if request is not None else REQUEST))
    e={**os.environ,'PATH':str(bin_dir)+os.pathsep+os.environ['PATH'],'FAKE_STATE':str(d/'state.json'),'FAKE_ARGS':str(d/'args.json'),**(env or {})}
    p=subprocess.run([sys.executable,'-B',str(ROOT/'dist'/'data-runner.py'),command,'--request',str(d/'request.json'),'--out',str(d/'receipt.json'),'--log',str(d/'copy.log'),'--journal',str(d/'podsecurity.json')],env=e,capture_output=True,text=True)
    receipt=json.loads((d/'receipt.json').read_text())
    assert (p.returncode==0)==(receipt['status']=='Passed'),(p.returncode,receipt,p.stderr)
    args=json.loads((d/'args.json').read_text()) if (d/'args.json').exists() else None
    global last_dir;last_dir=d
    return receipt,args,json.loads((d/'state.json').read_text())
def changed(**paths):
    s=copy.deepcopy(BASE)
    for path,value in paths.items():
        o=s;keys=path.split('__')
        for k in keys[:-1]:o=o[k]
        o[keys[-1]]=value
    return s
def req(**over):return {**copy.deepcopy(REQUEST),**over}
def refused(receipt,text):assert receipt['status']=='Refused' and text in receipt['reason'],receipt

# Preflight passes and starts nothing.
r,args,after=run('preflight')
assert r['status']=='Passed' and args is None and after['dst']['pvcs']=={},r
assert any(c['name']=='target claim' and 'will be created' in c['detail'] for c in r['checks'])

# A seed copy creates the target claim with the copy's label and the source volume's size, and pushes from the source.
r,args,after=run('copy')
assert r['status']=='Passed' and r['targetCreated'] and r['targetClaimUid']=='created-data',r
made=after['dst']['pvcs']['app/data']
assert made['metadata']['labels']=={'vks-migration-studio.io/copy':REQUEST['copyId']} and made['spec']['storageClassName']=='vsan' and made['spec']['resources']['requests']['storage']=='10Gi'
assert args[:12]==['--source','data','--source-context','src','--source-namespace','app','--dest','data','--dest-context','dst','--dest-namespace','app']
assert '--rsync-push' in args and args[args.index('--strategies')+1]=='loadbalancer' and args[args.index('--id')+1]=='c0123abcd0000-1'
assert '--dest-delete-extraneous-files' not in args and '--ignore-mounted' not in args and '--non-root' not in args and '--source-mount-read-write' not in args
assert r['logTail'][-1]=='copying'
assert args[args.index('--rsync-extra-args')+1]=='--exclude=/lost+found'

# A live source: a seed copy reads it in place; a final copy refuses.
live=changed(src__pods={'app':[pod('web-0','data'),pod('old','data','Succeeded'),pod('other','x')]})
r,args,_=run('copy',state=live)
assert r['status']=='Passed' and r['live'] and r['sourceUsers']==['old','web-0'] and '--ignore-mounted' in args
r,args,after=run('copy',req(phase='final'),live)
refused(r,'Scale the application to zero');assert args is None and after['dst']['pvcs']=={},'a refused final copy creates nothing'
refused(run('copy',state=changed(src__pods={'app':[pod('web-0','data')]},src__pvcs={'app/data':pvc('app','data','claim-s','pv-s',('ReadWriteOncePod',))}))[0],'ReadWriteOncePod')

# A final copy into the claim this copy created removes files that are gone from the source; into any other claim it does not.
mine=changed(dst__pvcs={'app/data':pvc('app','data','claim-t','pv-t',labels={'migration-studio.openai/copy':REQUEST['copyId']})},dst__pvs={'pv-t':pv('pv-t','claim-t',handle='other')})
r,args,_=run('copy',req(phase='final',expect={'sourceClaimUid':'claim-s','targetClaimUid':'claim-t'}),mine)
assert r['status']=='Passed' and r['deletedExtraneous'] and '--dest-delete-extraneous-files' in args and not r['targetCreated'],r
# A claim an earlier copy of the same source claim created (discarded, then prepared again) is the copy's own too;
# the label alone, or a claim copied from another source, is not.
def marked(label,copied_from):
    c=pvc('app','data','claim-t','pv-t',labels={'migration-studio.openai/copy':label});c['metadata']['annotations']={'migration-studio.openai/copied-from':copied_from} if copied_from else {}
    return changed(dst__pvcs={'app/data':c},dst__pvs={'pv-t':pv('pv-t','claim-t',handle='other')})
r,args,_=run('copy',req(phase='final'),marked('ffffffff-0000-0000-0000-000000000000','app/data'))
assert r['status']=='Passed' and r['deletedExtraneous'] and '--dest-delete-extraneous-files' in args and any('earlier copy' in c['detail'] for c in r['checks']),r
for other in (marked('ffffffff-0000-0000-0000-000000000000','app/other'),marked('ffffffff-0000-0000-0000-000000000000',None)):
    r,args,_=run('copy',req(phase='final'),other)
    assert r['status']=='Passed' and not r['deletedExtraneous'] and '--dest-delete-extraneous-files' not in args,r
theirs=changed(dst__pvcs={'app/data':pvc('app','data','claim-t','pv-t')},dst__pvs={'pv-t':pv('pv-t','claim-t',handle='other')})
r,args,_=run('copy',req(phase='final'),theirs)
assert r['status']=='Passed' and not r['deletedExtraneous'] and '--dest-delete-extraneous-files' not in args
assert any(c['name']=='target claim ownership' for c in r['checks'])

# Identity: wrong cluster, replaced claims, same cluster.
refused(run('preflight',state=changed(dst__namespaces={'kube-system':ns('kube-system','X'),'app':ns('app','ns-t')}))[0],'different cluster')
refused(run('preflight',req(expect={'sourceClaimUid':'older'}))[0],'source claim was replaced')
refused(run('preflight',req(expect={'targetClaimUid':'older'}),mine)[0],'target claim was replaced')
refused(run('preflight',req(expect={'targetClaimUid':'claim-t'}))[0],'is gone')
refused(run('preflight',req(target={**REQUEST['target'],'clusterUid':'S'}))[0],'same cluster')

# Storage: missing or unbound source, block volume, smaller or shared target, busy target, unknown class.
refused(run('preflight',state=changed(src__pvcs={}))[0],'does not exist')
block=pvc('app','data','claim-s','pv-s');block['spec']['volumeMode']='Block'
refused(run('preflight',state=changed(src__pvcs={'app/data':block}))[0],'raw block')
refused(run('preflight',state=changed(dst__pvcs={'app/data':pvc('app','data','claim-t','pv-t',size='5Gi')},dst__pvs={'pv-t':pv('pv-t','claim-t','5Gi','other')}))[0],'smaller')
refused(run('preflight',state=changed(dst__pvcs={'app/data':pvc('app','data','claim-t','pv-t')},dst__pvs={'pv-t':pv('pv-t','claim-t')}))[0],'same underlying volume')
refused(run('preflight',state={**theirs,'dst':{**theirs['dst'],'pods':{'app':[pod('web-0','data')]}}})[0],'Pods on the target')
refused(run('preflight',req(createClass='nope'))[0],'does not exist on the target')
refused(run('preflight',req(createClass=None))[0],'no target StorageClass')
pending=pvc('app','data','claim-t',None);pending['status']={'phase':'Pending'}
refused(run('preflight',state=changed(dst__pvcs={'app/data':pending}))[0],'not Bound')
pending['metadata']['labels']={'migration-studio.openai/copy':REQUEST['copyId']}
assert run('preflight',state=changed(dst__pvcs={'app/data':pending}))[0]['status']=='Passed','a claim this copy created may wait for its first consumer'

# pv-migrate's own Pod from the previous copy, still ending, is waited for briefly and then counts like any other.
ending=pod('pv-migrate-x-sshd','data');ending['metadata'].update({'labels':{'app.kubernetes.io/name':'pv-migrate'}})
r,_,_=run('preflight',req(settleSeconds=3),{**theirs,'dst':{**theirs['dst'],'pods':{'app':[ending]}}})
refused(r,'Pods on the target');assert r['seconds']>=2.5,r

# Pod Security: restricted needs the non-root mode, which adds the restricted values.
strict=changed(dst__namespaces={'kube-system':ns('kube-system','T'),'app':ns('app','ns-t','restricted')})
refused(run('copy',state=strict)[0],'Run without root')
r,args,_=run('copy',req(nonRoot=True),strict)
assert args[args.index('--rsync-extra-args')+1]=='--exclude=/lost+found --no-perms'
assert r['status']=='Passed' and '--non-root' in args and args[args.index('--non-root')+2].endswith('pv-migrate-restricted-values.yaml') and os.path.isfile(args[args.index('--non-root')+2])

# Relaxing Pod Security: each namespace that needs it goes to baseline for the copy and back to what it was
# (a level, or none); one that already allows root is not touched; the copy runs as root.
E='pod-security.kubernetes.io/enforce'
mixed=changed(src__namespaces={'kube-system':ns('kube-system','S'),'app':ns('app','ns-s')},dst__namespaces={'kube-system':ns('kube-system','T'),'app':ns('app','ns-t','restricted')})
r,args,after=run('copy',req(relaxPodSecurity=True),mixed)
assert r['status']=='Passed' and '--non-root' not in args and 'warning' not in r,r
assert r['podSecurity']==[{'side':'source','namespace':'app','from':None,'to':'privileged','restored':True,'pending':False},{'side':'target','namespace':'app','from':'restricted','to':'baseline','restored':True,'pending':False}],r
assert after['src']['labelled']==[E+'=privileged',E+'-'] and after['dst']['labelled']==[E+'=baseline',E+'=restricted']
assert after['dst']['namespaces']['app']['metadata']['labels'][E]=='restricted' and E not in after['src']['namespaces']['app']['metadata']['labels']
assert not (last_dir/'podsecurity.json').exists(),'the journal is removed once everything is back'
open_ns=changed(src__namespaces={'kube-system':ns('kube-system','S'),'app':ns('app','ns-s','privileged')},dst__namespaces={'kube-system':ns('kube-system','T'),'app':ns('app','ns-t','baseline')})
r,_,after=run('copy',req(relaxPodSecurity=True),open_ns)
assert r['status']=='Passed' and 'podSecurity' not in r and 'labelled' not in after['src'] and 'labelled' not in after['dst']
# It is put back when the copy fails too, and a preflight changes nothing.
r,_,after=run('copy',req(relaxPodSecurity=True),mixed,env={'FAKE_EXIT':'3'})
assert r['status']=='Failed' and all(x['restored'] for x in r['podSecurity']) and after['dst']['namespaces']['app']['metadata']['labels'][E]=='restricted',r
r,_,after=run('preflight',req(relaxPodSecurity=True),mixed)
assert r['status']=='Passed' and 'labelled' not in after['dst'] and any('set to "baseline"' in c['detail'] for c in r['checks']) and any('set to "privileged"' in c['detail'] for c in r['checks'])
# A login without the permission is refused before anything is copied; what was relaxed already is put back.
denied=copy.deepcopy(mixed);denied['dst']['nolabel']=True
r,args,after=run('copy',req(relaxPodSecurity=True),denied)
refused(r,'--allow-pod-security');assert args is None and after['dst']['pvcs']=={} and after['src']['labelled']==[E+'=privileged',E+'-'],r
assert r['podSecurity'][0]['restored'] and r['podSecurity'][1]['restored'],'the target was never changed, so it counts as back'
# The journal alone is enough to put the level back after a crash; a level someone else changed is left alone.
crashed=copy.deepcopy(mixed);crashed['dst']['namespaces']['app']['metadata']['labels'][E]='baseline'
d=work/'journal';d.mkdir();(d/'state.json').write_text(json.dumps(crashed))
(d/'j.json').write_text(json.dumps([{'side':'target','context':'dst','namespace':'app','original':'restricted','to':'baseline'}]))
env={**os.environ,'PATH':str(bin_dir)+os.pathsep+os.environ['PATH'],'FAKE_STATE':str(d/'state.json')}
p=subprocess.run([sys.executable,'-B',str(ROOT/'dist'/'data-runner.py'),'restore-pod-security','--journal',str(d/'j.json'),'--out',str(d/'out.json')],env=env)
assert p.returncode==0 and json.loads((d/'state.json').read_text())['dst']['namespaces']['app']['metadata']['labels'][E]=='restricted' and not (d/'j.json').exists()
crashed['dst']['namespaces']['app']['metadata']['labels'][E]='privileged';(d/'state.json').write_text(json.dumps(crashed))
(d/'j.json').write_text(json.dumps([{'side':'target','context':'dst','namespace':'app','original':'restricted','to':'baseline'}]))
p=subprocess.run([sys.executable,'-B',str(ROOT/'dist'/'data-runner.py'),'restore-pod-security','--journal',str(d/'j.json'),'--out',str(d/'out.json')],env=env)
out=json.loads((d/'out.json').read_text())
assert p.returncode==0 and 'someone else changed it' in out['results'][0]['note'] and not out['results'][0]['restored'] and not (d/'j.json').exists(),'left alone on purpose: settled, not pending'
# A journal that cannot be read, or a cluster that does not answer, is never reported as put back.
(d/'j.json').write_text('{broken')
p=subprocess.run([sys.executable,'-B',str(ROOT/'dist'/'data-runner.py'),'restore-pod-security','--journal',str(d/'j.json'),'--out',str(d/'out.json')],env=env)
assert p.returncode==1 and json.loads((d/'out.json').read_text())['results'][0]['pending']
(d/'j.json').write_text(json.dumps([{'side':'target','context':'gone','namespace':'app','original':'restricted','to':'baseline'}]))
p=subprocess.run([sys.executable,'-B',str(ROOT/'dist'/'data-runner.py'),'restore-pod-security','--journal',str(d/'j.json'),'--out',str(d/'out.json')],env={**env,'FAST':'1'})
out=json.loads((d/'out.json').read_text())
assert p.returncode==1 and out['results'][0]['pending'] and 'kubectl label namespace app' in out['results'][0]['note'] and (d/'j.json').exists()

# Leftovers of an interrupted attempt of this copy stop the next one; other copies' releases do not.
helm=lambda name:{'metadata':{'name':'sh.helm.release.v1.'+name+'.v1','labels':{'owner':'helm','name':name}}}
refused(run('copy',state=changed(src__secrets={'app':[helm('pv-migrate-c0123abcd0000-0-lbsvc-src')]}))[0],'left Helm releases behind')
assert run('copy',state=changed(src__secrets={'app':[helm('pv-migrate-cffffffff0000-0-lbsvc-src'),helm('my-app')]}))[0]['status']=='Passed'

# Failures: pv-migrate fails; a claim is replaced during the copy; the login is not allowed; bad requests.
r,args,_=run('copy',env={'FAKE_EXIT':'3'})
assert r['status']=='Failed' and r['exitCode']==3 and 'pv-migrate reported a failure' in r['reason'],r
r,_,_=run('copy',state=mine,env={'FAKE_ACT':'replace:dst:app/data'})
assert r['status']=='Failed' and 'replaced while the copy ran' in r['reason'],r
refused(run('preflight',state={**BASE,'src':{'forbidden':True}})[0],'not allowed')
# A finished Pod that still references the claim blocks the final copy (pv-migrate would refuse it).
refused(run('copy',req(phase='final'),changed(src__pods={'app':[pod('job-1','data','Succeeded')]}))[0],'delete finished Pods')
for bad in (req(phase='sync'),req(strategy='local'),req(operationId='Bad_ID'),req(source={**REQUEST['source'],'context':'-x'}),req(source={**REQUEST['source'],'claim':'a b'}),req(valuesFiles=['/nonexistent.yaml']),{}):
    r,args,_=run('copy',bad);assert r['status']=='Refused' and args is None,r
r,args,_=run('copy',req(strategy='nodeport',valuesFiles=[str(ROOT/'dist'/'pv-migrate-restricted-values.yaml')]))
assert args[args.index('--strategies')+1]=='nodeport' and args.count('--helm-values')==1
# The time limit stops pv-migrate with SIGTERM, so it can remove its temporary objects.
r,_,_=run('copy',req(timeoutSeconds=1),env={'FAKE_ACT':'hang'})
assert r['status']=='Failed' and 'time allowed' in r['reason'] and r['exitCode']==130 and r['logTail'][-1]=='cleaned up',r
# Verify: a read-only Job on each side hashes the claim; equal results pass, and the Jobs are always removed.
same={'files':3,'bytes':20,'content':'abc','meta':'m1','unreadable':0}
def both(src,dst,**extra):
    s=copy.deepcopy(mine);s['src']['verify']=src;s['dst']['verify']=dst
    for k,v in extra.items():side,key=k.split('__');s[side][key]=v
    return s
r,args,after=run('verify',req(phase='verify'),both(same,same))
assert r['status']=='Passed' and args is None and r['verification']['contentMatches'] and r['verification']['ownershipMatches'] and 'warning' not in r,r
job=None
for side in ('src','dst'):
    assert after[side]['jobs']=={} and any(d.startswith('studio-verify-') for d in after[side]['deleted']),after[side]
# What the Job is: the claim read-only, no fsGroup (it would change ownership on the volume), root only to read every file.
import importlib.util
spec=importlib.util.spec_from_file_location('runner',ROOT/'dist'/'data-runner.py');runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)
j=runner.verify_job(req(phase='verify'),REQUEST['source'],'studio-verify-x',600)['spec']['template']['spec']
assert j['volumes'][0]['persistentVolumeClaim']=={'claimName':'data','readOnly':True} and j['containers'][0]['volumeMounts'][0]['readOnly'] is True
assert 'fsGroup' not in j['securityContext'] and j['containers'][0]['securityContext']['capabilities']=={'drop':['ALL'],'add':['DAC_OVERRIDE']} and j['automountServiceAccountToken'] is False
j=runner.verify_job(req(phase='verify',nonRoot=True),REQUEST['source'],'studio-verify-x',600)['spec']['template']['spec']
assert j['securityContext']['runAsNonRoot'] and 'fsGroup' not in j['securityContext'] and j['containers'][0]['securityContext']['capabilities']=={'drop':['ALL']}
# Differences and unreadable files fail the comparison; ownership alone is a warning; without root ownership is not compared.
r,_,_=run('verify',req(phase='verify'),both(same,{**same,'content':'zzz'}))
assert r['status']=='Failed' and 'contents differ' in r['reason'] and not r['verification']['contentMatches'],r
r,_,_=run('verify',req(phase='verify'),both(same,{**same,'files':2}))
assert r['status']=='Failed' and '3 on the source, 2 on the target' in r['reason'],r
r,_,_=run('verify',req(phase='verify'),both({**same,'unreadable':2},same))
assert r['status']=='Failed' and '2 files or folders could not be read' in r['reason'],r
r,_,_=run('verify',req(phase='verify'),both(same,{**same,'meta':'m2'}))
assert r['status']=='Passed' and 'owners or modes' in r['warning'] and r['verification']['ownershipMatches'] is False,r
r,_,_=run('verify',req(phase='verify',nonRoot=True),both(same,{**same,'meta':'m2'}))
assert r['status']=='Passed' and r['verification']['ownershipMatches'] is None and 'warning' not in r,r
# It needs a Bound target and no Pod on either claim; a failed or rejected Job is reported and cleaned up.
refused(run('verify',req(phase='verify'))[0],'no Bound target claim')
refused(run('verify',req(phase='verify'),both(same,same,src__pods={'app':[pod('web-0','data')]}))[0],'changes files while they are compared')
r,_,after=run('verify',req(phase='verify'),both('fail',same))
assert r['status']=='Failed' and 'comparison on the source did not finish' in r['reason'] and after['src']['jobs']=={},r
r,_,after=run('verify',req(phase='verify'),both(same,same,dst__nojobs=True))
assert r['status']=='Failed' and 'could not be created on the target' in r['reason'] and after['src']['jobs']=={},'the source Job is removed when the target one cannot start'
# With Pod Security relaxed for the copy, the comparison relaxes and restores the same way.
strict_both=both(same,same);strict_both['dst']['namespaces']['app']['metadata']['labels']={E:'restricted'}
r,_,after=run('verify',req(phase='verify',relaxPodSecurity=True),strict_both)
assert r['status']=='Passed' and all(x['restored'] for x in r['podSecurity']) and after['dst']['namespaces']['app']['metadata']['labels'][E]=='restricted',r
refused(run('verify',req(phase='verify'),strict_both)[0],'restricted Pod Security Standard')
# A pass that keeps the target in sync removes files that are gone from the source, but only in a claim the Studio made.
r,args,_=run('copy',req(mirror=True))
assert r['status']=='Passed' and r['targetCreated'] and r['deletedExtraneous'] is True and '--dest-delete-extraneous-files' in args,(r,args)
r,args,_=run('copy',req())
assert r['deletedExtraneous'] is False and '--dest-delete-extraneous-files' not in args
r,args,_=run('copy',req(mirror=True),changed(dst__pvcs={'app/data':pvc('app','data','t-uid','pv-t')},dst__pvs={'pv-t':pv('pv-t','t-uid',handle='other')}))
assert r['status']=='Passed' and r['deletedExtraneous'] is False and '--dest-delete-extraneous-files' not in args,(r,args)
refused(run('copy',req(phase='final',mirror=True))[0],'Invalid copy request')
refused(run('copy',req(mirror='yes'))[0],'Invalid copy request')
# Files that vanish while the application runs do not fail its copy; with no writer, or with any other error, they do.
live=changed(src__pods={'app':[pod('web-0','data')]})
r,_,_=run('copy',req(mirror=True),live,env={'FAKE_EXIT':'1','FAKE_ACT':'say:rsync warning: some files vanished before they could be transferred (code 24) at main.c(1338) [sender=3.4.1]'})
assert r['status']=='Passed' and r['vanished'] is True,r
r,_,_=run('copy',req(mirror=True),env={'FAKE_EXIT':'1','FAKE_ACT':'say:rsync warning: some files vanished before they could be transferred (code 24) at main.c(1338) [sender=3.4.1]'})
assert r['status']=='Failed','no application was running'
r,_,_=run('copy',req(mirror=True),live,env={'FAKE_EXIT':'1','FAKE_ACT':'say:rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1338) [sender=3.4.1]'})
assert r['status']=='Failed' and 'vanished' not in r
# pv-migrate itself only warns about them and succeeds: fine in a live pass, not in a final copy.
warned={'FAKE_ACT':'say:12:25:59 WRN Some source files vanished during the transfer and were skipped, re-run to copy them'}
r,_,_=run('copy',req(mirror=True),live,env=warned);assert r['status']=='Passed' and r['vanished'] is True,r
r,_,_=run('copy',req(phase='final'),env=warned);assert r['status']=='Failed' and 'still writing' in r['reason'],r
r,_,_=run('copy',req(mirror=True),live,env={'FAKE_EXIT':'1'})
assert r['status']=='Failed'
# The same for a claim marked by this version, which writes the new label and annotation.
newer=pvc('app','data','claim-t','pv-t',labels={'vks-migration-studio.io/copy':'ffffffff-0000-0000-0000-000000000000'});newer['metadata']['annotations']={'vks-migration-studio.io/copied-from':'app/data'}
r,args,_=run('copy',req(phase='final'),changed(dst__pvcs={'app/data':newer},dst__pvs={'pv-t':pv('pv-t','claim-t',handle='other')}))
assert r['status']=='Passed' and r['deletedExtraneous'],r

# How far the copy is comes from pv-migrate's debug lines: the copy asks for them, keeps what they say, and leaves them out of the log's end.
said='\n'.join(['07:27:17 INF       🏃 sshd pod is ready pod=pv-migrate-x-dest-sshd-1 namespace=app node=target-node-2 image=i mounts=data:/dest',
  '07:27:20 INF    🏃 Job pod is running pod=pv-migrate-x-src-rsync-9 node=source-node-1',
  '07:29:01 DBG     1,066,840,860   9%    2.99MB/s    0:53:29 progress.transferred=1066840860 progress.total=11853787333 progress.percentage=9',
  '07:29:02 DBG   2,157,327,132  19%   10.99MB/s    0:03:07 (xfr#344, to-chk=1014/1363) progress.transferred=2157327132 progress.total=11354353326 progress.percentage=19',
  '07:29:59 DBG total size is 11,354,353,326  speedup is 1.00 progress.transferred=11354353326 progress.total=11354353326 progress.percentage=100 source=rsync',
  '07:30:00 INF 📂 Copied data transferred=2.0GiB','07:30:00 INF ✅ Migration succeeded strategy=loadbalancer duration=2m40s'])
r,args,_=run('copy',req(mirror=True),live,env={'FAKE_ACT':'say:'+said})
assert r['status']=='Passed' and r['bytes']==2157327132 and r['nodes']=={'source':'source-node-1','target':'target-node-2'},r
assert args[args.index('--log-level')+1]=='debug' and not any(' DBG ' in l for l in r['logTail']) and any('Migration succeeded' in l for l in r['logTail']),r

# pv-migrate reports progress for every file: the log keeps about one report a second and always the last one.
many='\n'.join(['07:27:20 INF    Job pod is running pod=r node=source-node-1']+['07:29:01 DBG   %d,000  %d%%    2.99MB/s    0:00:09 progress.transferred=%d000 progress.total=500000 progress.percentage=%d'%(i,i//5,i,i//5) for i in range(1,501)]+['07:29:59 DBG total size is 9,000,000  speedup is 1.00 progress.transferred=9000000 progress.total=9000000 progress.percentage=100 source=rsync','07:30:00 INF Migration succeeded'])
r,args,_=run('copy',req(mirror=True),live,env={'FAKE_ACT':'say:'+many})
kept=[l for l in (last_dir/'copy.log').read_text().splitlines() if ' DBG ' in l]
# The closing line does not push out the last report of how far the copy was, and is not taken for the amount.
assert r['status']=='Passed' and 2<=len(kept)<=6 and 'total size is' in kept[-1] and '500,000  100%' in kept[-2] and r['bytes']==500000,(len(kept),kept[-2:],r.get('bytes'))
assert (last_dir/'copy.log').read_text().splitlines()[-1].endswith('Migration succeeded')

# The receiving Pod is kept off the nodes the operator named; a name that is not a node name is refused.
r,args,_=run('copy',req(avoidTargetNodes=['target-node-2','target-node-3']),live)
values=[args[i+1] for i,a in enumerate(args) if a=='--helm-values']
assert r['status']=='Passed' and len(values)==1,r
expr=json.loads(Path(values[0]).read_text())['sshd']['affinity']['nodeAffinity']['requiredDuringSchedulingIgnoredDuringExecution']['nodeSelectorTerms'][0]['matchExpressions'][0]
assert expr=={'key':'kubernetes.io/hostname','operator':'NotIn','values':['target-node-2','target-node-3']},expr
refused(run('copy',req(avoidTargetNodes=['bad name; rm']),live)[0],'Invalid copy request')
print('data runner ok')
