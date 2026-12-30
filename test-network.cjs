const assert=require('assert');
const N=require('./dist/network.js');
const meta=(ns,name,extra={})=>({namespace:ns,name,...extra});
const dep=(ns,name)=>({apiVersion:'apps/v1',kind:'Deployment',metadata:meta(ns,name),spec:{template:{spec:{containers:[{name:'c',image:'a:1'}]}}}});
const svc=(ns,name,spec,extra={})=>({apiVersion:'v1',kind:'Service',metadata:meta(ns,name,extra.metadata),spec:{selector:{app:name},ports:[{port:443}],...spec},...(extra.seen?{observedAddresses:extra.seen}:{})});
const ing=(ns,name,spec,ann,seen)=>({apiVersion:'networking.k8s.io/v1',kind:'Ingress',metadata:meta(ns,name,ann?{annotations:ann}:{}),spec,...(seen?{observedAddresses:seen}:{})});
const inv=items=>({kind:'List',items});
const members=['shop/Deployment/web'];
const base=[dep('shop','web'),dep('other','x')];
const W=(p,id)=>p.warnings.find(w=>w.id===id);
const Entry=(p,id)=>p.entries.find(e=>e.id===id);

// ---- a group nobody reaches from outside: no entry points, and the outbound note stays
let p=N.plan(inv([...base,svc('shop','web',{})]),members);
assert.deepStrictEqual([p.namespaces,p.entries,p.records,p.summary.entries],[['shop'],[],[],0]);
assert.deepStrictEqual(p.warnings.map(w=>w.id),['outbound']);

// ---- LoadBalancer Service: today's address from the inventory, the target's from the cutover's check
const lb=svc('shop','web',{type:'LoadBalancer'},{seen:['10.20.0.7']});
p=N.plan(inv([...base,lb,svc('other','x',{type:'LoadBalancer'},{seen:['10.9.9.9']})]),members);
assert.deepStrictEqual(p.entries.map(e=>e.id),['shop/Service/web'],'only the group\'s namespaces');
let e=Entry(p,'shop/Service/web');assert.deepStrictEqual([e.how,e.source,e.target,e.ports],['LoadBalancer',['10.20.0.7'],null,[443]]);
assert.match(W(p,'nameless').detail,/^1 entry point has no host name in the inventory: shop\/Service\/web/);
assert.strictEqual(p.observed,true);assert.strictEqual(W(p,'unobserved'),undefined);
p=N.plan(inv([...base,lb]),members,{targetAddresses:[{namespace:'shop',kind:'Service',name:'web',addresses:['10.30.0.4']},{namespace:'shop',kind:'Ingress',name:'web',addresses:['1.1.1.1']}]});
assert.deepStrictEqual(Entry(p,'shop/Service/web').target,['10.30.0.4']);assert.strictEqual(p.summary.known,1);
// An inventory from an older collector has no addresses, and the plan says so instead of showing none.
p=N.plan(inv([...base,svc('shop','web',{type:'LoadBalancer'})]),members);
assert.strictEqual(p.observed,false);assert.match(W(p,'unobserved').detail,/Collect the source inventory again/);

// ---- a fixed address is a clash waiting to happen
p=N.plan(inv([...base,svc('shop','web',{type:'LoadBalancer',loadBalancerIP:'10.20.0.50',loadBalancerSourceRanges:['192.168.0.0/16']},{seen:['10.20.0.50']})]),members);
assert.match(W(p,'fixed:shop/web').detail,/asks for 10\.20\.0\.50/);assert.match(W(p,'fixed:shop/web').detail,/While the source still holds it, the target cannot have it/);
assert.deepStrictEqual(Entry(p,'shop/Service/web').notes,['asks for the address 10.20.0.50','only lets in 192.168.0.0/16']);
p=N.plan(inv([...base,svc('shop','web',{type:'LoadBalancer'},{metadata:{annotations:{'metallb.universe.tf/loadBalancerIPs':'10.1.1.1, 10.1.1.2','unrelated/ips':'9.9.9.9'}}})]),members);
assert.match(W(p,'fixed:shop/web').detail,/10\.1\.1\.1, 10\.1\.1\.2/);assert.doesNotMatch(W(p,'fixed:shop/web').detail,/9\.9\.9\.9/);

