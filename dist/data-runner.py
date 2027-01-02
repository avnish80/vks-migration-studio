#!/usr/bin/env python3
"""Copies one PersistentVolumeClaim's files to a target cluster with pv-migrate (rsync over SSH, pushed
from the source). Follows the checks of the VKS validated procedure (vmware/vks-validated-solutions,
VKS-Migrations/Any-K8s-to-VKS, Apache-2.0).

  data-runner.py preflight --request request.json --out receipt.json
  data-runner.py copy      --request request.json --out receipt.json --log copy.log [--journal file]
  data-runner.py verify    --request request.json --out receipt.json [--journal file]
  data-runner.py restore-pod-security --journal file --out result.json

Rules this runner keeps:
  - The source claim is mounted read-only by pv-migrate and is never changed, scaled or deleted here.
  - A "seed" copy may run while the application is live; a "final" copy refuses to run while any
    Pod still uses the source or target claim.
  - Files on the target that no longer exist on the source are removed only in a claim this runner
    created, for this copy or an earlier copy of the same source claim: on a final copy, and on a
    pass that keeps the target in sync ("mirror"). Without that, an application that keeps replacing
    its files would fill the target volume pass by pass.
  - Nothing is forced. A check that cannot be answered counts as failed.
  - "verify" compares the two claims with no application running: a Job on each side mounts the
    claim read-only, hashes every file, and the two results are compared. Nothing is written.
  - Only when the operator asked for it, the namespaces' Pod Security level is relaxed to "baseline"
    for the length of one copy and then put back. What was there before is written to a journal
    first, so it can be put back even if this process dies.
"""
import argparse,datetime,decimal,json,os,re,signal,subprocess,sys,time,threading
from pathlib import Path

LABEL='vks-migration-studio.io/copy'
COPIED_FROM='vks-migration-studio.io/copied-from'
# What earlier versions wrote. Claims that carry these are still recognised as the Studio's own.
OLD_LABEL='migration-studio.openai/copy'
OLD_COPIED_FROM='migration-studio.openai/copied-from'
def mark_of(obj):
    labels=(obj or {}).get('metadata',{}).get('labels') or {}
    return labels.get(LABEL) or labels.get(OLD_LABEL)
def copied_from_of(obj):
    notes=(obj or {}).get('metadata',{}).get('annotations') or {}
    return notes.get(COPIED_FROM) or notes.get(OLD_COPIED_FROM)
PSA='pod-security.kubernetes.io/enforce'
RELEASE_PREFIX='pv-migrate-'
RESTRICTED_VALUES=Path(__file__).with_name('pv-migrate-restricted-values.yaml')
NAME=re.compile(r'^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$')
OPERATION=re.compile(r'^[a-z0-9]([a-z0-9-]{0,22}[a-z0-9])?$')

def now():return datetime.datetime.now(datetime.timezone.utc).isoformat()

class Refused(Exception):
    """A check failed before anything was started."""

class Kubectl(RuntimeError):
    def __init__(self,message,stderr=''):super().__init__(message);self.stderr=stderr

def kubectl(context,args,body=None,timeout=60):
    try:result=subprocess.run(['kubectl','--context='+context,'--request-timeout=30s']+args,input=body,capture_output=True,text=True,timeout=timeout)
    except subprocess.TimeoutExpired:raise Kubectl('kubectl did not answer in time')
    if result.returncode:raise Kubectl('kubectl request failed',result.stderr)
    return result.stdout

def get(context,args):
    """One object as a dict, None when it does not exist. Any other failure is an error."""
    try:return json.loads(kubectl(context,['get']+args+['-o','json']))
    except Kubectl as e:
        # A denial can mention "not found" too, so it is recognised first; only the server's own NotFound means absent.
        if 'Forbidden' in e.stderr or 'forbidden' in e.stderr:raise Refused('The data login is not allowed to read '+' '.join(a for a in args if not a.startswith('-'))+'. Create it again with scripts/data-kubeconfig.sh.')
        if 'Error from server (NotFound)' in e.stderr:return None
        raise Refused('The cluster did not answer a request for '+' '.join(a for a in args if not a.startswith('-'))+'.')

def quantity(value):
    """A Kubernetes storage quantity in bytes (exact)."""
    decimal.getcontext().prec=100;D=decimal.Decimal
    m=re.fullmatch(r'([+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))((?:[eE][+-]?[0-9]+)|(?:[KMGTPE]i)|[numkKMGTPE]?)',str(value))
    if not m:raise Refused('Unsupported storage quantity: '+str(value))
    number,suffix=m.groups()
    if suffix.endswith('i'):scale=D(1024)**('KMGTPE'.index(suffix[0])+1)
    elif suffix[:1] in ('e','E') and len(suffix)>1:scale=D(10)**int(suffix[1:])
    else:scale=D(10)**{'n':-9,'u':-6,'m':-3,'':0,'k':3,'K':3,'M':6,'G':9,'T':12,'P':15,'E':18}[suffix]
    result=D(number)*scale
    if result<=0:raise Refused('Storage quantity must be positive: '+str(value))
    return result

