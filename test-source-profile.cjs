'use strict';
const assert=require('node:assert/strict'),P=require('./dist/source-profile.js');
const meta=(name,namespace,extra={})=>({name,...(namespace?{namespace}:{}),...extra});
const node=(name,providerID,labels={})=>({apiVersion:'v1',kind:'Node',metadata:{name,labels},spec:{providerID}});
const nsObj=(name,annotations)=>({apiVersion:'v1',kind:'Namespace',metadata:{name,...(annotations?{annotations}:{})}});
const deploy=(namespace,name,pod,kind='Deployment',apiVersion='apps/v1')=>({apiVersion,kind,metadata:{name,namespace},spec:{replicas:1,selector:{matchLabels:{app:name}},template:{metadata:{labels:{app:name}},spec:pod}}});
const by=(p,key)=>p.findings.filter(f=>f.key===key);
const one=(p,key)=>{const f=by(p,key);assert.equal(f.length,1,`${key}: ${f.length}`);return f[0];};

// ---- OpenShift ----
const ocp={kind:'List',sourceVersion:'v1.27.6+f67aeb3',collection:{apiVersions:['v1','apps/v1','route.openshift.io/v1','config.openshift.io/v1'],queriedResources:['namespaces','routes.route.openshift.io']},items:[
 nsObj('openshift-ingress'),nsObj('shop',{'openshift.io/node-selector':'pool=shop'}),node('n1','aws:///eu-west-1a/i-0abc'),
 {apiVersion:'config.openshift.io/v1',kind:'ClusterVersion',metadata:{name:'version'},spec:{channel:'stable-4.14'}},
 {apiVersion:'route.openshift.io/v1',kind:'Route',metadata:meta('web','shop',{annotations:{'haproxy.router.openshift.io/timeout':'60s'}}),spec:{host:'shop.apps.example.com',path:'/api',to:{kind:'Service',name:'web'},alternateBackends:[{kind:'Service',name:'web-canary'}],tls:{termination:'reencrypt',certificate:'[redacted]'}}},
 {apiVersion:'route.openshift.io/v1',kind:'Route',metadata:meta('plain','shop'),spec:{to:{kind:'Service',name:'plain'}}},
 {apiVersion:'route.openshift.io/v1',kind:'Route',metadata:meta('pass','shop'),spec:{host:'p.example.com',to:{name:'tcp'},tls:{termination:'passthrough'}}},
 {apiVersion:'route.openshift.io/v1',kind:'Route',metadata:meta('console','openshift-console'),spec:{host:'console.example.com',to:{name:'console'}}},
 {apiVersion:'networking.istio.io/v1',kind:'Route',metadata:meta('other','shop'),spec:{}},
 {apiVersion:'apps.openshift.io/v1',kind:'DeploymentConfig',metadata:meta('legacy','shop'),spec:{replicas:1,selector:{app:'legacy'},triggers:[{type:'ConfigChange'},{type:'ImageChange'}],strategy:{type:'Recreate',recreateParams:{pre:{failurePolicy:'Abort'},post:{failurePolicy:'Ignore'}}},
   template:{metadata:{labels:{app:'legacy'}},spec:{containers:[{name:'c',image:'image-registry.openshift-image-registry.svc:5000/shop/legacy:latest'}]}}}},
 deploy('shop','web',{securityContext:{runAsUser:1001},containers:[{name:'c',image:'quay.io/acme/web:1'}]}),
 deploy('shop','worker',{containers:[{name:'c',image:'quay.io/acme/worker:1'}]}),
 deploy('openshift-monitoring','prometheus',{containers:[{name:'c',image:'image-registry.openshift-image-registry.svc:5000/openshift/prom:1'}]}),
 {apiVersion:'build.openshift.io/v1',kind:'BuildConfig',metadata:meta('web','shop'),spec:{strategy:{type:'Source',sourceStrategy:{}},output:{to:{kind:'ImageStreamTag',name:'web:latest'}}}},
 {apiVersion:'image.openshift.io/v1',kind:'ImageStream',metadata:meta('web','shop'),spec:{tags:[{name:'latest'},{name:'v1'}]}},
 {apiVersion:'image.openshift.io/v1',kind:'ImageStream',metadata:meta('cli','openshift'),spec:{}},
 {apiVersion:'operators.coreos.com/v1alpha1',kind:'Subscription',metadata:meta('amq-streams','shop'),spec:{name:'amq-streams',source:'redhat-operators',channel:'stable'}},
 {apiVersion:'messaging.knative.dev/v1',kind:'Subscription',metadata:meta('events','shop'),spec:{}},
 {apiVersion:'operators.coreos.com/v1alpha1',kind:'Subscription',metadata:meta('postgres','openshift-operators'),spec:{name:'crunchy-postgres-operator',source:'certified-operators',channel:'v5'}},
 {apiVersion:'operators.coreos.com/v1alpha1',kind:'Subscription',metadata:meta('odf','openshift-storage'),spec:{name:'odf-operator',source:'redhat-operators'}},
 {apiVersion:'v1',kind:'Service',metadata:meta('web','shop',{annotations:{'service.beta.openshift.io/serving-cert-secret-name':'web-tls'}}),spec:{ports:[{port:443}]}},
 {apiVersion:'k8s.ovn.org/v1',kind:'EgressFirewall',metadata:meta('default','shop'),spec:{egress:[{type:'Allow'},{type:'Deny'}]}},
 {apiVersion:'k8s.ovn.org/v1',kind:'EgressIP',metadata:meta('shop-egress'),spec:{egressIPs:['10.0.0.50']}},
 {apiVersion:'rbac.authorization.k8s.io/v1',kind:'RoleBinding',metadata:meta('anyuid','shop'),roleRef:{kind:'ClusterRole',name:'system:openshift:scc:anyuid'},subjects:[{kind:'ServiceAccount',name:'web'},{kind:'User',name:'alice'}]},
 {apiVersion:'rbac.authorization.k8s.io/v1',kind:'ClusterRoleBinding',metadata:meta('priv'),roleRef:{kind:'ClusterRole',name:'system:openshift:scc:privileged'},subjects:[{kind:'ServiceAccount',name:'agent',namespace:'shop'},{kind:'ServiceAccount',name:'sdn',namespace:'openshift-sdn'}]},
 {apiVersion:'rbac.authorization.k8s.io/v1',kind:'RoleBinding',metadata:meta('restricted','shop'),roleRef:{kind:'ClusterRole',name:'system:openshift:scc:restricted-v2'},subjects:[{kind:'ServiceAccount',name:'default'}]},
 {apiVersion:'security.openshift.io/v1',kind:'SecurityContextConstraints',metadata:meta('anyuid'),users:['system:serviceaccount:shop:web','system:serviceaccount:shop:batch'],allowPrivilegedContainer:false},
 {apiVersion:'security.openshift.io/v1',kind:'SecurityContextConstraints',metadata:meta('acme-scc'),users:['system:serviceaccount:shop:special'],allowPrivilegedContainer:true,allowHostNetwork:true,allowedCapabilities:['NET_ADMIN'],runAsUser:{type:'RunAsAny'}},
]};
let p=P.profile(ocp);
assert.deepEqual({id:p.platform.id,label:p.platform.label,confidence:p.platform.confidence,v:p.platform.platformVersion,infra:p.platform.infrastructure},{id:'openshift',label:'Red Hat OpenShift on AWS (ROSA or self-managed)',confidence:'high',v:'4.14',infra:'AWS'});
const routes=by(p,'ocp-route');
assert.deepEqual(routes.map(f=>f.resource).sort(),['shop/Route/pass','shop/Route/plain','shop/Route/web']);   // not the console's, not another API group's Route
const web=routes.find(f=>f.name==='web');
assert.equal(web.severity,'Blocker');
assert.equal(web.detail,'host shop.apps.example.com · path /api · TLS reencrypt · its own certificate · traffic split over 2 services · router settings: timeout');
assert.match(web.action,/service web,.*Re-encryption/);
assert.match(routes.find(f=>f.name==='plain').detail,/host assigned by the OpenShift router \(it will change\) · no TLS/);
assert.match(routes.find(f=>f.name==='pass').action,/TLSRoute/);
const dc=one(p,'ocp-deploymentconfig');
assert.equal(dc.resource,'shop/DeploymentConfig/legacy');
assert.equal(dc.detail,'redeploys when an ImageStream tag changes · strategy Recreate · lifecycle hooks: pre, post · plain label selector');
assert.equal(one(p,'ocp-internal-registry').resource,'shop/DeploymentConfig/legacy');   // the platform's own images are not reported
assert.equal(one(p,'ocp-buildconfig').detail,'Source build · output ImageStreamTag web:latest');
assert.equal(one(p,'ocp-imagestream').detail,'2 tags defined');
assert.deepEqual(by(p,'ocp-operator').map(f=>[f.resource,f.detail]),[['openshift-operators/Subscription/postgres','crunchy-postgres-operator from certified-operators · channel v5'],['shop/Subscription/amq-streams','amq-streams from redhat-operators · channel stable']]);   // cluster-wide operators count too
assert.deepEqual([one(p,'ocp-platform-operator').resource,one(p,'ocp-platform-operator').detail],['openshift-storage/Subscription/odf','odf-operator (OpenShift Data Foundation storage)']);
assert.equal(one(p,'ocp-serving-cert').detail,'Secret web-tls');
assert.equal(one(p,'ocp-namespace-selector').detail,'pool=shop');
assert.equal(one(p,'ocp-egress-firewall').detail,'2 rules');
assert.equal(one(p,'ocp-egress-ip').detail,'10.0.0.50');
const grants=by(p,'ocp-scc-grant').map(f=>[f.resource,f.detail]).sort();
assert.deepEqual(grants,[['shop/ServiceAccount/agent','SCC privileged'],['shop/ServiceAccount/batch','SCC anyuid'],['shop/ServiceAccount/special','SCC acme-scc'],['shop/ServiceAccount/web','SCC anyuid']]);   // once per account, no users, no system namespaces, no restricted
assert.match(by(p,'ocp-scc-grant').find(f=>f.name==='web').action,/baseline/);
assert.match(by(p,'ocp-scc-grant').find(f=>f.name==='special').action,/Work out which permissions/);
assert.equal(one(p,'ocp-custom-scc').detail,'privileged containers · host network · capabilities NET_ADMIN · runAsUser RunAsAny');
assert.equal(one(p,'ocp-random-uid').detail,'2 workloads set no runAsUser');   // worker and the DeploymentConfig; web sets one
assert.equal(by(p,'aws-irsa').length,0);
assert.deepEqual(p.summary,{blockers:6,reviews:13,info:1,findings:20});
assert.equal(p.findings[0].severity,'Blocker');assert.equal(p.findings.at(-1).severity,'Info');
const g=p.groups.find(x=>x.key==='ocp-route');
assert.deepEqual({count:g.count,ns:g.namespaces,n:g.resources.length,title:g.title},{count:3,ns:['shop'],n:3,title:'Route has no equivalent object on VKS'});
assert.deepEqual(p.byNamespace.shop,{blockers:6,reviews:9,info:0});
assert.ok(p.coverage.some(c=>/Secrets and ConfigMaps are not read/.test(c)));
assert.ok(!p.coverage.some(c=>/collected without OpenShift/.test(c)));
// An inventory from an older collector says what it lacks; an imported file (no collector record) does not claim that.
assert.ok(P.profile({...ocp,collection:{...ocp.collection,queriedResources:['namespaces']}}).coverage.some(c=>/collected without OpenShift/.test(c)));
assert.ok(!P.profile({...ocp,collection:{apiVersions:ocp.collection.apiVersions}}).coverage.some(c=>/collected without OpenShift/.test(c)));
// OpenShift recognised from its namespaces alone, with less confidence.
assert.deepEqual((x=>[x.id,x.confidence])(P.detect({items:[nsObj('openshift-apiserver'),nsObj('app')]})),['openshift','medium']);
const metal=P.detect({collection:{apiVersions:['config.openshift.io/v1']},items:[node('w0','baremetalhost:///openshift-machine-api/w0/1')]});
assert.deepEqual([metal.label,metal.infrastructure],['Red Hat OpenShift on bare metal','bare metal']);
assert.ok(metal.evidence.includes('Nodes are bare-metal hosts (no hypervisor or cloud under the cluster).'));