// ---- NodePort: reached on the nodes
p=N.plan(inv([...base,svc('shop','web',{type:'NodePort',ports:[{port:80,nodePort:30080}]})]),members);
assert.deepStrictEqual([Entry(p,'shop/Service/web').how,Entry(p,'shop/Service/web').ports],['NodePort',[30080]]);assert.match(W(p,'nodeport:shop/web').detail,/port 30080/);

// ---- Ingress: hosts become DNS records; controller-only annotations and issuers are called out
const web=ing('shop','web',{ingressClassName:'nginx',rules:[{host:'shop.example.com'},{host:'api.example.com'}],tls:[{secretName:'shop-tls',hosts:['shop.example.com']}]},{'nginx.ingress.kubernetes.io/rewrite-target':'/','nginx.ingress.kubernetes.io/auth-url':'https://sso','cert-manager.io/cluster-issuer':'letsencrypt','note':'x'},['10.20.0.8']);
p=N.plan(inv([...base,web]),members,{targetAddresses:[{namespace:'shop',kind:'Ingress',name:'web',addresses:['10.30.0.9']}]});
e=Entry(p,'shop/Ingress/web');assert.deepStrictEqual([e.hosts,e.class,e.tls,e.ports],[['shop.example.com','api.example.com'],'nginx',['shop-tls'],[80,443]]);
assert.deepStrictEqual(p.records,[{host:'api.example.com',now:['10.20.0.8'],then:['10.30.0.9'],via:null,type:'A',through:'shop/Ingress/web'},{host:'shop.example.com',now:['10.20.0.8'],then:['10.30.0.9'],via:null,type:'A',through:'shop/Ingress/web'}]);
assert.deepStrictEqual([W(p,'annotations:shop/web').level,W(p,'tls').level,W(p,'outbound').level,p.summary.act,p.summary.own],['act','know','know',2,1]);
assert.match(W(p,'annotations:shop/web').detail,/^2 annotations on this Ingress are read only by NGINX/);
assert.match(W(p,'issuer:shop/web').detail,/ClusterIssuer letsencrypt/);assert.match(W(p,'issuer:shop/web').detail,/cluster-scoped and not moved/);
assert.match(W(p,'tls').detail,/1 Secret: shop\/shop-tls/);assert.match(W(p,'tls').detail,/The Studio reads no Secrets/);
assert.strictEqual(W(p,'nameless'),undefined);
// A load balancer known by name is a CNAME.
p=N.plan(inv([...base,ing('shop','web',{rules:[{host:'shop.example.com'}]},null,['lb-1.elb.example.com'])]),members);
assert.strictEqual(p.records[0].type,'CNAME');assert.strictEqual(p.records[0].then,null);
p=N.plan(inv([...base,ing('shop','one',{rules:[{host:'a.example.com'}]},{'traefik.ingress.kubernetes.io/router.middlewares':'x'},[])]),members);
assert.match(W(p,'annotations:shop/one').detail,/^1 annotation on this Ingress is read only by Traefik/);