def validate_request(r):
    if not isinstance(r,dict) or r.get('kind')!='VolumeCopyRequest' or r.get('phase') not in ('seed','final','verify'):raise Refused('Invalid copy request')
    image=r.get('verifyImage')
    if image is not None and (not isinstance(image,str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/@-]{0,400}',image)):raise Refused('Invalid image for the comparison')
    for side in ('source','target'):
        s=r.get(side)
        if not isinstance(s,dict):raise Refused('Invalid copy request')
        ctx=s.get('context')
        if not isinstance(ctx,str) or not ctx or len(ctx)>300 or ctx.startswith('-') or re.search(r'\s',ctx):raise Refused('Invalid context name')
        for k in ('namespace','claim'):
            if not isinstance(s.get(k),str) or not NAME.match(s[k]):raise Refused('Invalid '+k+' name')
        if not isinstance(s.get('clusterUid'),str) or not s['clusterUid']:raise Refused('The cluster identity of the '+side+' is not known; check the cluster on the Clusters page first.')
    if r['source']['clusterUid']==r['target']['clusterUid']:raise Refused('Source and target are the same cluster.')
    if not isinstance(r.get('copyId'),str) or not re.fullmatch(r'[a-f0-9-]{8,64}',r['copyId']):raise Refused('Invalid copy request')
    if not isinstance(r.get('operationId'),str) or not OPERATION.match(r['operationId']):raise Refused('Invalid copy request')
    if r.get('strategy') not in ('loadbalancer','nodeport'):raise Refused('Invalid copy request')
    if not isinstance(r.get('mirror',False),bool) or (r.get('mirror') and r['phase']!='seed'):raise Refused('Invalid copy request')
    c=r.get('createClass')
    if c is not None and (not isinstance(c,str) or not NAME.match(c)):raise Refused('Invalid target StorageClass name')
    for f in r.get('valuesFiles') or []:
        if not isinstance(f,str) or not os.path.isfile(f):raise Refused('Helm values file not found: '+str(f))
    return r

def users(context,namespace,claim,wait=0):
    """Pods that reference the claim, finished ones included (pv-migrate counts those as mounting it).
    pv-migrate's own Pods from an earlier copy take a moment to go after it returns: those are waited
    for, up to `wait` seconds."""
    deadline=time.time()+wait
    while True:
        pods=get(context,['pods','-n',namespace])
        if pods is None or not isinstance(pods.get('items'),list):raise Refused('Could not list Pods in '+namespace+'.')
        using=[p for p in pods['items'] if any((v.get('persistentVolumeClaim') or {}).get('claimName')==claim for v in p.get('spec',{}).get('volumes',[]) or [])]
        ending=[p for p in using if p['metadata'].get('labels',{}).get('app.kubernetes.io/name')=='pv-migrate']
        if not ending or time.time()>=deadline:return sorted(p['metadata']['name'] for p in using)
        time.sleep(2)

def leftovers(context,namespace,prefix):
    """Helm releases an earlier, interrupted attempt of this copy left behind."""
    secrets=get(context,['secrets','-n',namespace,'-l','owner=helm'])
    if secrets is None:raise Refused('Could not list Helm releases in '+namespace+'.')
    names=set()
    for s in secrets.get('items',[]):
        n=s.get('metadata',{}).get('labels',{}).get('name','')
        if n.startswith(prefix):names.add(n)
    return sorted(names)

def namespace_checks(side,s,r,checks):
    non_root=bool(r.get('nonRoot'));relax=bool(r.get('relaxPodSecurity'))
    system=get(s['context'],['namespace','kube-system'])
    uid=(system or {}).get('metadata',{}).get('uid')
    ok=uid==s['clusterUid']
    checks.append({'name':side+' cluster identity','ok':ok,'detail':'' if ok else 'The login "'+s['context']+'" reaches a different cluster than the one registered.'})
    if not ok:raise Refused(checks[-1]['detail'])
    ns=get(s['context'],['namespace',s['namespace']])
    if not ns or ns.get('metadata',{}).get('deletionTimestamp') or ns.get('status',{}).get('phase')!='Active':
        raise Refused('Namespace '+s['namespace']+' does not exist or is being deleted on the '+side+'.')
    level=ns['metadata'].get('labels',{}).get(PSA,'')
    allows_root=level in ('baseline','privileged')
    ok=non_root or relax or level!='restricted'
    said='enforces "'+level+'"' if level else 'no level on the namespace (the cluster default cannot be read; VKS defaults to restricted)'
    # An explicit "restricted" goes to "baseline", which is enough for the copy. A namespace with no level follows a
    # cluster default this login cannot read: "baseline" could be stricter than that default and break the
    # application's own Pods, so it gets "privileged", which can never be stricter.
    to='baseline' if level else 'privileged'
    if non_root:detail=said+'; the copy runs without root'
    elif relax and not allows_root:detail=said+'; set to "'+to+'" for this copy, then put back'
    elif not ok:detail=said+': the copy Pods run as root'
    elif not level:detail=said+'. If the copy Pods are rejected, relax Pod Security for the copy or run without root'
    else:detail=said
    checks.append({'name':side+' Pod Security','ok':ok,'detail':detail})
    if not ok:raise Refused('Namespace '+s['namespace']+' on the '+side+' enforces the restricted Pod Security Standard. Choose "Relax Pod Security for the copy", or "Run without root" (file ownership is then not preserved).')
    return None if (non_root or not relax or allows_root) else {'side':side,'context':s['context'],'namespace':s['namespace'],'original':level or None,'to':to}

def bound_claim(side,s,checks):
    """The claim and its volume, checked as a Bound filesystem pair."""
    pvc=get(s['context'],['pvc','-n',s['namespace'],s['claim']])
    if pvc is None:return None,None
    spec=pvc.get('spec',{});status=pvc.get('status',{})
    if pvc['metadata'].get('deletionTimestamp'):raise Refused('The '+side+' claim '+s['namespace']+'/'+s['claim']+' is being deleted.')
    if spec.get('volumeMode','Filesystem')!='Filesystem':raise Refused('The '+side+' claim is a raw block volume; a file copy cannot move it.')
    if any(c.get('type') in ('Resizing','FileSystemResizePending') and c.get('status')=='True' for c in status.get('conditions') or []):raise Refused('The '+side+' claim is being resized; wait for it to finish.')
    if status.get('phase')!='Bound' or not spec.get('volumeName'):return pvc,None
    pv=get(s['context'],['pv',spec['volumeName']])
    ref=(pv or {}).get('spec',{}).get('claimRef') or {}
    if not pv or pv.get('status',{}).get('phase')!='Bound' or ref.get('uid')!=pvc['metadata']['uid'] or pv['spec'].get('volumeMode','Filesystem')!='Filesystem':
        raise Refused('The '+side+' claim and its PersistentVolume do not form a Bound filesystem pair.')
    checks.append({'name':side+' claim','ok':True,'detail':s['namespace']+'/'+s['claim']+' on '+pv['metadata']['name']+', '+str(pv['spec'].get('capacity',{}).get('storage'))})
    return pvc,pv

def same_backing(a,b):
    ac=a['spec'].get('csi');bc=b['spec'].get('csi');an=a['spec'].get('nfs');bn=b['spec'].get('nfs')
    return bool((ac and bc and ac.get('driver')==bc.get('driver') and ac.get('volumeHandle')==bc.get('volumeHandle')) or (an and bn and an.get('server')==bn.get('server') and an.get('path')==bn.get('path')))

def preflight(r):
    """Every check, in order. Returns what the copy needs; raises Refused with the first failure."""
    checks=[];src=r['source'];dst=r['target'];verify=r['phase']=='verify';final=r['phase']=='final' or verify;non_root=bool(r.get('nonRoot'))
    relax=[e for e in (namespace_checks('source',src,r,checks),namespace_checks('target',dst,r,checks)) if e]
    spvc,spv=bound_claim('source',src,checks)
    if spvc is None:raise Refused('The source claim '+src['namespace']+'/'+src['claim']+' does not exist.')
    if spv is None:raise Refused('The source claim is not Bound.')
    expected=r.get('expect') or {}
    if expected.get('sourceClaimUid') and expected['sourceClaimUid']!=spvc['metadata']['uid']:raise Refused('The source claim was replaced since this copy began (its UID changed). Start a new copy.')
    size=spv['spec']['capacity']['storage'];modes=spvc['spec'].get('accessModes') or []
    tpvc,tpv=bound_claim('target',dst,checks)
    # The copy's own claim: created by this copy, or by an earlier copy of the same source claim (a copy that was
    # discarded and prepared again). Both marks are written only when the runner creates a claim.
    mark=mark_of(tpvc) if tpvc else None
    earlier=bool(mark) and mark!=r['copyId'] and copied_from_of(tpvc)==src['namespace']+'/'+src['claim']
    ours=bool(mark) and (mark==r['copyId'] or earlier)
    if verify and (tpvc is None or tpv is None):raise Refused('There is no Bound target claim to compare with. Run a copy first.')
    if tpvc is None:
        if not r.get('createClass'):raise Refused('The target claim does not exist and no target StorageClass was chosen.')
        if expected.get('targetClaimUid'):raise Refused('The target claim this copy wrote to is gone. Start a new copy.')
        sc=get(dst['context'],['storageclass',r['createClass']])
        if sc is None:raise Refused('StorageClass '+r['createClass']+' does not exist on the target.')
        checks.append({'name':'target claim','ok':True,'detail':'will be created: '+size+', class '+r['createClass']})
    else:
        if expected.get('targetClaimUid') and expected['targetClaimUid']!=tpvc['metadata']['uid']:raise Refused('The target claim was replaced since this copy began (its UID changed). Start a new copy.')
        if not any(m in ('ReadWriteOnce','ReadWriteMany','ReadWriteOncePod') for m in tpvc['spec'].get('accessModes') or []):raise Refused('The target claim is not writable.')
        if tpv is None:
            # A claim waiting for its first consumer binds when the copy mounts it; only one this copy created is trusted to.
            if not ours:raise Refused('The target claim exists but is not Bound.')
            capacity=tpvc['spec'].get('resources',{}).get('requests',{}).get('storage')
        else:
            if same_backing(spv,tpv):raise Refused('Source and target claims are the same underlying volume.')
            capacity=tpvc.get('status',{}).get('capacity',{}).get('storage') or tpv['spec']['capacity']['storage']
        if quantity(capacity)<quantity(size):raise Refused('The target claim ('+str(capacity)+') is smaller than the source volume ('+size+').')
        if not ours:checks.append({'name':'target claim ownership','ok':True,'detail':'not created by the Studio: files that exist only on the target are kept'})
        elif earlier:checks.append({'name':'target claim ownership','ok':True,'detail':'created by an earlier copy of this claim: the final copy removes files that no longer exist on the source'})
    wait=int(r.get('settleSeconds',90))
    busy_target=users(dst['context'],dst['namespace'],dst['claim'],wait) if tpvc is not None else []
    if busy_target:raise Refused('Pods on the target still use the claim: '+', '.join(busy_target[:5])+'. Stop them first, and delete finished Pods that still reference it.')
    busy_source=users(src['context'],src['namespace'],src['claim'],wait)
    if final and busy_source:raise Refused('Pods on the source still use the claim: '+', '.join(busy_source[:5])+'. Scale the application to zero, wait for its Pods to end (delete finished Pods that still reference it), then '+('compare again: a running application changes files while they are compared.' if verify else 'run the final copy.'))
    if busy_source and 'ReadWriteOncePod' in modes:raise Refused('The source claim is ReadWriteOncePod and in use: it cannot be read while the application runs. Run the final copy with the application stopped.')
    checks.append({'name':'writers','ok':True,'detail':'source in use by '+', '.join(busy_source[:5]) if busy_source else 'no Pod uses the source or target claim'})
    prefix=RELEASE_PREFIX+r['operationId'].rsplit('-',1)[0]+'-'
    left={side:leftovers(s['context'],s['namespace'],prefix) for side,s in (('source',src),('target',dst))}
    if left['source'] or left['target']:
        raise Refused('An earlier attempt of this copy left Helm releases behind ('+', '.join(left['source']+left['target'])+'). Remove them with "helm uninstall" in the namespace, then try again.')
    return {'checks':checks,'relax':relax,'size':size,'modes':modes,'sourceClaimUid':spvc['metadata']['uid'],'targetClaimUid':tpvc['metadata']['uid'] if tpvc else None,
            'targetExists':tpvc is not None,'ours':ours,'live':bool(busy_source),'sourceUsers':busy_source}

def set_level(entry,value):
    """Sets (or with None removes) the namespace's enforced Pod Security level."""
    kubectl(entry['context'],['label','namespace',entry['namespace'],PSA+('='+value if value else '-'),'--overwrite'])

def current_level(entry):
    ns=get(entry['context'],['namespace',entry['namespace']])
    if ns is None:raise Refused('Namespace '+entry['namespace']+' is gone.')
    return ns['metadata'].get('labels',{}).get(PSA) or None

def relax_pod_security(entries,journal):
    """Writes what is there now to the journal (on disk before any change), then relaxes each namespace."""
    tmp=journal+'.tmp'
    with open(tmp,'w') as f:
        json.dump(entries,f);f.flush();os.fsync(f.fileno())
    os.replace(tmp,journal)
    for e in entries:
        try:
            # Checked again at the last moment: if someone changed the level since the checks, it is theirs.
            if current_level(e)!=e['original']:raise Refused('Pod Security on namespace '+e['namespace']+' ('+e['side']+') changed during the checks. Try again.')
            set_level(e,e['to']);e['applied']=True
        except Kubectl as x:
            raise Refused('Pod Security on namespace '+e['namespace']+' ('+e['side']+') could not be relaxed'+(': the data login is not allowed to. Create it again with scripts/data-kubeconfig.sh and --allow-pod-security.' if 'orbidden' in x.stderr else '.'))

def restore_pod_security(journal,entries=None):
    """Puts back what was recorded (from memory, else from the journal). Each namespace ends as one of:
    restored; left alone because someone else set another level meanwhile (reported, not an error); or not
    restored, in which case the journal stays so that the engine tries again."""
    if entries is None:
        try:entries=json.loads(Path(journal).read_text())
        except (OSError,ValueError):return [{'side':None,'namespace':None,'from':None,'to':None,'restored':False,'pending':True,'note':'The record of the earlier Pod Security level could not be read: check the namespaces of this copy on both clusters.'}]
    results=[]
    for e in entries if isinstance(entries,list) else []:
        result={'side':None,'namespace':None,'from':None,'to':None,'restored':False,'pending':True}
        try:
            result.update({'side':e['side'],'namespace':e['namespace'],'from':e['original'],'to':e['to']})
            command='kubectl label namespace '+e['namespace']+' '+PSA+('='+e['original'] if e['original'] else '-')+' --overwrite'
            for attempt in range(3):
                try:
                    now_level=current_level(e)
                    if now_level==e['to']:
                        set_level(e,e['original']);now_level=current_level(e)
                    if now_level==e['original']:result.update({'restored':True,'pending':False})
                    else:result.update({'pending':False,'note':'The level is now "'+str(now_level)+'": someone else changed it, so it was left alone.'})
                    break
                except (Refused,Kubectl):
                    result['note']='Put it back with: '+command
                    time.sleep(2*(attempt+1))
        except Exception:
            result['note']='The record of the earlier Pod Security level is damaged: check this namespace on both clusters.'
        results.append(result)
    if not any(x['pending'] for x in results):
        try:os.remove(journal)
        except OSError:pass
    return results

VERIFY_IMAGE='docker.io/utkuozdemir/pv-migrate-rsync:v3.7.0'
# Runs in the comparison Pod: one hash over every file's content, one over names, owners and modes, and counts.
# The filesystem's own lost+found is left out, as in the copy. Files that cannot be read are counted, never skipped silently.
VERIFY_SCRIPT=r'''set -u
cd /data || exit 2
find . -mindepth 1 -path ./lost+found -prune -o -type f -print0 2>/work/ferr | sort -z > /work/files
files=$(tr -cd '\0' < /work/files | wc -c)
content=$(xargs -0 -r sha256sum < /work/files 2>/work/err | sha256sum | cut -d' ' -f1)
bytes=$(xargs -0 -r stat -c %s < /work/files 2>/dev/null | awk '{s+=$1} END {printf "%.0f", s}')
meta=$(find . -mindepth 1 -path ./lost+found -prune -o -print0 2>/dev/null | sort -z | xargs -0 -r stat -c '%n %u %g %a %F' 2>/dev/null | sha256sum | cut -d' ' -f1)
unreadable=$(( $(wc -l < /work/err) + $(wc -l < /work/ferr) ))
echo "STUDIO-VERIFY {\"files\":${files:-0},\"bytes\":${bytes:-0},\"content\":\"$content\",\"meta\":\"$meta\",\"unreadable\":$unreadable}"
'''

def verify_job(r,s,name,timeout):
    """A Job that mounts the claim read-only and prints its hashes. It never sets fsGroup: that would change ownership on the volume."""
    if r.get('nonRoot'):pod_sc={'runAsNonRoot':True,'runAsUser':65532,'runAsGroup':65532,'seccompProfile':{'type':'RuntimeDefault'}};caps={'drop':['ALL']}
    else:pod_sc={'runAsUser':0,'runAsGroup':0,'seccompProfile':{'type':'RuntimeDefault'}};caps={'drop':['ALL'],'add':['DAC_OVERRIDE']}   # root must read every owner's files
    return {'apiVersion':'batch/v1','kind':'Job','metadata':{'name':name,'namespace':s['namespace'],'labels':{LABEL:r['copyId'],'app.kubernetes.io/name':'studio-verify'}},
        'spec':{'backoffLimit':0,'activeDeadlineSeconds':timeout,'template':{'metadata':{'labels':{LABEL:r['copyId'],'app.kubernetes.io/name':'studio-verify'}},
            'spec':{'restartPolicy':'Never','automountServiceAccountToken':False,'securityContext':pod_sc,
                'containers':[{'name':'verify','image':r.get('verifyImage') or VERIFY_IMAGE,'command':['sh','-c',VERIFY_SCRIPT],
                    'securityContext':{'allowPrivilegeEscalation':False,'readOnlyRootFilesystem':True,'capabilities':caps},
                    'resources':{'requests':{'cpu':'50m','memory':'64Mi'}},
                    'volumeMounts':[{'name':'data','mountPath':'/data','readOnly':True},{'name':'work','mountPath':'/work'}]}],
                'volumes':[{'name':'data','persistentVolumeClaim':{'claimName':s['claim'],'readOnly':True}},{'name':'work','emptyDir':{}}]}}}}

def verify(r,receipt):
    """Hashes both claims and compares. Returns nothing; the outcome goes into the receipt."""
    timeout=int(r.get('timeoutSeconds',86400));name='studio-verify-'+r['operationId'];sides=(('source',r['source']),('target',r['target']));started=[]
    try:
        for side,s in sides:
            try:kubectl(s['context'],['create','-f','-'],json.dumps(verify_job(r,s,name,timeout)))
            except Kubectl as e:raise Refused('The comparison Job could not be created on the '+side+('. An earlier comparison is still there: wait a moment and try again.' if 'AlreadyExists' in e.stderr else '. Check the data login and the namespace\'s Pod Security.'))
            started.append((side,s))
        results={};deadline=time.time()+timeout+120
        while len(results)<2:
            for side,s in sides:
                if side in results:continue
                job=get(s['context'],['job','-n',s['namespace'],name])
                status=(job or {}).get('status',{})
                if job is None or status.get('failed'):
                    why='';pods=get(s['context'],['pods','-n',s['namespace'],'-l','job-name='+name]) or {}
                    for p in pods.get('items',[]):
                        for c in p.get('status',{}).get('containerStatuses',[]) or []:
                            w=(c.get('state',{}).get('waiting') or c.get('state',{}).get('terminated') or {});why=w.get('reason') or why
                    raise Refused('The comparison on the '+side+' did not finish'+(' ('+why+')' if why else '')+'. If its Pod was rejected, check Pod Security; if the image could not be pulled, check the registry.')
                if status.get('succeeded'):
                    try:out=kubectl(s['context'],['logs','-n',s['namespace'],'job/'+name,'--tail=20'])
                    except Kubectl:raise Refused('The result of the comparison on the '+side+' could not be read.')
                    line=[l for l in out.splitlines() if l.startswith('STUDIO-VERIFY ')]
                    try:results[side]=json.loads(line[-1][len('STUDIO-VERIFY '):])
                    except (IndexError,ValueError):raise Refused('The comparison on the '+side+' gave no result.')
            if len(results)<2:
                if time.time()>deadline or STOP:raise Refused('The comparison did not finish in the time allowed.' if not STOP else 'The engine was stopped during the comparison.')
                time.sleep(3)
    finally:
        for side,s in started:
            try:kubectl(s['context'],['delete','job','-n',s['namespace'],name,'--ignore-not-found','--wait=false'])
            except Kubectl:receipt.setdefault('leftJobs',[]).append(side)
    a,b=results['source'],results['target']
    content=all(a.get(k)==b.get(k) for k in ('files','bytes','content'))
    unreadable=int(a.get('unreadable',0))+int(b.get('unreadable',0))
    meta=None if r.get('nonRoot') else a.get('meta')==b.get('meta')
    receipt['verification']={'source':a,'target':b,'contentMatches':content,'ownershipMatches':meta,'unreadable':unreadable}
    if unreadable:receipt['reason']=str(unreadable)+' files or folders could not be read, so the comparison is incomplete. Compare as root (with Pod Security relaxed for the copy) to read every file.'
    elif not content:receipt['reason']='The target does not match the source: '+('the number of files differs ('+str(a.get('files'))+' on the source, '+str(b.get('files'))+' on the target).' if a.get('files')!=b.get('files') else 'the files are the same in number but their contents differ.')+' Run the copy again, then compare.'
    else:
        receipt['status']='Passed'
        if meta is False:receipt['warning']='The contents match, but owners or modes of some files or folders differ between source and target.'
    if receipt.get('leftJobs'):receipt['warning']=(receipt.get('warning','')+' The comparison Job could not be removed on the '+' and '.join(receipt['leftJobs'])+': delete job '+name+' there.').strip()

def create_claim(r,facts):
    dst=r['target']
    claim={'apiVersion':'v1','kind':'PersistentVolumeClaim','metadata':{'name':dst['claim'],'namespace':dst['namespace'],'labels':{LABEL:r['copyId']},
        'annotations':{COPIED_FROM:r['source']['namespace']+'/'+r['source']['claim']}},
        'spec':{'storageClassName':r['createClass'],'accessModes':[m for m in facts['modes'] if m!='ReadOnlyMany'] or ['ReadWriteOnce'],'volumeMode':'Filesystem','resources':{'requests':{'storage':facts['size']}}}}
    try:created=json.loads(kubectl(dst['context'],['create','-f','-','-o','json'],json.dumps(claim)))
    except Kubectl as e:
        raise Refused('The target claim could not be created'+(': the data login is not allowed to (create the target login with "target").' if 'orbidden' in e.stderr else '. Check the StorageClass and quota on the target.'))
    return created['metadata']['uid']

def migrate_args(r,facts,delete_extraneous):
    src=r['source'];dst=r['target']
    args=['--source',src['claim'],'--source-context',src['context'],'--source-namespace',src['namespace'],
          '--dest',dst['claim'],'--dest-context',dst['context'],'--dest-namespace',dst['namespace'],
          '--strategies',r['strategy'],'--rsync-push','--id',r['operationId'],
          '--helm-timeout',r.get('helmTimeout','5m'),'--loadbalancer-timeout',r.get('loadBalancerTimeout','5m'),
          # Without a terminal pv-migrate reports how far the copy is only at this level; the engine reads it from the log.
          '--log-level','debug']
    if facts['live']:args.append('--ignore-mounted')
    if delete_extraneous:args.append('--dest-delete-extraneous-files')
    # A filesystem's own lost+found (ext4, as on vSphere volumes) is not application data, and only root can
    # read it: without this a non-root copy ends with rsync exit code 23. Excluded paths are never deleted on
    # the target either. --no-perms is repeated here because this flag replaces the values file's extra arguments.
    extra=['--exclude=/lost+found']
    if r.get('nonRoot'):
        args+=['--non-root','--helm-values',str(RESTRICTED_VALUES)];extra.append('--no-perms')
    args+=['--rsync-extra-args',' '.join(extra)]
    for f in r.get('valuesFiles') or []:args+=['--helm-values',f]
    return args

STOP=[]
REPORT=re.compile(rb'^\s*(?:\d\d:\d\d:\d\d\s+)?DBG\b.*progress\.percentage=')
def keep(stream,out,every=1.0):
    """Writes pv-migrate's output to the log. It reports progress for every file it sends: of those lines one a
    second is kept, and always the last, or a volume of many small files would fill the disk with its own log."""
    held=None;last=0.0
    def write(line):out.write(line);out.flush()
    for line in iter(stream.readline,b''):
        # rsync's closing line ("total size is …") is passed on as a report too; it is the size of everything, not how far the copy is.
        if REPORT.match(line) and b'total size is' not in line:
            if time.monotonic()-last>=every:write(line);last=time.monotonic();held=None
            else:held=line
            continue
        if held:write(held);held=None
        write(line)
    if held:write(held)

def run_migrate(binary,args,log,timeout):
    """Runs pv-migrate with its output in the log file. Returns (exit code, why it was stopped or None)."""
    with open(log,'ab') as out:
        out.write(('$ pv-migrate '+' '.join(args)+'\n').encode())
        out.flush()
        try:proc=subprocess.Popen([binary]+args,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL)
        except FileNotFoundError:raise Refused('pv-migrate is not installed where the engine runs.')
        pump=threading.Thread(target=keep,args=(proc.stdout,out),daemon=True);pump.start()
        try:
            deadline=time.time()+timeout
            while True:
                try:return proc.wait(timeout=0.5),None
                except subprocess.TimeoutExpired:
                    if not STOP and time.time()<deadline:continue
                why='stopped' if STOP else 'timeout'
                proc.send_signal(signal.SIGTERM)   # pv-migrate removes its temporary objects on SIGTERM
                try:proc.wait(timeout=180)
                except subprocess.TimeoutExpired:proc.kill();proc.wait()
                return proc.returncode,why
        finally:pump.join(timeout=15)   # the log is complete before it is read and closed

RSYNC_END=re.compile(r'rsync (?:error|warning): .*\(code (\d+)\)')
def rsync_codes(log):
    """The rsync exit codes the log reports. 24 means that files went away on the source between listing and
    copying them, which is what a running application does; everything else was copied."""
    try:text=Path(log).read_text(errors='replace')
    except OSError:return set()
    return {int(c) for c in RSYNC_END.findall(text)}

def files_vanished(log):
    """Whether files went away on the source during the copy. pv-migrate reports it as a warning and still succeeds."""
    try:text=Path(log).read_text(errors='replace')
    except OSError:return False
    return 'source files vanished' in text or 24 in rsync_codes(log)

PROGRESS_LINE=re.compile(r'^\s*(?:\d\d:\d\d:\d\d\s+)?DBG\b')
def tail(log,lines=40):
    """The end of the log without the progress reports, which would be all of it."""
    try:text=Path(log).read_text(errors='replace')
    except OSError:return []
    return [l[:400] for l in [x for x in re.split(r'[\r\n]+',text) if x.strip() and not PROGRESS_LINE.match(x)][-lines:]]

RSYNC_PROGRESS=re.compile(r'(?:^|\s)(\d{1,3}(?:,\d{3})+|\d+)\s+(100|\d{1,2})%')
POD_LINE=re.compile(r'(sshd pod is ready|Job pod is running)\b.*?\bpod=(\S+).*?\bnode=(\S+)')
def measured(log):
    """What the log says about the copy itself: how many bytes rsync went through, and the nodes its Pods ran on.
    With --rsync-push the rsync Job runs on the source and sshd on the target."""
    try:text=Path(log).read_text(errors='replace')
    except OSError:return {}
    out={};amount=None
    for line in re.split(r'[\r\n]+',text):
        m=RSYNC_PROGRESS.search(line)
        if m and 'DBG' in line and 'total size is' not in line:amount=max(amount or 0,int(m.group(1).replace(',','')))
        p=POD_LINE.search(line)
        if p:out.setdefault('nodes',{})['target' if p.group(1).startswith('sshd') else 'source']=p.group(3)[:253]
    if amount:out['bytes']=amount
    return out

def placement_values(r,log):
    """A values file that keeps the receiving Pod off the nodes the operator named, or None."""
    avoid=[n for n in (r.get('avoidTargetNodes') or [])]
    if not avoid:return None
    if len(avoid)>20 or not all(isinstance(n,str) and re.fullmatch(r'[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?',n) for n in avoid):raise Refused('Invalid copy request')
    path=Path(log).with_name('placement-values.json')   # JSON is YAML
    path.write_text(json.dumps({'sshd':{'affinity':{'nodeAffinity':{'requiredDuringSchedulingIgnoredDuringExecution':{'nodeSelectorTerms':[{'matchExpressions':[{'key':'kubernetes.io/hostname','operator':'NotIn','values':avoid}]}]}}}}}))
    return str(path)

def attempt(command,r,log,binary,journal,receipt,relaxed):
    try:
        validate_request(r)
        facts=preflight(r)
        receipt.update({'checks':facts['checks'],'sourceClaimUid':facts['sourceClaimUid'],'targetClaimUid':facts['targetClaimUid'],'size':facts['size'],'live':facts['live'],'sourceUsers':facts['sourceUsers'],'targetCreated':False})
        if command=='preflight':
            receipt['status']='Passed'
            return
        if facts['relax']:
            if not journal:raise Refused('Invalid copy request')
            relaxed.extend(facts['relax'])   # from here on execute() puts it back, whatever happens
            relax_pod_security(facts['relax'],journal)
        if command=='verify':
            receipt['status']='Failed'
            verify(r,receipt)
            return
        ours=facts['ours']
        if not facts['targetExists']:
            receipt['targetClaimUid']=create_claim(r,facts);receipt['targetCreated']=True;ours=True
        delete_extraneous=(r['phase']=='final' or bool(r.get('mirror'))) and ours
        args=migrate_args(r,facts,delete_extraneous)
        placement=placement_values(r,log)
        if placement:args+=['--helm-values',placement]
        receipt.update({'arguments':args,'deletedExtraneous':delete_extraneous,'status':'Failed'})
        t1=time.time();code,why=run_migrate(binary,args,log,int(r.get('timeoutSeconds',86400)))
        receipt['exitCode']=code;receipt['copySeconds']=round(time.time()-t1,1)
        receipt.update(measured(log))
        # Normal while the application runs; a final copy has no writer, so there a vanished file is a failure (below).
        gone=not why and files_vanished(log)
        if gone:receipt['vanished']=True
        if code and gone and r['phase']=='seed' and facts['live'] and rsync_codes(log)=={24}:code=0
        if why=='stopped':receipt['reason']='The engine was stopped during the copy, and the copy was stopped with it. Run it again; files already copied are not copied twice.'
        elif why:receipt['reason']='The copy did not finish in the time allowed and was stopped. If it could not remove its temporary objects, the next attempt names them.'
        elif code!=0:receipt['reason']='pv-migrate reported a failure. See the log.'+(' Without root, rsync exit code 23 usually means files or folders on the source that only their owner can read.' if r.get('nonRoot') else '')
        elif gone and r['phase']=='final':receipt['reason']='Files disappeared from the source during the final copy: something is still writing to the volume, although no Pod of this namespace uses the claim. Find and stop it, then run the final copy again.'
        else:
            # The copy only counts if both claims are still the ones that were checked.
            src=r['source'];dst=r['target']
            after_s=get(src['context'],['pvc','-n',src['namespace'],src['claim']]);after_t=get(dst['context'],['pvc','-n',dst['namespace'],dst['claim']])
            if not after_s or after_s['metadata']['uid']!=receipt['sourceClaimUid'] or not after_t or after_t['metadata']['uid']!=receipt['targetClaimUid']:
                receipt['reason']='A claim was replaced while the copy ran. Do not use the target copy.'
            elif r['phase']=='final' and users(src['context'],src['namespace'],src['claim']):
                receipt['reason']='A Pod started using the source claim during the final copy: the copy may be incomplete. Stop it and run the final copy again.'
            else:
                receipt['status']='Passed'
                if r['phase']=='final':
                    # The copy's own Pods take a moment to go. Until they are gone the volume is still attached for
                    # them, and the application could not have it on another node: the volume counts as moved only then.
                    try:left=users(dst['context'],dst['namespace'],dst['claim'],int(r.get('settleSeconds',90)))
                    except Refused:left=[]
                    if left:
                        receipt['held']=left[:10]
                        receipt['warning']=(receipt.get('warning','')+' ').lstrip()+'The copy is complete, but '+', '.join(left[:3])+' still '+('holds' if len(left)==1 else 'hold')+' the volume on the target. The bring-up waits until it is gone.'
    except Refused as e:
        if receipt['status']!='Failed':receipt['status']='Refused'
        receipt['reason']=str(e)
    except Exception as e:   # never leave the engine without a receipt
        receipt['status']='Failed' if receipt.get('arguments') or command=='verify' else 'Refused'
        receipt['reason']='Unexpected error: '+type(e).__name__

def execute(command,r,log,binary,journal=None):
    started=now();t0=time.time()
    receipt={'kind':'VolumeCopyResult','schemaVersion':1,'command':command,'copyId':r.get('copyId'),'phase':r.get('phase'),'operationId':r.get('operationId'),'startedAt':started,'status':'Refused','checks':[]}
    relaxed=[]
    try:attempt(command,r,log,binary,journal,receipt,relaxed)
    finally:
        if relaxed:
            receipt['podSecurity']=restore_pod_security(journal,relaxed)
            failed=[x for x in receipt['podSecurity'] if not x['restored']]
            if failed:receipt['warning']=(receipt.get('warning','')+' ').lstrip()+'Pod Security was not put back on '+', '.join(str(x['namespace'])+' ('+str(x['side'])+')' for x in failed)+'. '+' '.join(x.get('note','') for x in failed)
        receipt['finishedAt']=now();receipt['seconds']=round(time.time()-t0,1)
        if command=='copy' and log:receipt['logTail']=tail(log)
    return receipt

def main():
    p=argparse.ArgumentParser();p.add_argument('command',choices=['preflight','copy','verify','restore-pod-security']);p.add_argument('--request');p.add_argument('--journal');p.add_argument('--out',required=True);p.add_argument('--log');p.add_argument('--pv-migrate',default='pv-migrate')
    a=p.parse_args()
    signal.signal(signal.SIGTERM,lambda *_:STOP.append(1))
    if a.command=='restore-pod-security':
        if not a.journal:p.error('--journal is required')
        results=restore_pod_security(a.journal)
        with open(a.out,'w') as f:json.dump({'kind':'PodSecurityRestore','results':results},f)
        return 0 if results and not any(x['pending'] for x in results) else 1
    if not a.request:p.error('--request is required')
    try:r=json.loads(Path(a.request).read_text())
    except (OSError,ValueError):r={}
    if a.command=='copy' and not a.log:p.error('--log is required for copy')
    receipt=execute(a.command,r,a.log,a.pv_migrate,a.journal)
    tmp=a.out+'.tmp'
    with open(tmp,'w') as f:json.dump(receipt,f,indent=1)
    os.replace(tmp,a.out)
    return 0 if receipt['status']=='Passed' else 1

if __name__=='__main__':sys.exit(main())
