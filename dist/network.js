(function(root){
'use strict';
/*
 * The network plan of a group: every way the group is reached from outside its cluster, where that
 * points today and where it will point on the target, the DNS records that follow from it, and
 * what the group itself reaches for outside. From the source inventory, plus the addresses the
 * cutover's target check has seen. Read-only: the Studio switches no traffic and changes no DNS.
 *
 * An inventory holds objects, not traffic. What an application calls is only visible where it is
 * written down as an object (an ExternalName Service, a Service with hand-set endpoints, a mesh
 * ServiceEntry); everything else it calls is not in this plan.
 */
const E=root.MigrationEngine||(typeof require!=='undefined'?require('./engine.js'):null);
const WORKLOADS=['Deployment','StatefulSet','DaemonSet','CronJob','Job'];
const GATEWAY_API='gateway.networking.k8s.io',ISTIO='networking.istio.io',CONTOUR='projectcontour.io';
const ROUTES=['HTTPRoute','GRPCRoute','TLSRoute'];
// Annotations only one ingress controller reads: another controller ignores them without a word.
const CONTROLLER_ANNOTATIONS=[['nginx.ingress.kubernetes.io/','NGINX'],['nginx.org/','NGINX'],['traefik.ingress.kubernetes.io/','Traefik'],['haproxy.org/','HAProxy'],['haproxy-ingress.github.io/','HAProxy'],['alb.ingress.kubernetes.io/','AWS load balancer'],['ingress.kubernetes.io/','the source\'s ingress controller'],['projectcontour.io/','Contour'],['konghq.com/','Kong']];
const FIXED_ADDRESS=/(^|\/)(load-?balancer-?ips?|loadbalancerips?)$/i;

const nsOf=r=>r.metadata?.namespace||'default';
const groupOf=api=>api&&api.includes('/')?api.split('/')[0]:'';
const uniq=a=>[...new Set(a.filter(x=>typeof x==='string'&&x))];
const plural=(n,one,many)=>n+' '+(n===1?one:(many||one+'s'));
const list=(a,max=4)=>a.slice(0,max).join(', ')+(a.length>max?' and '+(a.length-max)+' more':'');
const seen=r=>Array.isArray(r.observedAddresses)?uniq(r.observedAddresses):[];
const isIp=a=>/^\d{1,3}(\.\d{1,3}){3}$/.test(a)||(a.includes(':')&&/^[0-9a-f:]+$/i.test(a));

/**
 * plan(source, members, options)
 *   members  resource ids of the group's workloads; the plan covers their namespaces
 *   options  targetAddresses: what the cutover's target check saw, [{namespace,kind,name,hosts,addresses}]
 */
function plan(sourceRaw,members,options={}){
 const source=E.normalize(sourceRaw).items,want=new Set(members||[]);
 const namespaces=[...new Set(source.filter(r=>WORKLOADS.includes(r.kind)&&want.has(E.id(r))).map(nsOf))].sort();
 const mine=r=>r.metadata?.namespace&&namespaces.includes(r.metadata.namespace);
 const on=new Map((Array.isArray(options.targetAddresses)?options.targetAddresses:[]).map(a=>[a.namespace+'/'+a.kind+'/'+a.name,uniq(a.addresses||[])]));
 const entries=[],warnings=[],outbound=[];
 // Whether this inventory was collected with addresses at all; an older or imported one has none.
 const observed=source.some(r=>Array.isArray(r.observedAddresses));
 const warn=(id,title,detail)=>warnings.push({id,title,detail});
 const entry=(r,how,o)=>{const id=nsOf(r)+'/'+r.kind+'/'+r.metadata.name,t=on.get(id);
  const e={id,namespace:nsOf(r),kind:r.kind,name:r.metadata.name,how,hosts:uniq(o.hosts||[]),ports:[...new Set((o.ports||[]).filter(p=>Number.isInteger(p)))],tls:uniq(o.tls||[]),class:o.class||null,source:o.source||seen(r),target:t&&t.length?t:null,notes:o.notes||[]};
  entries.push(e);return e;};

 for(const r of source){
  if(!mine(r))continue;const g=groupOf(r.apiVersion),ann=r.metadata?.annotations||{},where=nsOf(r)+'/'+r.metadata.name;
  if(r.kind==='Service'&&!g){
   const type=r.spec?.type||'ClusterIP',ports=(r.spec?.ports||[]).map(p=>p&&p.port);
   if(type==='LoadBalancer'){
    const fixed=uniq([r.spec.loadBalancerIP,...Object.entries(ann).filter(([k])=>FIXED_ADDRESS.test(k)).flatMap(([,v])=>String(v).split(','))].map(x=>x&&String(x).trim()));
    const notes=[];
    if(fixed.length){notes.push('asks for the address '+list(fixed));warn('fixed:'+where,'Fixed address on '+where,'This LoadBalancer Service asks for '+list(fixed)+'. On the target that address must be free and in a pool the target may use. While the source still holds it, the target cannot have it: either choose another address for the target, or plan the moment it changes hands.');}
    if(Array.isArray(r.spec.loadBalancerSourceRanges)&&r.spec.loadBalancerSourceRanges.length)notes.push('only lets in '+list(r.spec.loadBalancerSourceRanges.map(String),3));
    entry(r,'LoadBalancer',{ports,notes});
   }else if(type==='NodePort'){
    const np=(r.spec?.ports||[]).map(p=>p&&p.nodePort).filter(Number.isInteger);
    entry(r,'NodePort',{ports:np,source:[],notes:['reached on every node at port '+list(np.map(String))]});
    warn('nodeport:'+where,'Node ports on '+where,'This Service is reached on the nodes\' own addresses at port '+list(np.map(String))+'. The target\'s nodes have other addresses: whatever sends traffic there (an outside load balancer, a firewall rule) must be pointed at the target\'s nodes.');
   }else if(type==='ExternalName'&&r.spec?.externalName)outbound.push({namespace:nsOf(r),name:r.metadata.name,how:'ExternalName Service',to:String(r.spec.externalName)});
   else if(type==='ClusterIP'&&!r.spec?.selector&&r.spec?.clusterIP!=='None')outbound.push({namespace:nsOf(r),name:r.metadata.name,how:'Service with endpoints set by hand',to:'addresses in its Endpoints (not in the inventory)'});
  }
  else if(r.kind==='Ingress'){
   const hosts=(r.spec?.rules||[]).map(x=>x&&x.host),tls=(r.spec?.tls||[]).map(x=>x&&x.secretName),cls=r.spec?.ingressClassName||ann['kubernetes.io/ingress.class']||null;
   entry(r,'Ingress',{hosts:[...hosts,...(r.spec?.tls||[]).flatMap(x=>x&&x.hosts||[])],tls,class:cls,ports:[80,...(tls.length?[443]:[])]});
   const own=[...new Set(Object.keys(ann).map(k=>(CONTROLLER_ANNOTATIONS.find(([p])=>k.startsWith(p))||[])[1]).filter(Boolean))];
   const n=Object.keys(ann).filter(k=>CONTROLLER_ANNOTATIONS.some(([p])=>k.startsWith(p))).length;
   if(n)warn('annotations:'+where,'Controller-specific settings on Ingress '+where,plural(n,'annotation')+' on this Ingress '+(n===1?'is':'are')+' read only by '+list(own)+' (rewrites, timeouts, limits, authentication and the like). Another ingress controller on the target ignores them without an error: the route would work differently, or less protected. Carry each one over by hand.');
   const issuer=ann['cert-manager.io/cluster-issuer']||ann['cert-manager.io/issuer'];
   if(issuer)warn('issuer:'+where,'Certificate for Ingress '+where,'Its certificate is issued by cert-manager through '+(ann['cert-manager.io/cluster-issuer']?'ClusterIssuer ':'Issuer ')+issuer+'. The target needs cert-manager'+(ann['cert-manager.io/cluster-issuer']?' and that ClusterIssuer, which is cluster-scoped and not moved':'')+'. A certificate that is validated over HTTP can only be issued on the target once the host name points there; the Secret brought over from the source covers the time until then.');
  }
  else if(r.kind==='HTTPProxy'&&g===CONTOUR){
   const fqdn=r.spec?.virtualhost?.fqdn;if(!fqdn)continue;   // an included proxy has no host of its own
   entry(r,'HTTPProxy',{hosts:[fqdn],tls:[r.spec.virtualhost.tls?.secretName],class:r.spec?.ingressClassName||null,ports:[80,...(r.spec.virtualhost.tls?[443]:[])]});
  }
  else if(r.kind==='Gateway'&&g===GATEWAY_API){
   const ls=r.spec?.listeners||[];
   entry(r,'Gateway',{hosts:ls.map(l=>l&&l.hostname),ports:ls.map(l=>l&&l.port),tls:ls.flatMap(l=>(l&&l.tls?.certificateRefs||[]).map(c=>c&&c.name)),class:r.spec?.gatewayClassName||null});
  }
  else if(r.kind==='Gateway'&&g===ISTIO){
   const servers=r.spec?.servers||[];
   entry(r,'Mesh gateway',{hosts:servers.flatMap(s=>(s&&s.hosts||[]).map(h=>String(h).split('/').pop())),ports:servers.map(s=>s&&s.port?.number),tls:servers.map(s=>s&&s.tls?.credentialName),source:[],notes:['served by the mesh\'s ingress gateway ('+Object.entries(r.spec?.selector||{}).map(([k,v])=>k+'='+v).join(', ')+'), whose address is not part of this group']});
  }
  else if(r.kind==='ServiceEntry'&&g===ISTIO)for(const h of r.spec?.hosts||[])outbound.push({namespace:nsOf(r),name:r.metadata.name,how:'Mesh ServiceEntry',to:String(h)});
 }
 // Routes hang their host names on a gateway: the name is reached where that gateway is.
 for(const r of source){
  if(!mine(r))continue;const g=groupOf(r.apiVersion);
  if(ROUTES.includes(r.kind)&&g===GATEWAY_API){
   const hosts=uniq(r.spec?.hostnames||[]);if(!hosts.length)continue;
   for(const p of r.spec?.parentRefs||[]){const e=entries.find(x=>x.kind==='Gateway'&&x.how==='Gateway'&&x.name===p?.name&&x.namespace===(p?.namespace||nsOf(r)));
    if(e)e.hosts=uniq([...e.hosts,...hosts]);else entry(r,r.kind,{hosts,source:[],notes:['attached to Gateway '+(p?.namespace||nsOf(r))+'/'+p?.name+', which is not in this group\'s namespaces']});}
  }
  if(r.kind==='VirtualService'&&g===ISTIO){
   const gws=(r.spec?.gateways||[]).filter(x=>x&&x!=='mesh'),hosts=uniq(r.spec?.hosts||[]);if(!gws.length||!hosts.length)continue;
   for(const gw of gws){const [a,b]=String(gw).includes('/')?String(gw).split('/'):[nsOf(r),gw],e=entries.find(x=>x.how==='Mesh gateway'&&x.namespace===a&&x.name===b);
    if(e)e.hosts=uniq([...e.hosts.filter(h=>h!=='*'),...hosts]);else entry(r,'VirtualService',{hosts,source:[],notes:['bound to mesh gateway '+a+'/'+b+', which is not in this group\'s namespaces']});}
  }
 }
 entries.sort((a,b)=>a.id.localeCompare(b.id));

 // The DNS records that follow: one line per host name and entry point.
 const records=[];
 for(const e of entries)for(const host of e.hosts){
  if(host==='*')continue;
  const to=e.target;
  records.push({host,now:e.source,then:to,type:(to||e.source).some(a=>!isIp(a))?'CNAME':'A',through:e.id});
 }
 records.sort((a,b)=>a.host.localeCompare(b.host)||a.through.localeCompare(b.through));
 const shared=new Map();for(const r of records)shared.set(r.host,(shared.get(r.host)||0)+1);
 for(const [host,n] of shared)if(n>1)warn('shared:'+host,'Several entry points for '+host,host+' is served by '+n+' entry points of this group. Check which one its DNS record points at today.');
 const nameless=entries.filter(e=>!e.hosts.filter(h=>h!=='*').length&&(e.how==='LoadBalancer'||e.how==='NodePort'));
 if(nameless.length)warn('nameless','Reached by address',plural(nameless.length,'entry point')+' ha'+(nameless.length===1?'s':'ve')+' no host name in the inventory: '+list(nameless.map(e=>e.id),3)+'. Whoever uses '+(nameless.length===1?'it':'them')+' knows an address or a DNS name kept elsewhere; both must be changed to the target\'s address.');
 if(entries.length&&!observed)warn('unobserved','Today\'s addresses are not in this inventory','The source inventory was collected by an older collector, or imported, and holds no addresses. Collect the source inventory again to see where each entry point is reached today.');
 const tls=uniq(entries.flatMap(e=>e.tls.map(s=>e.namespace+'/'+s)));
 if(tls.length)warn('tls','TLS certificates','The entry points use the certificates in '+plural(tls.length,'Secret')+': '+list(tls)+'. They arrive when the Studio brings the group up with Velero; with GitOps or your own deployment you create them on the target. The Studio reads no Secrets, so it cannot check them or their expiry.');
 outbound.sort((a,b)=>(a.namespace+a.name).localeCompare(b.namespace+b.name));
 warn('outbound','Outbound addresses change','From the target the group\'s own calls come from other addresses. Firewalls, databases and partner systems that let the source\'s addresses in must let the target\'s in before the cutover. '+(outbound.length?'The inventory names '+plural(outbound.length,'outside destination')+' (listed below); ':'')+'what the application calls beyond what is written down as an object is not visible to the Studio.');
 return {namespaces,observed,entries,records,outbound,warnings,summary:{entries:entries.length,hosts:shared.size,outbound:outbound.length,known:entries.filter(e=>e.target).length}};
}

/** The DNS plan as CSV, for a change request. */
function csv(p){
 // A cell that begins like a formula is made plain text, so a spreadsheet does not run it.
 const q=v=>{const t=String(v??'');return '"'+(/^[=+\-@\t\r]/.test(t)?"'":'')+t.replace(/"/g,'""')+'"';};
 const rows=[['Host name','Record type','Points to now','Will point to','Entry point']];
 for(const r of p.records)rows.push([r.host,r.type,r.now.join(' ')||'unknown',r.then?r.then.join(' '):'known after the target check',r.through]);
 for(const e of p.entries)if(!e.hosts.filter(h=>h!=='*').length)rows.push(['(no host name)','',e.source.join(' ')||'unknown',e.target?e.target.join(' '):'known after the target check',e.id]);
 return rows.map(r=>r.map(q).join(',')).join('\r\n')+'\r\n';
}

root.MigrationNetwork={plan,csv};if(typeof module!=='undefined')module.exports=root.MigrationNetwork;
})(typeof window!=='undefined'?window:globalThis);
