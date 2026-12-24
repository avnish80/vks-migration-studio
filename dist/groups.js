(function(root){
'use strict';
/*
 * Application groups: sets of workloads that are planned and migrated together. Read-only helpers:
 *  - suggest()  proposes groups from what the inventory says belongs together
 *  - check()    says whether a set of members fits a group's scope
 * A group is either kept to one namespace or may span several. A workload belongs to one group.
 */
const E=root.MigrationEngine||(typeof require!=='undefined'?require('./engine.js'):null);
const KINDS=['Deployment','StatefulSet','DaemonSet','CronJob','Job'];
const SCOPES=['namespace','multi'];

const label=(r,k)=>{const v=r.metadata?.labels?.[k];return typeof v==='string'&&v?v:null;};
const annotation=(r,k)=>{const v=r.metadata?.annotations?.[k];return typeof v==='string'&&v?v:null;};
const namespaceOf=id=>String(id).split('/')[0];

/**
 * Proposed groups for the workloads in `allowed` (resource ids; omit to consider every workload).
 * Order of evidence: the app.kubernetes.io/part-of label (may span namespaces), then a Helm release
 * that has its namespace to itself, then everything left in a namespace as one group. Each workload is proposed once.
 */
function suggest(raw,allowed){
 // A Job made by a CronJob is part of that CronJob, not a member of its own. Workloads owned by anything else
 // (an operator's custom resource, for example) are real members.
 const items=E.normalize(raw).items.filter(r=>KINDS.includes(r.kind)&&r.metadata?.namespace&&!(r.metadata.ownerReferences||[]).some(o=>o.controller&&KINDS.includes(o.kind)));
 const allow=Array.isArray(allowed)?new Set(allowed):null;
 const workloads=items.map(r=>({r,id:E.id(r),ns:r.metadata.namespace})).filter(w=>!allow||allow.has(w.id));
 const taken=new Set(),out=[];
 const add=(name,members,reason)=>{
  if(!members.length)return;
  const namespaces=[...new Set(members.map(m=>m.ns))].sort();
  for(const m of members)taken.add(m.id);
  out.push({name,scope:namespaces.length>1?'multi':'namespace',namespace:namespaces.length>1?null:namespaces[0],namespaces,members:members.map(m=>m.id).sort(),reason});
 };
 const bucket=(key)=>{const groups=new Map();for(const w of workloads){if(taken.has(w.id))continue;const k=key(w);if(k){if(!groups.has(k))groups.set(k,[]);groups.get(k).push(w);}}return [...groups.entries()].sort((a,b)=>a[0].localeCompare(b[0]));};
 for(const [k,members] of bucket(w=>label(w.r,'app.kubernetes.io/part-of')))add(k,members,'Label app.kubernetes.io/part-of='+k);
 // A Helm release lives in one namespace: the release name alone is not unique across namespaces.
 const release=w=>annotation(w.r,'meta.helm.sh/release-name')||(label(w.r,'app.kubernetes.io/managed-by')==='Helm'?label(w.r,'app.kubernetes.io/instance'):null);
 // A release is proposed as a group only when it has its namespace to itself. Where releases share a
 // namespace (an operator beside what it manages), or sit beside loose workloads, the namespace is
 // proposed whole: it is what a cutover moves.
 const shared=new Map();
 for(const w of workloads){if(taken.has(w.id))continue;if(!shared.has(w.ns))shared.set(w.ns,new Set());shared.get(w.ns).add(release(w)||'\u0000');}
 for(const [k,members] of bucket(w=>{const rel=release(w);return rel&&shared.get(w.ns).size===1?w.ns+'\u0000'+rel:null;})){
  const [ns,rel]=k.split('\u0000');add(rel===ns?rel:ns+'-'+rel,members,'Helm release '+rel+' in namespace '+ns);
 }
 for(const [ns,members] of bucket(w=>w.ns)){
  const releases=[...new Set(members.map(release).filter(Boolean))].sort();
  add(ns,members,releases.length?'Namespace '+ns+', whole: Helm release'+(releases.length>1?'s ':' ')+releases.join(', ')+(releases.length>1?' share it':' and other workloads share it'):'Everything else in namespace '+ns);
 }
 // Names must be unique within a project.
 const seen=new Map();
 for(const g of out){const n=(seen.get(g.name)||0)+1;seen.set(g.name,n);if(n>1)g.name=g.name+'-'+n;}
 return out;
}

/** Problems with a group definition: an empty array means it is consistent. */
function check(group,members){
 const problems=[];
 if(!group||typeof group.name!=='string'||!group.name.trim()||group.name.length>80)problems.push('A group needs a name of at most 80 characters.');
 if(!group||!SCOPES.includes(group.scope))problems.push('Scope must be one namespace or several namespaces.');
 else if(group.scope==='namespace'){
  if(typeof group.namespace!=='string'||!group.namespace)problems.push('A one-namespace group needs its namespace.');
  else{const outside=(members||[]).filter(m=>namespaceOf(m)!==group.namespace);if(outside.length)problems.push('Not in namespace '+group.namespace+': '+outside.slice(0,5).join(', ')+(outside.length>5?' and '+(outside.length-5)+' more':'')+'. Remove them, or let the group span several namespaces.');}
 }
 return problems;
}

/**
 * What else manages each of the given workloads (resource ids), by resource id. A workload that an
 * operator's object owns, that Flux installs or that Argo CD syncs is put back when it is scaled by
 * hand, so it has to be stopped through its manager. A plain Helm release is not listed: Helm does
 * not undo a manual change.
 */
function managers(raw,members){
 const want=new Set(members||[]),out={};
 for(const r of E.normalize(raw).items){
  if(!KINDS.includes(r.kind))continue;
  const id=E.id(r);if(!want.has(id))continue;
  const owner=(Array.isArray(r.metadata?.ownerReferences)?r.metadata.ownerReferences:[]).find(o=>o&&o.controller===true&&typeof o.kind==='string'&&typeof o.name==='string'&&!KINDS.includes(o.kind));
  const flux=label(r,'helm.toolkit.fluxcd.io/name'),argo=label(r,'argocd.argoproj.io/instance');
  if(owner)out[id]={by:'operator',kind:owner.kind,name:owner.name,namespace:r.metadata.namespace||'default'};
  else if(flux)out[id]={by:'flux',kind:'HelmRelease',name:flux,namespace:label(r,'helm.toolkit.fluxcd.io/namespace')||r.metadata.namespace||'default'};
  else if(argo)out[id]={by:'argocd',kind:'Application',name:argo,namespace:null};
 }
 return out;
}

root.MigrationGroups={suggest,check,managers,namespaceOf,SCOPES};if(typeof module!=='undefined')module.exports=root.MigrationGroups;
})(typeof window!=='undefined'?window:globalThis);