// ---- Contour, Gateway API and a mesh
const proxy={apiVersion:'projectcontour.io/v1',kind:'HTTPProxy',metadata:meta('shop','web'),spec:{virtualhost:{fqdn:'shop.example.com',tls:{secretName:'shop-tls'}},routes:[]},observedAddresses:['10.20.0.8']};
const child={apiVersion:'projectcontour.io/v1',kind:'HTTPProxy',metadata:meta('shop','child'),spec:{routes:[]}};
p=N.plan(inv([...base,proxy,child,web]),members);
assert.deepStrictEqual(p.entries.map(x=>x.id),['shop/HTTPProxy/web','shop/Ingress/web'],'an included proxy has no host of its own');
assert.match(W(p,'shared:shop.example.com').detail,/served by 2 entry points/);assert.strictEqual(p.summary.hosts,2);
const gw={apiVersion:'gateway.networking.k8s.io/v1',kind:'Gateway',metadata:meta('shop','gw'),spec:{gatewayClassName:'istio',listeners:[{port:443,hostname:'*.example.com',tls:{certificateRefs:[{name:'wild'}]}}]},observedAddresses:['10.20.0.9']};
const route=(ns,name,parent,hosts)=>({apiVersion:'gateway.networking.k8s.io/v1',kind:'HTTPRoute',metadata:meta(ns,name),spec:{parentRefs:[parent],hostnames:hosts}});
p=N.plan(inv([...base,gw,route('shop','r',{name:'gw'},['shop.example.com']),route('shop','far',{name:'shared',namespace:'infra'},['far.example.com'])]),members);
e=Entry(p,'shop/Gateway/gw');assert.deepStrictEqual([e.hosts,e.class,e.source,e.tls],[['*.example.com','shop.example.com'],'istio',['10.20.0.9'],['wild']]);
assert.match(Entry(p,'shop/HTTPRoute/far').notes[0],/attached to Gateway infra\/shared, which is not in this group's namespaces/);assert.strictEqual(Entry(p,'shop/HTTPRoute/far').via,'Gateway infra/shared');
assert.deepStrictEqual(p.records.map(r=>[r.host,r.now]),[['*.example.com',['10.20.0.9']],['far.example.com',[]],['shop.example.com',['10.20.0.9']]]);
const igw={apiVersion:'networking.istio.io/v1',kind:'Gateway',metadata:meta('shop','whoami'),spec:{selector:{istio:'ingressgateway'},servers:[{port:{number:80},hosts:['*']}]}};
const vs={apiVersion:'networking.istio.io/v1',kind:'VirtualService',metadata:meta('shop','whoami'),spec:{hosts:['whoami.example.com'],gateways:['whoami']}};
const inner={apiVersion:'networking.istio.io/v1',kind:'VirtualService',metadata:meta('shop','inner'),spec:{hosts:['db'],gateways:['mesh']}};
p=N.plan(inv([...base,igw,vs,inner]),members);
e=Entry(p,'shop/Gateway/whoami');assert.deepStrictEqual([e.how,e.hosts,e.ports,e.source,e.via],['Mesh gateway',['whoami.example.com'],[80],[],'the mesh\'s ingress gateway']);
// Its address is the mesh gateway's, which is not this group's: the plan says so instead of promising one after the target check.
assert.deepStrictEqual(p.records,[{host:'whoami.example.com',now:[],then:null,via:'the mesh\'s ingress gateway',type:null,through:'shop/Gateway/whoami'}]);
assert.deepStrictEqual([p.summary.own,p.summary.entries],[0,1]);assert.strictEqual(W(p,'unobserved'),undefined,'nothing of its own to observe');
assert.match(W(p,'elsewhere').detail,/^1 entry point \(shop\/Gateway\/whoami\) is reached through the mesh's ingress gateway, which is not in this group's namespaces/);assert.strictEqual(W(p,'elsewhere').level,'act');
assert.strictEqual(N.plan(inv([...base,igw,vs]),members,{targetAddresses:[{namespace:'shop',kind:'Gateway',name:'whoami',addresses:['1.2.3.4']}]}).entries[0].target,null);
assert.match(N.csv(p),/"whoami\.example\.com","","address of the mesh's ingress gateway \(outside this group\)","address of the mesh's ingress gateway on the target","shop\/Gateway\/whoami"/);
assert.match(e.notes[0],/istio=ingressgateway/);assert.strictEqual(p.entries.length,1,'a route inside the mesh is not an entry point');

// ---- outbound: only what is written down as an object
p=N.plan(inv([...base,svc('shop','pay',{type:'ExternalName',externalName:'pay.partner.example',selector:undefined}),{apiVersion:'v1',kind:'Service',metadata:meta('shop','legacy-db'),spec:{ports:[{port:5432}]}},{apiVersion:'v1',kind:'Service',metadata:meta('shop','headless'),spec:{clusterIP:'None',ports:[{port:1}]}},{apiVersion:'networking.istio.io/v1',kind:'ServiceEntry',metadata:meta('shop','ext'),spec:{hosts:['api.stripe.example']}}]),members);
assert.deepStrictEqual(p.outbound.map(o=>[o.name,o.how,o.to]),[['ext','Mesh ServiceEntry','api.stripe.example'],['legacy-db','Service with endpoints set by hand','addresses in its Endpoints (not in the inventory)'],['pay','ExternalName Service','pay.partner.example']]);
// The cluster's own API server Service is not an outside destination; a Service of that name elsewhere is.
p=N.plan(inv([dep('default','web'),{apiVersion:'v1',kind:'Service',metadata:meta('default','kubernetes'),spec:{ports:[{port:443}]}}]),['default/Deployment/web']);assert.deepStrictEqual(p.outbound,[]);
assert.strictEqual(N.plan(inv([...base,{apiVersion:'v1',kind:'Service',metadata:meta('shop','kubernetes'),spec:{ports:[{port:443}]}}]),members).outbound.length,1);
p=N.plan(inv([...base,svc('shop','pay',{type:'ExternalName',externalName:'pay.partner.example',selector:undefined}),{apiVersion:'v1',kind:'Service',metadata:meta('shop','legacy-db'),spec:{ports:[{port:5432}]}},{apiVersion:'networking.istio.io/v1',kind:'ServiceEntry',metadata:meta('shop','ext'),spec:{hosts:['api.stripe.example']}}]),members);
assert.match(W(p,'outbound').detail,/names 3 outside destinations \(listed below\); what the application calls/);assert.match(W(N.plan(inv(base),members),'outbound').detail,/before the cutover\. What the application calls/);assert.match(W(p,'outbound').detail,/not visible to the Studio/);

// ---- the DNS plan as a table for a change request
p=N.plan(inv([...base,web,lb]),members,{targetAddresses:[{namespace:'shop',kind:'Ingress',name:'web',addresses:['10.30.0.9']}]});
assert.strictEqual(N.csv(p),['"Host name","Record type","Points to now","Will point to","Entry point"','"api.example.com","A","10.20.0.8","10.30.0.9","shop/Ingress/web"','"shop.example.com","A","10.20.0.8","10.30.0.9","shop/Ingress/web"','"(no host name)","","10.20.0.7","known after the target check","shop/Service/web"',''].join('\r\n'));
// An imported inventory may hold anything: a cell that begins like a formula is made plain text.
assert.match(N.csv(N.plan(inv([...base,ing('shop','x',{rules:[{host:'=cmd|x'}]})]),members)),/"'=cmd\|x"/);
assert.match(N.csv(N.plan(inv([...base,ing('shop','x',{rules:[{host:'a"b.example.com'}]})]),members)),/"a""b\.example\.com"/);

// ---- which class on the target serves an Ingress, and what its controller-only settings become
const ic=(name,controller,def)=>({apiVersion:'networking.k8s.io/v1',kind:'IngressClass',metadata:{name,...(def?{annotations:{'ingressclass.kubernetes.io/is-default-class':'true'}}:{})},spec:{controller}});
assert.strictEqual(N.plan(inv([...base,web]),members).translation,null,'without a target inventory nothing is matched');
assert.strictEqual(N.plan(inv(base),members,{target:inv([ic('contour','projectcontour.io/ingress-controller')])}).translation,null,'nor without an Ingress');
p=N.plan(inv([...base,web,ing('shop','bare',{rules:[{host:'b.example.com'}]},{'projectcontour.io/response-timeout':'30s'})]),members,{target:inv([ic('contour','projectcontour.io/ingress-controller')])});
let t=p.translation;assert.deepStrictEqual(t.classes,[{name:'contour',controller:'projectcontour.io/ingress-controller',isDefault:false}]);
assert.deepStrictEqual(t.ingresses.map(x=>[x.id,x.class,x.status,x.servedBy,x.suggest]),[['shop/bare',null,'unnamed',null,'contour'],['shop/web','nginx','absent',null,'contour']]);
assert.deepStrictEqual(t.ingresses[0].settings,[],'Contour\'s own annotation carries over to Contour');
assert.deepStrictEqual(t.ingresses[1].settings,[{annotation:'nginx.ingress.kubernetes.io/auth-url',how:'httpproxy',to:'virtualhost.authorization with an external authorization service'},{annotation:'nginx.ingress.kubernetes.io/rewrite-target',how:'httpproxy',to:'pathRewritePolicy'}]);
assert.doesNotMatch(JSON.stringify(t),/https:\/\/sso/,'an annotation\'s value never enters the plan');
assert.match(W(p,'unserved').title,/^2 Ingresses nobody would serve on the target$/);assert.match(W(p,'unserved').detail,/shop\/bare \(no class\), shop\/web \(class nginx\)\. The target has contour and none is the default\. Set spec\.ingressClassName/);
// The default class serves an Ingress that names none; a class of the same name serves as it is.
p=N.plan(inv([...base,ing('shop','bare',{rules:[]},{'nginx.ingress.kubernetes.io/ssl-redirect':'true','nginx.ingress.kubernetes.io/cors-allow-origin':'*','nginx.ingress.kubernetes.io/made-up':'1','nginx.ingress.kubernetes.io/server-snippet':'x'})]),members,{target:inv([ic('contour','projectcontour.io/ingress-controller',true)])});
t=p.translation.ingresses[0];assert.deepStrictEqual([t.status,t.servedBy,t.suggest],['default','contour',null]);assert.strictEqual(W(p,'unserved'),undefined);
assert.deepStrictEqual(t.settings.map(x=>[x.annotation.split('/')[1],x.how]),[['cors-allow-origin','httpproxy'],['made-up','none'],['server-snippet','none'],['ssl-redirect','annotation']]);
assert.strictEqual(t.settings[3].to,'ingress.kubernetes.io/force-ssl-redirect');assert.match(t.settings[1].to,/not in the Studio's list/);
p=N.plan(inv([...base,web]),members,{target:inv([ic('nginx','k8s.io/ingress-nginx')])});
t=p.translation.ingresses[0];assert.deepStrictEqual([t.status,t.servedBy,t.settings],['same','nginx',[]],'the same controller reads the same annotations');
// A class of the same name served by another controller: the settings do not carry over.
t=N.plan(inv([...base,web]),members,{target:inv([ic('nginx','projectcontour.io/ingress-controller')])}).translation.ingresses[0];
assert.deepStrictEqual([t.status,t.settings.length],['same',2]);
// A target without any ingress controller.
p=N.plan(inv([...base,web]),members,{target:inv([])});assert.match(W(p,'unserved').detail,/The target has no IngressClass at all/);assert.strictEqual(p.translation.ingresses[0].suggest,null);
// A controller the Studio has no table for: it says so instead of guessing.
t=N.plan(inv([...base,web]),members,{target:inv([ic('traefik','traefik.io/ingress-controller',true)])}).translation.ingresses[0];
assert.deepStrictEqual(t.settings.map(x=>x.to),['check what the target\'s controller offers for it','check what the target\'s controller offers for it']);
console.log('network ok');