// ---- Amazon EKS ----
const eks={kind:'List',sourceVersion:'v1.29.3-eks-adc7111',collection:{apiVersions:['v1','elbv2.k8s.aws/v1beta1'],queriedResources:['namespaces','targetgroupbindings.elbv2.k8s.aws']},items:[
 nsObj('pay'),node('ip-10-0-1-5','aws:///us-east-1a/i-0123',{'eks.amazonaws.com/nodegroup':'ng-1'}),
 {apiVersion:'v1',kind:'ServiceAccount',metadata:meta('api','pay',{annotations:{'eks.amazonaws.com/role-arn':'arn:aws:iam::123456789012:role/pay-api-s3'}})},
 {apiVersion:'v1',kind:'ServiceAccount',metadata:meta('aws-node','kube-system',{annotations:{'eks.amazonaws.com/role-arn':'arn:aws:iam::123456789012:role/cni'}})},
 {apiVersion:'v1',kind:'Service',metadata:meta('api','pay',{annotations:{'service.beta.kubernetes.io/aws-load-balancer-type':'nlb','service.beta.kubernetes.io/aws-load-balancer-scheme':'internal','service.beta.kubernetes.io/aws-load-balancer-ssl-cert':'arn:aws:acm:us-east-1:123456789012:certificate/abc'}}),spec:{type:'LoadBalancer',ports:[{port:443}]}},
 {apiVersion:'v1',kind:'Service',metadata:meta('plain','pay'),spec:{type:'LoadBalancer',ports:[{port:80}]}},
 {apiVersion:'v1',kind:'Service',metadata:meta('internal','pay'),spec:{type:'ClusterIP',ports:[{port:80}]}},
 {apiVersion:'v1',kind:'Service',metadata:meta('db','pay'),spec:{type:'ExternalName',externalName:'paydb.cluster-abc123.us-east-1.rds.amazonaws.com'}},
 {apiVersion:'v1',kind:'Service',metadata:meta('partner','pay'),spec:{type:'ExternalName',externalName:'api.partner.example.com'}},
 {apiVersion:'networking.k8s.io/v1',kind:'Ingress',metadata:meta('api','pay',{annotations:{'alb.ingress.kubernetes.io/certificate-arn':'arn:aws:acm:x','alb.ingress.kubernetes.io/auth-type':'cognito','alb.ingress.kubernetes.io/wafv2-acl-arn':'arn:aws:wafv2:x','alb.ingress.kubernetes.io/scheme':'internet-facing'}}),spec:{ingressClassName:'alb',rules:[]}},
 {apiVersion:'networking.k8s.io/v1',kind:'Ingress',metadata:meta('nginx','pay'),spec:{ingressClassName:'nginx',rules:[]}},
 {apiVersion:'elbv2.k8s.aws/v1beta1',kind:'TargetGroupBinding',metadata:meta('api','pay'),spec:{serviceRef:{name:'api',port:80}}},
 {apiVersion:'vpcresources.k8s.aws/v1beta1',kind:'SecurityGroupPolicy',metadata:meta('db-access','pay'),spec:{securityGroups:{groupIds:['sg-1','sg-2']}}},
 {apiVersion:'storage.k8s.io/v1',kind:'StorageClass',metadata:meta('gp3'),provisioner:'ebs.csi.aws.com'},
 {apiVersion:'storage.k8s.io/v1',kind:'StorageClass',metadata:meta('shared'),provisioner:'efs.csi.aws.com'},
 {apiVersion:'storage.k8s.io/v1',kind:'StorageClass',metadata:meta('bucket'),provisioner:'s3.csi.aws.com'},
 {apiVersion:'storage.k8s.io/v1',kind:'StorageClass',metadata:meta('fsx'),provisioner:'fsx.csi.aws.com'},
 {apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:meta('data','pay'),spec:{storageClassName:'gp3',resources:{requests:{storage:'50Gi'}}}},
 {apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:meta('files','pay'),spec:{storageClassName:'shared',resources:{requests:{storage:'5Gi'}}}},
 {apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:meta('objects','pay'),spec:{storageClassName:'bucket',resources:{requests:{storage:'1Gi'}}}},
 {apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:meta('lustre','pay'),spec:{storageClassName:'fsx',resources:{requests:{storage:'1200Gi'}}}},
 {apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:meta('legacy','pay',{annotations:{'volume.kubernetes.io/storage-provisioner':'kubernetes.io/aws-ebs'}}),spec:{resources:{requests:{storage:'8Gi'}}}},
 {apiVersion:'v1',kind:'PersistentVolumeClaim',metadata:meta('nfs','pay'),spec:{storageClassName:'nfs-client',resources:{requests:{storage:'8Gi'}}}},
 deploy('pay','api',{nodeSelector:{'eks.amazonaws.com/nodegroup':'ng-1','topology.kubernetes.io/zone':'us-east-1a',team:'pay'},tolerations:[{key:'karpenter.sh/disruption',operator:'Exists'},{key:'dedicated',operator:'Exists'}],
   affinity:{nodeAffinity:{requiredDuringSchedulingIgnoredDuringExecution:{nodeSelectorTerms:[{matchExpressions:[{key:'node.kubernetes.io/instance-type',operator:'In',values:['m5.large']}]}]}}},
   initContainers:[{name:'i',image:'public.ecr.aws/docker/library/busybox:1'}],containers:[{name:'c',image:'123456789012.dkr.ecr.us-east-1.amazonaws.com/pay/api:1.2'}]}),
 deploy('pay','tools',{containers:[{name:'c',image:'public.ecr.aws/acme/tools:1'}]}),
 deploy('pay','clean',{nodeSelector:{team:'pay'},containers:[{name:'c',image:'ghcr.io/acme/clean:1'}]}),
 {apiVersion:'batch/v1',kind:'CronJob',metadata:meta('report','pay'),spec:{schedule:'0 1 * * *',jobTemplate:{spec:{template:{spec:{containers:[{name:'c',image:'123456789012.dkr.ecr.eu-west-1.amazonaws.com/pay/report:3'}]}}}}}},
 deploy('kube-system','coredns',{containers:[{name:'c',image:'602401143452.dkr.ecr.us-east-1.amazonaws.com/eks/coredns:v1'}]}),
 {apiVersion:'karpenter.sh/v1',kind:'NodePool',metadata:meta('default'),spec:{}},{apiVersion:'karpenter.k8s.aws/v1',kind:'EC2NodeClass',metadata:meta('default'),spec:{}},
]};
p=P.profile(eks);
assert.deepEqual([p.platform.id,p.platform.label,p.platform.confidence,p.platform.kubernetesVersion],['eks','Amazon EKS','high','v1.29.3-eks-adc7111']);
const irsa=one(p,'aws-irsa');   // kube-system's own role is not an application finding
assert.deepEqual([irsa.resource,irsa.severity,irsa.detail],['pay/ServiceAccount/api','Blocker','role pay-api-s3']);
assert.ok(!JSON.stringify(p).includes('123456789012'),'AWS account IDs are not repeated in the profile');
const acm=one(p,'aws-lb-acm');
assert.deepEqual([acm.resource,acm.severity,acm.detail],['pay/Service/api','Blocker','settings: scheme, ssl-cert, type · internal']);
assert.match(acm.action,/ACM, which cannot be exported/);
assert.deepEqual([one(p,'aws-lb').resource,one(p,'aws-lb').severity,one(p,'aws-lb').detail],['pay/Service/plain','Review','default Classic or Network Load Balancer']);
assert.deepEqual([one(p,'aws-external-name').resource,one(p,'aws-external-name').detail],['pay/Service/db','*.cluster-abc123.us-east-1.rds.amazonaws.com']);
const alb=one(p,'aws-alb-ingress');
assert.deepEqual([alb.resource,alb.detail],['pay/Ingress/api','ACM certificate · authentication at the load balancer (Cognito or OIDC) · AWS WAF or Shield']);
assert.equal(one(p,'aws-tgb').detail,'service api');
assert.equal(one(p,'aws-sg-pods').detail,'2 security groups');
assert.deepEqual(by(p,'aws-ebs').map(f=>f.name).sort(),['data','legacy']);
assert.equal(one(p,'aws-efs').name,'files');assert.equal(one(p,'aws-fsx').name,'lustre');
assert.deepEqual([one(p,'aws-s3-mount').name,one(p,'aws-s3-mount').severity],['objects','Blocker']);
assert.deepEqual(by(p,'aws-ecr-private').map(f=>f.resource).sort(),['pay/CronJob/report','pay/Deployment/api']);
assert.equal(by(p,'aws-ecr-private').find(f=>f.name==='api').detail,'<account>.dkr.ecr.us-east-1.amazonaws.com/pay/api:1.2');
assert.deepEqual([one(p,'aws-ecr-public').resource,one(p,'aws-ecr-public').severity],['pay/Deployment/tools','Review']);
const sched=one(p,'aws-scheduling');
assert.deepEqual([sched.resource,sched.detail],['pay/Deployment/api','eks.amazonaws.com/nodegroup, karpenter.sh/disruption, node.kubernetes.io/instance-type · zone us-east-1a']);
assert.equal(one(p,'aws-karpenter').detail,'2 Karpenter objects');
assert.ok(p.coverage.some(c=>/configured in AWS and must be checked there/.test(c)));
assert.equal(by(p,'ocp-route').length,0);
// EKS recognised by the VPC CNI's API alone; AWS findings also apply to self-managed Kubernetes on AWS, without the bare LoadBalancer note.
assert.deepEqual((x=>[x.id,x.confidence])(P.detect({collection:{apiVersions:['vpcresources.k8s.aws/v1beta1']},items:[nsObj('a')]})),['eks','medium']);
const selfManaged=P.profile({items:[node('n','aws:///us-east-1a/i-1'),...eks.items.filter(i=>i.kind==='Service'||i.kind==='ServiceAccount')]});
assert.deepEqual([selfManaged.platform.id,selfManaged.platform.label],['kubernetes','Kubernetes on AWS']);
assert.equal(by(selfManaged,'aws-irsa').length,1);assert.equal(by(selfManaged,'aws-lb').length,0);assert.equal(by(selfManaged,'aws-lb-acm').length,1);

