"""collect.py must not export kubectl diagnostics or GitOps values that carry credentials."""
import json,os,subprocess,sys,tempfile,textwrap,unittest
from pathlib import Path
ROOT=Path(__file__).resolve().parent
FAKE=textwrap.dedent('''\
    #!/usr/bin/env python3
    import json,sys
    args=sys.argv[1:]
    def out(items):print(json.dumps({'items':items}));sys.exit(0)
    if 'version' in args:print(json.dumps({'serverVersion':{'gitVersion':'v1.33.1'}}));sys.exit(0)
    if 'api-resources' in args:print('routes.route.openshift.io\\nbuildconfigs.build.openshift.io\\nhelmreleases.helm.toolkit.fluxcd.io\\napplications.argoproj.io\\napplicationsets.argoproj.io\\nkustomizations.kustomize.toolkit.fluxcd.io');sys.stderr.write('error: unable to retrieve the complete list of server APIs: metrics.k8s.io/v1beta1: the server is currently unable to handle the request');sys.exit(1)
    if 'api-versions' in args:sys.stderr.write('Unable to connect to the server: dial tcp 10.0.0.5:6443: i/o timeout');sys.exit(1)
    kind=args[args.index('get')+1]
    if kind=='roles':sys.stderr.write('Error from server (Forbidden): roles is forbidden: User "admin@vsphere.local" cannot list SECRET_TOKEN at https://10.0.0.5:6443');sys.exit(1)
    if kind=='nodes':sys.stderr.write('Unable to connect to the server: dial tcp 10.0.0.5:6443: connection refused');sys.exit(1)
    if kind.startswith('helmreleases'):out([{'apiVersion':'helm.toolkit.fluxcd.io/v2','kind':'HelmRelease','metadata':{'name':'db','namespace':'app'},'spec':{'chart':{'spec':{'chart':'postgres'}},'values':{'auth':{'password':'HR_PLAINTEXT_PW'}},'postRenderers':[{'kustomize':{'patches':[{'patch':'HR_RENDER_PW'}]}}]}}])
    if kind.startswith('applications'):out([{'apiVersion':'argoproj.io/v1alpha1','kind':'Application','metadata':{'name':'web','namespace':'argocd'},'spec':{'source':{'repoURL':'https://git.example.com/web','helm':{'values':'apiKey: ARGO_PLAINTEXT_KEY','valuesObject':{'k':'ARGO_OBJECT_KEY'},'parameters':[{'name':'pw','value':'ARGO_PARAM'}],'releaseName':'web'}},'sources':[{'plugin':{'env':[{'name':'TOKEN','value':'ARGO_PLUGIN_ENV'}]}},{'kustomize':{'patches':[{'patch':'ARGO_KUSTOMIZE_PW'}]}}]}}])
    if kind.startswith('applicationsets'):out([{'apiVersion':'argoproj.io/v1alpha1','kind':'ApplicationSet','metadata':{'name':'set','namespace':'argocd'},'spec':{'generators':[{'list':{'elements':[{'token':'APPSET_ELEMENT_PW'}]}}],'templatePatch':'APPSET_PATCH_PW','template':{'spec':{'project':'default'}}}}])
    if kind.startswith('kustomizations'):out([{'apiVersion':'kustomize.toolkit.fluxcd.io/v1','kind':'Kustomization','metadata':{'name':'apps','namespace':'flux'},'spec':{'path':'./apps','patches':[{'patch':'FLUX_PATCH_PW'}],'postBuild':{'substitute':{'DB_PASSWORD':'FLUX_SUBST_PW'}}}}])
    if kind.startswith('routes.route'):out([{'apiVersion':'route.openshift.io/v1','kind':'Route','metadata':{'name':'web','namespace':'app'},'spec':{'host':'web.example.com','to':{'name':'web'},'tls':{'termination':'edge','key':'ROUTE_PRIVATE_KEY','certificate':'ROUTE_CERT','caCertificate':'ROUTE_CA','destinationCACertificate':'ROUTE_DEST_CA'}}}])
    if kind.startswith('buildconfigs.build'):out([{'apiVersion':'build.openshift.io/v1','kind':'BuildConfig','metadata':{'name':'web','namespace':'app'},'spec':{'triggers':[{'type':'GitHub','github':{'secret':'BC_HOOK_SECRET'}},{'type':'Generic','generic':{'secret':'BC_GENERIC_SECRET','allowEnv':True}}],'source':{'dockerfile':'FROM x\\nENV TOKEN=BC_DOCKERFILE_TOKEN','git':{'uri':'https://builder:BC_GIT_PASSWORD@git.example.com/acme/web.git','httpsProxy':'http://u:BC_PROXY_PW@proxy:3128'}},'strategy':{'type':'Docker','dockerStrategy':{'env':[{'name':'T','value':'BC_ENV_VALUE'}]}},'output':{'to':{'kind':'ImageStreamTag','name':'web:latest'}}}}])
    if kind=='deployments':out([{'apiVersion':'apps/v1','kind':'Deployment','metadata':{'name':'web','namespace':'app'},'spec':{'selector':{'matchExpressions':[{'key':'tier','operator':'In','values':['web']}]},'template':{'spec':{'containers':[{'name':'web','image':'nginx','env':[{'name':'PW','value':'ENV_PW'}]}]}}}}])
    if kind=='services':out([{'apiVersion':'v1','kind':'Service','metadata':{'name':'web','namespace':'app'},'spec':{'type':'LoadBalancer','ports':[{'port':443}]},'status':{'loadBalancer':{'ingress':[{'ip':'10.20.0.7'},{'hostname':'lb.example.com'},{'ip':'bad address; rm'}]},'conditions':[{'message':'SVC_STATUS_MESSAGE'}]}},{'apiVersion':'v1','kind':'Service','metadata':{'name':'db','namespace':'app'},'spec':{'type':'ClusterIP'},'status':{'loadBalancer':{'ingress':[{'ip':'10.9.9.9'}]}}}])
    if kind=='ingresses':out([{'apiVersion':'networking.k8s.io/v1','kind':'Ingress','metadata':{'name':'web','namespace':'app'},'spec':{'rules':[{'host':'web.example.com'}]},'status':{'loadBalancer':{'ingress':[{'ip':'10.20.0.8'}]}}},{'apiVersion':'networking.k8s.io/v1','kind':'Ingress','metadata':{'name':'new','namespace':'app'},'spec':{},'status':{'loadBalancer':{}}}])
    out([])
''')
class Collector(unittest.TestCase):
    def run_collector(self):
        tmp=tempfile.mkdtemp();kubectl=Path(tmp)/'kubectl';kubectl.write_text(FAKE);kubectl.chmod(0o755);output=Path(tmp)/'inventory.json'
        env={**os.environ,'PATH':tmp+os.pathsep+os.environ['PATH']}
        subprocess.run([sys.executable,'-I','-B',str(ROOT/'dist'/'collect.py'),'--context','admin@vsphere.local@10.0.0.5','--output',str(output)],env=env,check=True,capture_output=True,timeout=60)
        return output.read_text(),json.loads(output.read_text())
    def test_no_secrets_or_raw_diagnostics_exported(self):
        raw,inv=self.run_collector()
        for secret in ['ROUTE_PRIVATE_KEY','ROUTE_CERT','ROUTE_CA','ROUTE_DEST_CA','BC_HOOK_SECRET','BC_GENERIC_SECRET','BC_DOCKERFILE_TOKEN','BC_GIT_PASSWORD','BC_PROXY_PW','BC_ENV_VALUE','HR_RENDER_PW','ARGO_KUSTOMIZE_PW','APPSET_ELEMENT_PW','APPSET_PATCH_PW','FLUX_PATCH_PW','HR_PLAINTEXT_PW','ARGO_PLAINTEXT_KEY','ARGO_OBJECT_KEY','ARGO_PARAM','ARGO_PLUGIN_ENV','FLUX_SUBST_PW','ENV_PW','SECRET_TOKEN','admin@vsphere.local','10.0.0.5']:
            self.assertNotIn(secret,raw,secret+' leaked into the inventory')
        reasons={e['resource']:e['reason'] for e in inv['collection']['errors']}
        self.assertEqual(reasons['roles'],'Forbidden');self.assertEqual(reasons['nodes'],'Unreachable')
        self.assertEqual(reasons['api-resources'],'PartialDiscovery');self.assertEqual(reasons['api-versions'],'Timeout');self.assertFalse(inv['collection']['apiDiscoveryComplete'])
        self.assertIn('helmreleases.helm.toolkit.fluxcd.io',inv['collection']['queriedResources'],'partial discovery must still collect the kinds it lists')
    def test_useful_fields_are_kept(self):
        _,inv=self.run_collector();by={i['kind']:i for i in inv['items']}
        self.assertEqual(by['HelmRelease']['spec']['chart']['spec']['chart'],'postgres')
        self.assertEqual(by['Application']['spec']['source']['helm']['releaseName'],'web')
        self.assertEqual(by['Kustomization']['spec']['path'],'./apps')
        self.assertEqual(by['Deployment']['spec']['selector']['matchExpressions'][0]['values'],['web'],'selector values must survive')
        self.assertEqual(by['Route']['spec']['tls'],{'termination':'edge','certificate':'[redacted]','caCertificate':'[redacted]','destinationCACertificate':'[redacted]'},'a Route keeps that it has its own certificate, not the certificate or key')
        self.assertEqual(by['BuildConfig']['spec']['source']['git'],{'uri':'https://git.example.com/acme/web.git'})
        self.assertEqual(by['BuildConfig']['spec']['triggers'],[{'type':'GitHub','github':{}},{'type':'Generic','generic':{'allowEnv':True}}])
        self.assertEqual(by['BuildConfig']['spec']['output']['to']['name'],'web:latest')
        self.assertEqual(inv['collection']['collectorVersion'],'0.6.0')
    def test_only_the_addresses_of_entry_points_survive_from_status(self):
        raw,inv=self.run_collector();by={(i['kind'],i['metadata']['name']):i for i in inv['items']}
        self.assertEqual(by[('Service','web')]['observedAddresses'],['10.20.0.7','lb.example.com'],'what is not an address is dropped')
        self.assertNotIn('observedAddresses',by[('Service','db')],'only a LoadBalancer Service is reached from outside')
        self.assertEqual(by[('Ingress','web')]['observedAddresses'],['10.20.0.8'])
        self.assertEqual(by[('Ingress','new')]['observedAddresses'],[],'no address yet is known, not unknown')
        self.assertNotIn('status',by[('Service','web')]);self.assertNotIn('SVC_STATUS_MESSAGE',raw);self.assertNotIn('10.9.9.9',raw)
