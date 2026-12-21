(function(root){
'use strict';
/*
 * Source profile for a migration to VKS. Read-only: from a source inventory this module works out
 * which platform the cluster is (OpenShift, Amazon EKS, VKS, or plain Kubernetes) and lists what
 * that platform provides that will not carry over to VKS as it is, per resource, with what to do
 * instead. Nothing here converts or moves anything.
 *
 * Severity follows the assessment: Blocker = does not work on VKS until replaced; Review = works
 * differently or needs a decision; Info = worth knowing, no action on the workload itself.
 */
const E=root.MigrationEngine||(typeof require!=='undefined'?require('./engine.js'):null);

const PLATFORMS={
 openshift:'Red Hat OpenShift',eks:'Amazon EKS',vks:'vSphere Kubernetes Service (VKS)',gke:'Google Kubernetes Engine',aks:'Azure Kubernetes Service',kubernetes:'Kubernetes',
};
// Namespaces that belong to the platform, not to applications: their objects are not findings.
const SYSTEM=/^(kube-system|kube-public|kube-node-lease|openshift|openshift-.*|amazon-cloudwatch|amazon-guardduty|aws-observability|karpenter|vmware-system-.*|tkg-system|tkg-.*|vks-system|tanzu-system.*|gatekeeper-system|cert-manager|velero|istio-system)$/;
const WORKLOADS=['Deployment','StatefulSet','DaemonSet','Job','CronJob','DeploymentConfig'];
// SecurityContextConstraints that ship with OpenShift; any other is the customer's own.
const STOCK_SCC=new Set(['anyuid','hostaccess','hostmount-anyuid','hostnetwork','hostnetwork-v2','node-exporter','nonroot','nonroot-v2','privileged','restricted','restricted-v2','machine-api-termination-handler','hostmount-anyuid-v2','privileged-genevalogging','insights-runtime-extractor-scc']);
// What an SCC grant amounts to in Pod Security Admission terms on VKS.
const SCC_LEVEL={anyuid:'baseline (the Pod may run as root)',nonroot:'restricted, with the image\'s own non-root user','nonroot-v2':'restricted, with the image\'s own non-root user',hostnetwork:'privileged (host network)','hostnetwork-v2':'privileged (host network)',
 hostaccess:'privileged (host access)','hostmount-anyuid':'privileged (host paths)',privileged:'privileged'};
// OLM packages that provide the platform itself rather than something an application team installed.
const PLATFORM_OPERATORS=[[/^(odf|ocs|mcg)-operator$/,'OpenShift Data Foundation storage'],[/^local-storage-operator$/,'local disks as volumes'],[/^lvms-operator$/,'LVM storage'],[/^metallb-operator$/,'load balancer addresses'],
 [/^sriov-network-operator$/,'SR-IOV networks'],[/^nfd$/,'node feature labels'],[/^gpu-operator(-certified)?$/,'NVIDIA GPUs'],[/^kubevirt-hyperconverged$/,'virtual machines (OpenShift Virtualization)'],
 [/^openshift-gitops-operator$/,'Argo CD'],[/^openshift-pipelines-operator(-rh)?$/,'Tekton pipelines'],[/^servicemeshoperator\d*$/,'service mesh'],[/^kiali(-ossm)?$/,'service mesh console'],[/^jaeger-product$/,'tracing'],
 [/^cluster-logging$/,'log collection'],[/^(elasticsearch-operator|loki-operator)$/,'log storage'],[/^redhat-oadp-operator$/,'backup (Velero)'],[/^(kubernetes-nmstate-operator|performance-addon-operator|ptp-operator)$/,'node configuration'],
 [/^(cert-manager|openshift-cert-manager-operator)$/,'certificates'],[/^(advanced-cluster-management|multicluster-engine|rhacs-operator|compliance-operator|file-integrity-operator)$/,'fleet management and security']];
const list=v=>Array.isArray(v)?v:[];
const group=r=>String(r.apiVersion||'').includes('/')?String(r.apiVersion).split('/')[0]:'';
const ns=r=>r.metadata.namespace||'';
const idOf=r=>(ns(r)?ns(r)+'/':'')+r.kind+'/'+r.metadata.name;
const annotations=r=>r.metadata.annotations&&typeof r.metadata.annotations==='object'?r.metadata.annotations:{};
const labels=r=>r.metadata.labels&&typeof r.metadata.labels==='object'?r.metadata.labels:{};
function podSpec(r){
 const s=r.spec||{};
 if(r.kind==='CronJob')return s.jobTemplate?.spec?.template?.spec||null;
 return s.template?.spec||null;
}
const containers=p=>[...list(p?.initContainers),...list(p?.containers)];
const plural=(n,one,many)=>`${n} ${n===1?one:many||one+'s'}`;

function detect(inv){
 const items=inv.items,apis=list(inv.collection?.apiVersions).map(String),version=String(inv.sourceVersion||'');
 const hasApi=g=>apis.some(a=>a.split('/')[0]===g)||items.some(r=>group(r)===g);
 const nodes=items.filter(r=>r.kind==='Node');
 const provider=p=>nodes.some(n=>String(n.spec?.providerID||'').startsWith(p+'://'));
 const nodeLabel=re=>nodes.some(n=>Object.keys(labels(n)).some(k=>re.test(k)));
 const hasNs=re=>items.some(r=>r.kind==='Namespace'&&re.test(r.metadata.name));
 const evidence=[];let id='kubernetes',confidence='low';
 const say=(text)=>evidence.push(text);
 if(hasApi('config.openshift.io')||hasApi('route.openshift.io')||hasApi('security.openshift.io')){
  id='openshift';confidence='high';say('The cluster serves OpenShift APIs (config.openshift.io, route.openshift.io or security.openshift.io).');
  if(hasNs(/^openshift-/))say('It has openshift- system namespaces.');
 } else if(hasNs(/^openshift-(apiserver|ingress|monitoring|operators)$/)){
  id='openshift';confidence='medium';say('It has OpenShift system namespaces, though no OpenShift API was listed in this inventory.');
 } else if(/-eks-/.test(version)||nodeLabel(/^eks\.amazonaws\.com\//)){
  id='eks';confidence='high';
  if(/-eks-/.test(version))say(`The Kubernetes version (${version}) is an EKS build.`);
  if(nodeLabel(/^eks\.amazonaws\.com\//))say('Nodes carry eks.amazonaws.com labels.');
 } else if(hasApi('vpcresources.k8s.aws')||hasApi('crd.k8s.amazonaws.com')){
  id='eks';confidence='medium';say('The cluster serves Amazon VPC CNI APIs (vpcresources.k8s.aws or crd.k8s.amazonaws.com).');
 } else if(nodeLabel(/^run\.tanzu\.vmware\.com\//)||hasApi('run.tanzu.vmware.com')||(hasNs(/^vmware-system-/)&&provider('vsphere'))){
  id='vks';confidence=nodeLabel(/^run\.tanzu\.vmware\.com\//)||hasApi('run.tanzu.vmware.com')?'high':'medium';
  say(nodeLabel(/^run\.tanzu\.vmware\.com\//)?'Nodes carry run.tanzu.vmware.com labels.':'It has vmware-system namespaces and vSphere nodes.');
 } else if(/-gke\./.test(version)||nodeLabel(/^cloud\.google\.com\/gke-/)){
  id='gke';confidence='high';say('The Kubernetes version or node labels are GKE\'s.');
 } else if(provider('azure')&&nodeLabel(/^kubernetes\.azure\.com\//)){
  id='aks';confidence='high';say('Nodes are Azure VMs with kubernetes.azure.com labels.');
 }
 if(id==='kubernetes')say('Nothing in the inventory marks a managed platform: treated as plain Kubernetes.');
 const infra=provider('aws')?'AWS':provider('vsphere')?'vSphere':provider('azure')?'Azure':provider('gce')?'Google Cloud':(provider('baremetalhost')||provider('metal3'))?'bare metal':null;
 if(infra)say(infra==='bare metal'?'Nodes are bare-metal hosts (no hypervisor or cloud under the cluster).':`Nodes run on ${infra}.`);
 if(!nodes.length)say('No nodes were in the inventory, so the infrastructure under the cluster is not known.');
 let label=PLATFORMS[id];
 if(id==='openshift'&&infra==='AWS')label+=' on AWS (ROSA or self-managed)';
 else if(id==='openshift'&&infra)label+=' on '+infra;
 else if(id==='kubernetes'&&infra)label+=' on '+infra;
 // OpenShift's version is in ClusterVersion status, which inventories omit; the update channel names the minor release.
 let platformVersion=null;
 if(id==='openshift'){const cv=items.find(r=>r.kind==='ClusterVersion'&&group(r)==='config.openshift.io');const m=/(\d+\.\d+)$/.exec(String(cv?.spec?.channel||''));if(m)platformVersion=m[1];}
 return {id,label,confidence,evidence,infrastructure:infra,kubernetesVersion:version&&version!=='Not supplied'&&version!=='unknown'?version:null,platformVersion};
}

function profile(raw){
 const inv=E.normalize(raw),items=inv.items,platform=detect(inv);
 const findings=[],coverage=[];
 const add=(r,severity,area,key,title,detail,action)=>findings.push({key,severity,area,title,detail,action,resource:r?idOf(r):null,namespace:r?(r.kind==='Namespace'?r.metadata.name:ns(r)||null):null,kind:r?r.kind:null,name:r?r.metadata.name:null});
 const app=r=>!SYSTEM.test(ns(r));
 const queried=list(inv.collection?.queriedResources).map(String);
 const read=name=>queried.includes(name);
 const fromCollector=queried.length>0;

 if(platform.id==='openshift')openshift(items.filter(app),items,add);
 if(platform.id==='eks'||platform.infrastructure==='AWS')aws(items.filter(app),items,add,platform);
 if(platform.id==='openshift'&&fromCollector&&!read('routes.route.openshift.io'))coverage.push('This inventory was collected without OpenShift\'s own kinds (Routes, DeploymentConfigs, ImageStreams, BuildConfigs, SecurityContextConstraints, operator Subscriptions). Collect the source again with this version to see them.');
 if(platform.id==='eks'&&fromCollector&&!read('targetgroupbindings.elbv2.k8s.aws')&&list(inv.collection?.apiVersions).some(a=>String(a).startsWith('elbv2.k8s.aws/')))coverage.push('This inventory was collected without the AWS Load Balancer Controller\'s kinds. Collect the source again with this version to see them.');
 if(platform.id==='eks')coverage.push('Only what is in the cluster is seen. IAM policies, EKS Pod Identity associations, security groups, and AWS services the applications call (RDS, S3, SQS and so on) are configured in AWS and must be checked there.');
 if(platform.id==='openshift')coverage.push('Secrets and ConfigMaps are not read, so certificates injected by the service CA into ConfigMaps, and pull secrets for the internal registry, are not listed.');
 if(platform.id==='gke'||platform.id==='aks')coverage.push(`There are no ${platform.label}-specific checks in this release. The general assessment of each workload still applies.`);
 if(platform.id==='kubernetes'&&platform.confidence==='low')coverage.push('No platform-specific checks apply. The general assessment of each workload still applies.');

 const order={Blocker:0,Review:1,Info:2};
 findings.sort((a,b)=>order[a.severity]-order[b.severity]||a.area.localeCompare(b.area)||a.title.localeCompare(b.title)||String(a.resource).localeCompare(String(b.resource)));
 // The same kind of finding on many resources is one line with a count.
 const groups=[];
 for(const f of findings){
  let g=groups.find(x=>x.key===f.key);
  if(!g){g={key:f.key,severity:f.severity,area:f.area,title:f.title,action:f.action,count:0,namespaces:[],resources:[]};groups.push(g);}
  g.count++;if(f.namespace&&!g.namespaces.includes(f.namespace))g.namespaces.push(f.namespace);
  if(g.resources.length<200)g.resources.push({resource:f.resource,detail:f.detail});
 }
 for(const g of groups)g.namespaces.sort();
 const count=s=>findings.filter(f=>f.severity===s).length;
 const byNamespace={};
 for(const f of findings)if(f.namespace){const n=byNamespace[f.namespace]||(byNamespace[f.namespace]={blockers:0,reviews:0,info:0});n[f.severity==='Blocker'?'blockers':f.severity==='Review'?'reviews':'info']++;}
 return {platform,summary:{blockers:count('Blocker'),reviews:count('Review'),info:count('Info'),findings:findings.length},groups,findings:findings.slice(0,5000),truncated:findings.length>5000,byNamespace,coverage};
}

function openshift(apps,all,add){
 const REGISTRY=/^(image-registry\.openshift-image-registry\.svc(\.cluster\.local)?(:\d+)?|default-route-openshift-image-registry\.[^/]+|docker-registry\.default\.svc(:\d+)?)\//;
 for(const r of apps){
  const g=group(r),a=annotations(r);
  if(r.kind==='Route'&&g==='route.openshift.io'){
   const s=r.spec||{},tls=s.tls&&typeof s.tls==='object'?s.tls:null,parts=[];
   parts.push(s.host?`host ${s.host}`:'host assigned by the OpenShift router (it will change)');
   if(s.path)parts.push(`path ${s.path}`);
   parts.push(tls?`TLS ${tls.termination||'edge'}`:'no TLS');
   if(tls?.certificate)parts.push('its own certificate');
   else if(tls&&tls.termination!=='passthrough')parts.push('the router\'s default certificate');
   if(list(s.alternateBackends).length)parts.push(`traffic split over ${list(s.alternateBackends).length+1} services`);
   if(s.wildcardPolicy==='Subdomain')parts.push('wildcard subdomain');
   const special=Object.keys(a).filter(k=>/^haproxy\.router\.openshift\.io\//.test(k)).map(k=>k.split('/')[1]);
   if(special.length)parts.push(`router settings: ${special.sort().join(', ')}`);
   const how=tls?.termination==='passthrough'?'TLS passthrough needs a Gateway API TLSRoute or a Contour HTTPProxy with tcpproxy.'
    :tls?.termination==='reencrypt'?'Re-encryption to the backend needs upstream TLS on the HTTPProxy or a backend TLS policy.':'';
   add(r,'Blocker','Traffic','ocp-route','Route has no equivalent object on VKS',parts.join(' · '),
    `Replace with an Ingress, a Gateway API HTTPRoute or a Contour HTTPProxy for service ${s.to?.name||'(not set)'}, and provide the certificate as a Secret (for example with cert-manager).${how?' '+how:''}`);
  }
  if(r.kind==='DeploymentConfig'&&g==='apps.openshift.io'){
   const s=r.spec||{},parts=[],triggers=list(s.triggers).map(t=>t?.type).filter(Boolean);
   if(triggers.includes('ImageChange'))parts.push('redeploys when an ImageStream tag changes');
   const st=s.strategy||{};
   parts.push(`strategy ${st.type||'Rolling'}`);
   const hooks=['pre','mid','post'].filter(h=>st.recreateParams?.[h]||st.rollingParams?.[h]);
   if(hooks.length)parts.push(`lifecycle hooks: ${hooks.join(', ')}`);
   if(st.type==='Custom')parts.push('custom deployer image');
   if(s.selector&&!s.selector.matchLabels&&typeof s.selector==='object')parts.push('plain label selector');
   add(r,'Blocker','Workloads','ocp-deploymentconfig','DeploymentConfig must become a Deployment',parts.join(' · '),
    'Rewrite as an apps/v1 Deployment. Image-change triggers and deployer lifecycle hooks have no Deployment equivalent: move them to the delivery pipeline, an init container or a Job.');
  }
  if(r.kind==='BuildConfig'&&g==='build.openshift.io'){
   const s=r.spec||{},type=s.strategy?.type||Object.keys(s.strategy||{}).find(k=>/Strategy$/.test(k))||'unknown';
   const to=s.output?.to?`${s.output.to.kind||''} ${s.output.to.name||''}`.trim():'no output';
   add(r,'Review','Builds','ocp-buildconfig','Image builds run on OpenShift',`${type} build · output ${to}`,
    'VKS does not build images. Move the build to your CI (for example Tekton, GitHub Actions or Jenkins) and push to Harbor.');
  }
  if(r.kind==='ImageStream'&&g==='image.openshift.io'){
   add(r,'Review','Images','ocp-imagestream','ImageStream tags are resolved by OpenShift',`${plural(list(r.spec?.tags).length,'tag')} defined`,
    'Reference the image directly by registry, repository and digest in the workload; ImageStreams do not exist on VKS.');
  }
  if(r.kind==='Service'){
   const cert=a['service.beta.openshift.io/serving-cert-secret-name']||a['service.alpha.openshift.io/serving-cert-secret-name'];
   if(cert)add(r,'Blocker','Security','ocp-serving-cert','Service certificate issued by OpenShift\'s service CA',`Secret ${cert}`,
    'The Secret will not be created on VKS. Issue the certificate with cert-manager and make clients trust that issuer instead of the service CA bundle.');
  }
  if(r.kind==='Namespace'&&a['openshift.io/node-selector'])add(r,'Review','Scheduling','ocp-namespace-selector','Namespace pins its Pods to nodes with a project node selector',a['openshift.io/node-selector'],
   'VKS has no project node selector. Put the node selector or affinity on the workloads, or use a separate node pool.');
  if((r.kind==='EgressFirewall'&&g==='k8s.ovn.org')||(r.kind==='EgressNetworkPolicy'&&g==='network.openshift.io'))add(r,'Review','Network','ocp-egress-firewall','Egress firewall is an OpenShift network feature',`${plural(list(r.spec?.egress).length,'rule')}`,
   'Express the rules as NetworkPolicy egress rules, Antrea policies or NSX distributed firewall rules on VKS.');
  if(WORKLOADS.includes(r.kind)){
   const p=podSpec(r),internal=[...new Set(containers(p).map(c=>String(c.image||'')).filter(i=>REGISTRY.test(i)))];
   if(internal.length)add(r,'Blocker','Images','ocp-internal-registry','Image is in the OpenShift internal registry',internal.slice(0,3).join(', ')+(internal.length>3?` and ${internal.length-3} more`:''),
    'The target cannot pull from the source cluster\'s internal registry. Copy the image to Harbor and reference it there.');
  }
 }
 // Operators are reported wherever their Subscription lives: OLM installs cluster-wide ones in
 // openshift-operators, and the applications depend on them all the same.
 for(const r of all){
  if(!(r.kind==='Subscription'&&group(r)==='operators.coreos.com'))continue;
  const s=r.spec||{},pkg=String(s.name||r.metadata.name),known=PLATFORM_OPERATORS.find(x=>x[0].test(pkg));
  if(known)add(r,'Review','Operators','ocp-platform-operator','OpenShift platform operator',`${pkg} (${known[1]})`,
   'This provides a platform capability, not an application. Check how VKS or VCF provides the same capability, and whether any workload depends on it.');
  else add(r,'Review','Operators','ocp-operator','Operator installed by OLM',`${pkg} from ${s.source||'an unknown catalog'}${s.channel?` · channel ${s.channel}`:''}`,
   'Install the operator on VKS from its upstream Helm chart or manifests (or a VKS add-on where one exists) before moving the custom resources it manages. Red Hat-only operators need an alternative.');
 }
 // EgressIP is cluster-scoped.
 for(const r of all)if(r.kind==='EgressIP'&&group(r)==='k8s.ovn.org')add(r,'Review','Network','ocp-egress-ip','Fixed egress IP is an OpenShift network feature',list(r.spec?.egressIPs).join(', ')||'addresses not listed',
  'External systems may allow-list these addresses. On VKS, egress addresses come from the NSX or Antrea egress configuration: plan the new addresses with the network team.');
 // Service accounts allowed to use an SCC, through a binding to the SCC's role or the SCC's own list.
 const grants=new Map();
 const grant=(scc,namespace,subject,via)=>{if(!namespace||SYSTEM.test(namespace))return;const k=`${namespace}/${subject}/${scc}`;if(!grants.has(k))grants.set(k,{scc,namespace,subject,via});};
 for(const r of all){
  if((r.kind==='RoleBinding'||r.kind==='ClusterRoleBinding')&&/^system:openshift:scc:/.test(String(r.roleRef?.name||''))){
   const scc=r.roleRef.name.slice('system:openshift:scc:'.length);
   for(const s of list(r.subjects))if(s?.kind==='ServiceAccount')grant(scc,s.namespace||ns(r),s.name,r);
  }
  if(r.kind==='SecurityContextConstraints'&&group(r)==='security.openshift.io'){
   for(const u of list(r.users)){const m=/^system:serviceaccount:([^:]+):(.+)$/.exec(String(u));if(m)grant(r.metadata.name,m[1],m[2],r);}
   if(!STOCK_SCC.has(r.metadata.name))add(r,'Review','Security','ocp-custom-scc','Custom SecurityContextConstraints',
    [r.allowPrivilegedContainer?'privileged containers':null,r.allowHostNetwork?'host network':null,r.allowHostPID?'host PID':null,list(r.allowedCapabilities).length?`capabilities ${list(r.allowedCapabilities).join(', ')}`:null,r.runAsUser?.type?`runAsUser ${r.runAsUser.type}`:null].filter(Boolean).join(' · ')||'no elevated permission read',
    'SCCs do not exist on VKS. Decide the Pod Security level for the namespaces that used it, and express finer rules with Gatekeeper or Kyverno if needed.');
  }
 }
 for(const g of grants.values()){
  if(g.scc==='restricted'||g.scc==='restricted-v2')continue;
  const level=SCC_LEVEL[g.scc];
  add({kind:'ServiceAccount',metadata:{name:g.subject,namespace:g.namespace}},'Review','Security','ocp-scc-grant','Service account relies on an SCC',`SCC ${g.scc}`,
   level?`On VKS the namespace's Pod Security level decides this for all its Pods: it needs ${level}. Set the level on the target namespace and put the security settings in the Pod spec.`
    :'Work out which permissions this SCC gave, then set the Pod Security level of the target namespace and the Pod\'s securityContext to match.');
 }
 // Without an SCC grant, OpenShift ran containers as a random user in the root group. Images built for
 // that may expect group 0 write access; on VKS they run as the image's own user.
 const noUser=apps.filter(r=>WORKLOADS.includes(r.kind)).filter(r=>{const p=podSpec(r);return p&&p.securityContext?.runAsUser===undefined&&containers(p).every(c=>c.securityContext?.runAsUser===undefined);});
 if(noUser.length)add(null,'Info','Security','ocp-random-uid','Workloads that set no user ran with a random user ID on OpenShift',`${plural(noUser.length,'workload')} set no runAsUser`,
  'On VKS these run as the user the image names (often root, which the restricted Pod Security level rejects). Check each image\'s user and set runAsUser and runAsNonRoot where needed.');
}

function aws(apps,all,add,platform){
 const eks=platform.id==='eks';
 const ECR=/^(\d{12}\.dkr\.ecr[.-][a-z0-9.-]+\.amazonaws\.com(\.cn)?|public\.ecr\.aws)\//;
 const AWS_HOST=/(^|\.)(amazonaws\.com(\.cn)?|aws\.dev|on\.aws)$/i;
 const SCHED=/^(eks\.amazonaws\.com\/|karpenter\.sh\/|karpenter\.k8s\.aws\/|alpha\.eksctl\.io\/|node\.kubernetes\.io\/instance-type$|beta\.kubernetes\.io\/instance-type$|topology\.ebs\.csi\.aws\.com\/|k8s\.io\/cloud-provider-aws$)/;
 const roleName=arn=>String(arn).split('/').pop()||'role';
 const classes=new Map(all.filter(r=>r.kind==='StorageClass').map(r=>[r.metadata.name,String(r.provisioner||'')]));
 const FAMILY=[[/^(ebs\.csi\.aws\.com|kubernetes\.io\/aws-ebs|ebs\.csi\.eks\.amazonaws\.com)$/,'EBS','Review','aws-ebs','Volume is an Amazon EBS disk','Choose a vSAN StorageClass on the target and copy the data (direct copy or Velero). The disk itself cannot move.'],
  [/^efs\.csi\.aws\.com$/,'EFS','Review','aws-efs','Volume is an Amazon EFS file system (shared)','Use vSAN File Services or NFS for ReadWriteMany on the target and copy the files. Access points and their POSIX user settings do not carry over.'],
  [/^fsx\.([a-z]+\.)?csi\.aws\.com$/,'FSx','Review','aws-fsx','Volume is an Amazon FSx file system','Choose a file-capable class on the target (vSAN File Services or NFS) and copy the data.'],
  [/^s3\.csi\.aws\.com$/,'S3','Blocker','aws-s3-mount','Volume mounts an S3 bucket (Mountpoint for S3)','There is no bucket-mount driver on VKS by default. Use an S3 client in the application against an S3-compatible store (for example vSAN object storage), or copy the objects to a file volume.']];
 for(const r of apps){
  const a=annotations(r),g=group(r);
  if(r.kind==='ServiceAccount'&&a['eks.amazonaws.com/role-arn'])add(r,'Blocker','Identity','aws-irsa','Service account assumes an IAM role (IRSA)',`role ${roleName(a['eks.amazonaws.com/role-arn'])}`,
   'On VKS the Pod gets no AWS credentials from this annotation. If the application still calls AWS, give it credentials another way (a Secret from a vault, or IAM Roles Anywhere); if the AWS service is being replaced, remove the dependency.');
  if(r.kind==='Service'){
   const lb=Object.keys(a).filter(k=>/^service\.beta\.kubernetes\.io\/aws-load-balancer-/.test(k)).map(k=>k.slice('service.beta.kubernetes.io/aws-load-balancer-'.length));
   if(r.spec?.type==='LoadBalancer'&&(lb.length||eks)){
    const cert=lb.includes('ssl-cert'),internal=a['service.beta.kubernetes.io/aws-load-balancer-scheme']==='internal'||a['service.beta.kubernetes.io/aws-load-balancer-internal']==='true';
    add(r,cert?'Blocker':'Review','Traffic',cert?'aws-lb-acm':'aws-lb','LoadBalancer Service is configured for an AWS load balancer'+(cert?' with an ACM certificate':''),
     (lb.length?`settings: ${lb.sort().join(', ')}`:'default Classic or Network Load Balancer')+(internal?' · internal':''),
     (cert?'TLS ends at the AWS load balancer with a certificate from ACM, which cannot be exported. Terminate TLS on VKS with your own certificate (Ingress, Gateway or in the application). ':'')
     +'The aws-load-balancer annotations are ignored on VKS: the Service gets an address from the NSX or Avi load balancer. Re-create source ranges, health checks and proxy protocol there if they matter, and plan the DNS change.');
   }
   const ext=r.spec?.type==='ExternalName'?String(r.spec.externalName||''):'';
   if(ext&&AWS_HOST.test(ext))add(r,'Review','Dependencies','aws-external-name','Service points at an AWS endpoint',ext.replace(/^[^.]+\./,'*.'),
    'The application depends on an AWS service. Decide whether it stays in AWS (then check reachability, latency, egress cost and credentials from VKS) or moves with the application.');
  }
  if(r.kind==='Ingress'){
   const alb=r.spec?.ingressClassName==='alb'||a['kubernetes.io/ingress.class']==='alb'||Object.keys(a).some(k=>/^alb\.ingress\.kubernetes\.io\//.test(k));
   if(alb){
    const keys=Object.keys(a).filter(k=>/^alb\.ingress\.kubernetes\.io\//.test(k)).map(k=>k.split('/')[1]),extras=[];
    if(keys.includes('certificate-arn'))extras.push('ACM certificate');
    if(keys.some(k=>/^auth-/.test(k)))extras.push('authentication at the load balancer (Cognito or OIDC)');
    if(keys.some(k=>/waf|shield/.test(k)))extras.push('AWS WAF or Shield');
    if(keys.includes('group.name'))extras.push('shared load balancer group');
    if(keys.some(k=>/^(actions|conditions)\./.test(k)))extras.push('custom listener rules');
    add(r,'Blocker','Traffic','aws-alb-ingress','Ingress is served by the AWS Load Balancer Controller (ALB)',extras.length?extras.join(' · '):`${plural(keys.length,'ALB annotation')}`,
     'Serve it on VKS with an ingress controller there (Contour, Istio gateway or another) and set its class. ALB annotations do not apply: certificates from ACM, authentication at the load balancer and WAF rules each need a replacement.');
   }
  }
  if(g==='elbv2.k8s.aws'&&r.kind==='TargetGroupBinding')add(r,'Blocker','Traffic','aws-tgb','Pods are registered in an AWS target group',`service ${r.spec?.serviceRef?.name||'(not set)'}`,
   'TargetGroupBinding only works with AWS load balancers. Expose the Service through a LoadBalancer Service or an ingress on VKS.');
  if(g==='vpcresources.k8s.aws'&&r.kind==='SecurityGroupPolicy')add(r,'Review','Network','aws-sg-pods','Pods get their own AWS security groups',`${plural(list(r.spec?.securityGroups?.groupIds).length,'security group')}`,
   'Security groups for Pods do not exist on VKS. Express the same rules as NetworkPolicy, Antrea policy or NSX distributed firewall rules.');
  if(r.kind==='PersistentVolumeClaim'){
   const prov=classes.get(r.spec?.storageClassName||'')||String(a['volume.kubernetes.io/storage-provisioner']||a['volume.beta.kubernetes.io/storage-provisioner']||'');
   const f=FAMILY.find(x=>x[0].test(prov));
   if(f)add(r,f[2],'Storage',f[3],f[4],`${r.spec?.resources?.requests?.storage||'size not set'} · class ${r.spec?.storageClassName||'(default)'}`,f[5]);
  }
  if(WORKLOADS.includes(r.kind)){
   const p=podSpec(r);if(!p)continue;
   const ecr=[...new Set(containers(p).map(c=>String(c.image||'')).filter(i=>ECR.test(i)))];
   const priv=ecr.filter(i=>!i.startsWith('public.ecr.aws/'));
   if(ecr.length)add(r,priv.length?'Blocker':'Review','Images',priv.length?'aws-ecr-private':'aws-ecr-public',priv.length?'Image is in a private Amazon ECR registry':'Image comes from Amazon ECR Public',
    (priv.length?priv:ecr).map(i=>i.replace(/^\d{12}\./,'<account>.')).slice(0,3).join(', ')+((priv.length?priv:ecr).length>3?` and ${(priv.length?priv:ecr).length-3} more`:''),
    priv.length?'EKS nodes pull from ECR with their IAM role; VKS nodes have none. Copy the image to Harbor and reference it there (or configure an ECR pull secret that is refreshed, which is harder to operate).'
     :'It can be pulled from VKS if the cluster can reach public.ecr.aws; copying it to Harbor removes the dependency.');
   const keys=new Set(Object.keys(p.nodeSelector||{}));
   for(const t of [...list(p.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms),...list(p.affinity?.nodeAffinity?.preferredDuringSchedulingIgnoredDuringExecution).map(x=>x?.preference)])for(const e of list(t?.matchExpressions))if(e?.key)keys.add(e.key);
   for(const t of list(p.tolerations))if(t?.key)keys.add(t.key);
   const awsKeys=[...keys].filter(k=>SCHED.test(k)).sort();
   // Zone names such as us-east-1a pin a Pod to an AWS availability zone.
   const zone=[p.nodeSelector?.['topology.kubernetes.io/zone'],p.nodeSelector?.['failure-domain.beta.kubernetes.io/zone']].find(z=>typeof z==='string'&&/^[a-z]{2}(-gov)?-[a-z]+-\d[a-z]$/.test(z));
   if(awsKeys.length||zone)add(r,'Blocker','Scheduling','aws-scheduling','Scheduling refers to AWS node groups, instance types or zones',[awsKeys.join(', '),zone?`zone ${zone}`:null].filter(Boolean).join(' · '),
    'No VKS node has these labels or zones, so the Pods would stay Pending. Replace them with the labels of the VKS node pool (or VKS zones) the workload should use, or remove them.');
  }
 }
 const karpenter=all.filter(r=>(group(r)==='karpenter.sh'&&(r.kind==='NodePool'||r.kind==='Provisioner'))||(group(r)==='karpenter.k8s.aws'));
 if(karpenter.length)add(null,'Info','Scheduling','aws-karpenter','Nodes are provisioned by Karpenter',`${plural(karpenter.length,'Karpenter object')}`,
  'Karpenter does not run on VKS. Size the VKS node pools for the workloads and use the VKS cluster autoscaler if nodes should scale.');
}

root.MigrationSourceProfile={profile,detect:raw=>detect(E.normalize(raw)),PLATFORMS};if(typeof module!=='undefined')module.exports=root.MigrationSourceProfile;
})(typeof window!=='undefined'?window:globalThis);