// ---- VKS, other clouds, plain Kubernetes ----
p=P.profile({sourceVersion:'v1.33.1+vmware.1',items:[node('n','vsphere://4210',{'run.tanzu.vmware.com/tkr':'v1.33.1'}),nsObj('vmware-system-csi'),deploy('app','web',{containers:[{name:'c',image:'r/web:1'}]})]});
assert.deepEqual([p.platform.id,p.platform.confidence,p.summary.findings,p.coverage.length],['vks','high',0,0]);
assert.deepEqual((x=>[x.id,x.confidence])(P.detect({items:[node('n','vsphere://1'),nsObj('vmware-system-auth')]})),['vks','medium']);
p=P.profile({sourceVersion:'v1.30.1-gke.100',items:[nsObj('a')]});
assert.equal(p.platform.id,'gke');assert.match(p.coverage[0],/no Google Kubernetes Engine-specific checks/);
assert.equal(P.detect({items:[node('n','azure:///subscriptions/x',{'kubernetes.azure.com/cluster':'c'})]}).id,'aks');
p=P.profile({items:[node('n','vsphere://1'),deploy('app','web',{containers:[{name:'c',image:'r/web:1'}]})]});
assert.deepEqual([p.platform.id,p.platform.label,p.platform.confidence,p.summary.findings],['kubernetes','Kubernetes on vSphere','low',0]);
p=P.profile({items:[nsObj('a')]});
assert.deepEqual([p.platform.label,p.platform.kubernetesVersion],['Kubernetes',null]);
assert.ok(p.platform.evidence.some(e=>/No nodes were in the inventory/.test(e)));
assert.throws(()=>P.profile({nope:1}),/Expected a Kubernetes List/);
console.log('source profile ok');