class Browser(unittest.TestCase):
    def test_engine_applies_the_same_redaction(self):
        script='''const E=require('./dist/engine.js');const inv=E.normalize({items:[
{kind:'HelmRelease',metadata:{name:'db'},spec:{values:{pw:'HR_PLAINTEXT_PW'},chart:{spec:{chart:'postgres'}}}},
{kind:'Application',metadata:{name:'web'},spec:{source:{helm:{values:'ARGO_PLAINTEXT_KEY',valuesObject:{k:'ARGO_OBJECT_KEY'}}},template:{spec:{sources:[{helm:{values:'TEMPLATE_KEY'}}]}}}},
{kind:'ApplicationSet',metadata:{name:'set'},spec:{template:{spec:{source:{plugin:{env:[{name:'T'}]}}}}}},
{kind:'Kustomization',metadata:{name:'apps'},spec:{patches:[{patch:'FLUX_PATCH_PW'}],postBuild:{substitute:{P:'FLUX_SUBST_PW'}},path:'./apps'}},
{kind:'ApplicationSet',metadata:{name:'gen'},spec:{generators:[{list:{elements:[{t:'APPSET_ELEMENT_PW'}]}}],templatePatch:'APPSET_PATCH_PW'}},
{kind:'HelmRelease',metadata:{name:'r'},spec:{postRenderers:[{kustomize:{patches:[{patch:'HR_RENDER_PW'}]}}]}},
{kind:'Application',metadata:{name:'k'},spec:{source:{kustomize:{patches:[{patch:'ARGO_KUSTOMIZE_PW'}]}}}},
{kind:'Route',metadata:{name:'web'},spec:{host:'web.example.com',tls:{termination:'reencrypt',key:'ROUTE_PRIVATE_KEY',certificate:'ROUTE_CERT',caCertificate:'ROUTE_CA',destinationCACertificate:'ROUTE_DEST_CA'}}},
{kind:'BuildConfig',metadata:{name:'web'},spec:{triggers:[{type:'GitHub',github:{secret:'BC_HOOK_SECRET'}},{type:'Generic',generic:{secret:'BC_GENERIC_SECRET'}}],source:{dockerfile:'ENV T=BC_DOCKERFILE_TOKEN',git:{uri:'ssh://git:BC_GIT_PASSWORD@git.example.com/acme/web.git',httpProxy:'http://u:BC_PROXY_PW@p'}}}}]});
process.stdout.write(JSON.stringify(inv.items));'''
        out=subprocess.run(['node','-e',script],cwd=ROOT,capture_output=True,text=True,check=True).stdout
        for secret in ['ROUTE_PRIVATE_KEY','ROUTE_CERT','ROUTE_CA','ROUTE_DEST_CA','BC_HOOK_SECRET','BC_GENERIC_SECRET','BC_DOCKERFILE_TOKEN','BC_GIT_PASSWORD','BC_PROXY_PW','HR_RENDER_PW','ARGO_KUSTOMIZE_PW','APPSET_ELEMENT_PW','APPSET_PATCH_PW','FLUX_PATCH_PW','HR_PLAINTEXT_PW','ARGO_PLAINTEXT_KEY','ARGO_OBJECT_KEY','TEMPLATE_KEY','FLUX_SUBST_PW','"env"']:self.assertNotIn(secret,out)
        self.assertIn('web.example.com',out);self.assertIn('reencrypt',out);self.assertIn('ssh://git.example.com/acme/web.git',out)
        self.assertIn('postgres',out);self.assertIn('./apps',out)
if __name__=='__main__':unittest.main()
