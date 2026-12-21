#!/usr/bin/env node
'use strict';
/*
 * Writes samples/openshift-baremetal-estate.json: a made-up but complex OpenShift 4.14 estate on
 * bare metal, in the inventory format the Studio imports. It exists to exercise the OpenShift path
 * (source profile, later conversions and bare-metal checks) and as a demo. It is NOT taken from a
 * real cluster: every object is written here from OpenShift's documented object shapes, with the
 * company "Kestrel Retail" and example.com host names invented for it.
 *
 * Like a collected inventory it holds no Secret or ConfigMap data, no env values and no status.
 * Deterministic: running it again writes the same file (test-openshift-sample.cjs checks that).
 *
 *   node scripts/make-openshift-sample.cjs            # write the file
 *   node scripts/make-openshift-sample.cjs --stdout   # print it
 */
const fs = require('node:fs'), path = require('node:path');
const items = [];
const add = o => { items.push(o); return o; };
const REG = 'image-registry.openshift-image-registry.svc:5000';
const DOMAIN = 'apps.ocp-prod.kestrel.example.com';

// ---------------------------------------------------------------- helpers
const meta = (name, namespace, extra = {}) => ({ name, ...(namespace ? { namespace } : {}), ...extra });
const ns = (name, { labels, annotations } = {}) => add({ apiVersion: 'v1', kind: 'Namespace', metadata: meta(name, null, { ...(labels ? { labels } : {}), ...(annotations ? { annotations } : {}) }) });
const container = (name, image, o = {}) => ({ name, image, ...(o.ports ? { ports: o.ports.map(p => ({ containerPort: p })) } : {}),
  resources: o.resources || { requests: { cpu: '250m', memory: '512Mi' }, limits: { cpu: '1', memory: '1Gi' } },
  ...(o.env ? { env: o.env.map(n => typeof n === 'string' ? { name: n } : n) } : {}), ...(o.securityContext ? { securityContext: o.securityContext } : {}),
  ...(o.mounts ? { volumeMounts: o.mounts.map(([n, p]) => ({ name: n, mountPath: p })) } : {}), ...(o.probe ? { readinessProbe: { httpGet: { path: '/healthz', port: o.probe } }, livenessProbe: { httpGet: { path: '/healthz', port: o.probe } } } : {}) });
const pod = (app, containers, o = {}) => ({ metadata: { labels: { app, ...(o.labels || {}) }, ...(o.annotations ? { annotations: o.annotations } : {}) },
  spec: { ...(o.serviceAccountName ? { serviceAccountName: o.serviceAccountName } : {}), containers, ...(o.initContainers ? { initContainers: o.initContainers } : {}), ...(o.volumes ? { volumes: o.volumes } : {}),
    ...(o.nodeSelector ? { nodeSelector: o.nodeSelector } : {}), ...(o.tolerations ? { tolerations: o.tolerations } : {}), ...(o.affinity ? { affinity: o.affinity } : {}),
    ...(o.securityContext ? { securityContext: o.securityContext } : {}), ...(o.hostNetwork ? { hostNetwork: true } : {}), ...(o.hostPID ? { hostPID: true } : {}),
    ...(o.runtimeClassName ? { runtimeClassName: o.runtimeClassName } : {}), ...(o.imagePullSecrets ? { imagePullSecrets: o.imagePullSecrets.map(name => ({ name })) } : {}), ...(o.priorityClassName ? { priorityClassName: o.priorityClassName } : {}) } });
const pvcVol = (name, claimName) => ({ name, persistentVolumeClaim: { claimName } });
const deployment = (namespace, name, template, o = {}) => add({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta(name, namespace, { labels: { app: name, 'app.kubernetes.io/part-of': o.partOf || namespace, ...(o.labels || {}) }, ...(o.annotations ? { annotations: o.annotations } : {}) }),
  spec: { replicas: o.replicas ?? 2, selector: { matchLabels: { app: name } }, ...(o.strategy ? { strategy: o.strategy } : {}), template } });
const statefulSet = (namespace, name, template, claims, o = {}) => add({ apiVersion: 'apps/v1', kind: 'StatefulSet', metadata: meta(name, namespace, { labels: { app: name, 'app.kubernetes.io/part-of': o.partOf || namespace, ...(o.labels || {}) }, ...(o.owner ? { ownerReferences: [o.owner] } : {}) }),
  spec: { replicas: o.replicas ?? 3, serviceName: name, selector: { matchLabels: { app: name } }, template,
    volumeClaimTemplates: claims.map(([n, size, cls, mode]) => ({ metadata: { name: n }, spec: { accessModes: ['ReadWriteOnce'], storageClassName: cls, ...(mode ? { volumeMode: mode } : {}), resources: { requests: { storage: size } } } })) } });
const dc = (namespace, name, template, o = {}) => add({ apiVersion: 'apps.openshift.io/v1', kind: 'DeploymentConfig', metadata: meta(name, namespace, { labels: { app: name, 'app.kubernetes.io/part-of': o.partOf || namespace } }),
  spec: { replicas: o.replicas ?? 2, selector: { app: name }, strategy: o.strategy || { type: 'Rolling', rollingParams: { maxSurge: '25%', maxUnavailable: '25%' } }, triggers: o.triggers || [{ type: 'ConfigChange' }], template } });
const imageTrigger = (c, tag, namespace) => ({ type: 'ImageChange', imageChangeParams: { automatic: true, containerNames: [c], from: { kind: 'ImageStreamTag', name: tag, ...(namespace ? { namespace } : {}) } } });
const service = (namespace, name, ports, o = {}) => add({ apiVersion: 'v1', kind: 'Service', metadata: meta(name, namespace, { labels: { app: o.app || name }, ...(o.annotations ? { annotations: o.annotations } : {}) }),
  spec: { ...(o.type ? { type: o.type } : {}), ...(o.clusterIP ? { clusterIP: o.clusterIP } : {}), ...(o.externalName ? { externalName: o.externalName } : { selector: { app: o.app || name }, ports: ports.map(p => typeof p === 'number' ? { name: 'p' + p, port: p, targetPort: p } : p) }),
    ...(o.externalIPs ? { externalIPs: o.externalIPs } : {}), ...(o.loadBalancerIP ? { loadBalancerIP: o.loadBalancerIP } : {}), ...(o.externalTrafficPolicy ? { externalTrafficPolicy: o.externalTrafficPolicy } : {}) } });
const route = (namespace, name, to, o = {}) => add({ apiVersion: 'route.openshift.io/v1', kind: 'Route', metadata: meta(name, namespace, { labels: { app: to }, ...(o.annotations ? { annotations: o.annotations } : {}) }),
  spec: { ...(o.host === null ? {} : { host: o.host || `${name}-${namespace}.${DOMAIN}` }), ...(o.path ? { path: o.path } : {}), to: { kind: 'Service', name: to, weight: o.weight ?? 100 },
    ...(o.alternateBackends ? { alternateBackends: o.alternateBackends.map(([n, w]) => ({ kind: 'Service', name: n, weight: w })) } : {}), port: { targetPort: o.port || 'http' },
    ...(o.tls ? { tls: o.tls } : {}), ...(o.wildcardPolicy ? { wildcardPolicy: o.wildcardPolicy } : {}) } });
// An inventory keeps that a Route carries its own certificate, never the certificate or key.
const ownCert = (termination, extra = {}) => ({ termination, insecureEdgeTerminationPolicy: 'Redirect', certificate: '[redacted]', caCertificate: '[redacted]', ...extra });
const pvc = (namespace, name, size, cls, o = {}) => add({ apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: meta(name, namespace, { labels: { app: o.app || name }, ...(o.annotations ? { annotations: o.annotations } : {}) }),
  spec: { accessModes: [o.mode || 'ReadWriteOnce'], storageClassName: cls, ...(o.volumeMode ? { volumeMode: o.volumeMode } : {}), resources: { requests: { storage: size } }, ...(o.volumeName ? { volumeName: o.volumeName } : {}) } });
const sa = (namespace, name, o = {}) => add({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(name, namespace, o.annotations ? { annotations: o.annotations } : {}), ...(o.imagePullSecrets ? { imagePullSecrets: o.imagePullSecrets.map(n => ({ name: n })) } : {}) });
const sccBinding = (namespace, scc, account) => add({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: meta(`system:openshift:scc:${scc}`, namespace), roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: `system:openshift:scc:${scc}` }, subjects: [{ kind: 'ServiceAccount', name: account, namespace }] });
const imageStream = (namespace, name, tags, o = {}) => add({ apiVersion: 'image.openshift.io/v1', kind: 'ImageStream', metadata: meta(name, namespace), spec: { lookupPolicy: { local: !!o.local }, tags: tags.map(t => typeof t === 'string' ? { name: t } : t) } });
const buildConfig = (namespace, name, strategy, o = {}) => add({ apiVersion: 'build.openshift.io/v1', kind: 'BuildConfig', metadata: meta(name, namespace, { labels: { app: name } }),
  spec: { runPolicy: 'Serial', source: { type: 'Git', git: { uri: `https://git.kestrel.example.com/${o.repo || namespace + '/' + name}.git`, ref: o.ref || 'main' }, ...(o.contextDir ? { contextDir: o.contextDir } : {}), ...(o.sourceSecret ? { sourceSecret: { name: o.sourceSecret } } : {}) },
    strategy, output: { to: { kind: o.outputKind || 'ImageStreamTag', name: o.output || `${name}:latest` }, ...(o.pushSecret ? { pushSecret: { name: o.pushSecret } } : {}) },
    triggers: [{ type: 'ConfigChange' }, { type: 'GitHub', github: {} }, { type: 'Generic', generic: {} }, ...(o.imageTrigger ? [{ type: 'ImageChange', imageChange: {} }] : [])] } });
const s2i = (builder, namespace = 'openshift') => ({ type: 'Source', sourceStrategy: { from: { kind: 'ImageStreamTag', name: builder, namespace } } });
const subscription = (namespace, name, o = {}) => add({ apiVersion: 'operators.coreos.com/v1alpha1', kind: 'Subscription', metadata: meta(name, namespace),
  spec: { name: o.package || name, channel: o.channel || 'stable', source: o.source || 'redhat-operators', sourceNamespace: 'openshift-marketplace', installPlanApproval: o.approval || 'Automatic' } });
const netpol = (namespace, name, spec) => add({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: meta(name, namespace), spec });
const hpa = (namespace, name, kind, min, max, cpu, apiVersion = 'apps/v1') => add({ apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: meta(name, namespace), spec: { scaleTargetRef: { apiVersion, kind, name }, minReplicas: min, maxReplicas: max, metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: cpu } } }] } });
const pdb = (namespace, name, minAvailable) => add({ apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: meta(name, namespace), spec: { minAvailable, selector: { matchLabels: { app: name } } } });
const secret = (namespace, name, type = 'Opaque', annotations) => add({ apiVersion: 'v1', kind: 'Secret', metadata: meta(name, namespace, annotations ? { annotations } : {}), type });
const configMap = (namespace, name, o = {}) => add({ apiVersion: 'v1', kind: 'ConfigMap', metadata: meta(name, namespace, { ...(o.annotations ? { annotations: o.annotations } : {}), ...(o.labels ? { labels: o.labels } : {}) }) });
const quota = (namespace, hard) => add({ apiVersion: 'v1', kind: 'ResourceQuota', metadata: meta('compute', namespace), spec: { hard } });
const limits = namespace => add({ apiVersion: 'v1', kind: 'LimitRange', metadata: meta('defaults', namespace), spec: { limits: [{ type: 'Container', default: { cpu: '500m', memory: '512Mi' }, defaultRequest: { cpu: '100m', memory: '128Mi' } }] } });
const serviceMonitor = (namespace, name, port) => add({ apiVersion: 'monitoring.coreos.com/v1', kind: 'ServiceMonitor', metadata: meta(name, namespace), spec: { selector: { matchLabels: { app: name } }, endpoints: [{ port, interval: '30s' }] } });
const cr = (apiVersion, kind, namespace, name, spec, extra = {}) => add({ apiVersion, kind, metadata: meta(name, namespace, extra), spec });
const appNs = (name, team, o = {}) => { ns(name, { labels: { 'kestrel.example.com/team': team, ...(o.labels || {}) }, annotations: { 'openshift.io/description': o.description || `${team} team`, 'openshift.io/requester': `${team}-lead`, 'openshift.io/sa.scc.uid-range': '1000680000/10000', 'openshift.io/sa.scc.mcs': 's0:c26,c15', ...(o.annotations || {}) } }); sa(name, 'default'); sa(name, 'builder'); sa(name, 'deployer'); };

// ---------------------------------------------------------------- the platform itself
cr('config.openshift.io/v1', 'ClusterVersion', null, 'version', { channel: 'stable-4.14', clusterID: '00000000-0000-4000-8000-000000000001' });
const nfd = { 'feature.node.kubernetes.io/cpu-cpuid.AVX512F': 'true', 'feature.node.kubernetes.io/kernel-version.major': '5', 'feature.node.kubernetes.io/system-os_release.ID': 'rhcos' };
const node = (name, roles, o = {}) => add({ apiVersion: 'v1', kind: 'Node', metadata: meta(name, null, { labels: { 'kubernetes.io/hostname': name, 'kubernetes.io/arch': 'amd64', 'kubernetes.io/os': 'linux', 'node.openshift.io/os_id': 'rhcos',
  ...Object.fromEntries(roles.map(r => [`node-role.kubernetes.io/${r}`, ''])), 'topology.kubernetes.io/zone': o.rack || 'rack-a', ...(roles.includes('worker') ? nfd : {}), ...(o.labels || {}) },
  annotations: { 'machine.openshift.io/machine': `openshift-machine-api/${name}`, 'k8s.ovn.org/node-primary-ifaddr': '{"ipv4":"[redacted]"}' } }),
  spec: { providerID: `baremetalhost:///openshift-machine-api/${name}/00000000-0000-4000-8000-${String(items.length).padStart(12, '0')}`, ...(o.taints ? { taints: o.taints } : {}) } });
['a', 'b', 'c'].forEach((r, i) => node(`master-${i}.ocp-prod.kestrel.example.com`, ['control-plane', 'master'], { rack: `rack-${r}`, taints: [{ key: 'node-role.kubernetes.io/master', effect: 'NoSchedule' }] }));
['a', 'a', 'b', 'b', 'c', 'c'].forEach((r, i) => node(`worker-${i}.ocp-prod.kestrel.example.com`, ['worker'], { rack: `rack-${r}`, labels: { 'cluster.ocs.openshift.io/openshift-storage': i < 3 ? '' : undefined } }));
['a', 'b'].forEach((r, i) => node(`gpu-${i}.ocp-prod.kestrel.example.com`, ['worker', 'gpu'], { rack: `rack-${r}`, labels: { 'nvidia.com/gpu.present': 'true', 'nvidia.com/gpu.product': 'NVIDIA-A40', 'nvidia.com/gpu.count': '4' }, taints: [{ key: 'nvidia.com/gpu', effect: 'NoSchedule' }] }));
['a', 'c'].forEach((r, i) => node(`edge-${i}.ocp-prod.kestrel.example.com`, ['worker', 'worker-cnf'], { rack: `rack-${r}`, labels: { 'feature.node.kubernetes.io/network-sriov.capable': 'true', 'node-role.kubernetes.io/worker-cnf': '' }, taints: [{ key: 'kestrel.example.com/dedicated', effect: 'NoSchedule' }] }));
for (const n of items.filter(i => i.kind === 'Node')) for (const k of Object.keys(n.metadata.labels)) if (n.metadata.labels[k] === undefined) delete n.metadata.labels[k];

// OpenShift's own namespaces, with a little of what runs there, so platform workloads are told apart from applications.
for (const n of ['openshift', 'openshift-apiserver', 'openshift-ingress', 'openshift-monitoring', 'openshift-operators', 'openshift-storage', 'openshift-local-storage', 'openshift-image-registry', 'openshift-gitops', 'openshift-pipelines', 'openshift-cnv', 'openshift-nfd',
  'openshift-sriov-network-operator', 'metallb-system', 'openshift-logging', 'openshift-adp', 'openshift-user-workload-monitoring', 'openshift-marketplace', 'openshift-machine-api', 'nvidia-gpu-operator', 'openshift-performance-addon-operator', 'istio-system', 'kube-system'])
  ns(n, { labels: n.startsWith('openshift') ? { 'openshift.io/cluster-monitoring': 'true' } : undefined });
deployment('openshift-ingress', 'router-default', pod('router-default', [container('router', 'quay.io/openshift-release-dev/ocp-v4.0-art-dev@sha256:' + 'ab'.repeat(32), { ports: [80, 443] })], { hostNetwork: true }), { replicas: 3, partOf: 'openshift' });
deployment('openshift-image-registry', 'image-registry', pod('image-registry', [container('registry', 'quay.io/openshift-release-dev/ocp-v4.0-art-dev@sha256:' + 'cd'.repeat(32), { ports: [5000], mounts: [['registry-storage', '/registry']] })], { volumes: [pvcVol('registry-storage', 'image-registry-storage')] }), { replicas: 2, partOf: 'openshift' });
pvc('openshift-image-registry', 'image-registry-storage', '500Gi', 'ocs-storagecluster-cephfs', { mode: 'ReadWriteMany', app: 'image-registry' });
statefulSet('openshift-monitoring', 'prometheus-k8s', pod('prometheus-k8s', [container('prometheus', 'quay.io/openshift-release-dev/ocp-v4.0-art-dev@sha256:' + 'ef'.repeat(32), { ports: [9090] })]), [['prometheus-k8s-db', '200Gi', 'ocs-storagecluster-ceph-rbd']], { replicas: 2, partOf: 'openshift' });
for (const s of ['nodejs', 'python', 'java', 'dotnet', 'php', 'nginx', 'postgresql', 'ubi8-openjdk-17']) imageStream('openshift', s, ['latest']);
// Operators: the platform's own and the ones applications depend on.
subscription('openshift-storage', 'odf-operator', { channel: 'stable-4.14' });
subscription('openshift-local-storage', 'local-storage-operator');
subscription('openshift-storage', 'lvms-operator', { channel: 'stable-4.14' });
subscription('metallb-system', 'metallb-operator');
subscription('openshift-sriov-network-operator', 'sriov-network-operator');
subscription('openshift-nfd', 'nfd');
subscription('nvidia-gpu-operator', 'gpu-operator-certified', { source: 'certified-operators', channel: 'v23.9' });
subscription('openshift-cnv', 'kubevirt-hyperconverged', { package: 'kubevirt-hyperconverged' });
subscription('openshift-operators', 'openshift-gitops-operator', { channel: 'latest' });
subscription('openshift-operators', 'openshift-pipelines-operator-rh', { channel: 'latest' });
subscription('openshift-operators', 'servicemeshoperator');
subscription('openshift-operators', 'kiali-ossm');
subscription('openshift-logging', 'cluster-logging', { channel: 'stable-5.8' });
subscription('openshift-adp', 'redhat-oadp-operator', { channel: 'stable-1.3' });
subscription('openshift-operators', 'amq-streams', { channel: 'stable' });
subscription('openshift-operators', 'crunchy-postgres-operator', { source: 'certified-operators', channel: 'v5' });
subscription('openshift-operators', 'rhsso-operator', { channel: 'stable' });
subscription('openshift-operators', 'elasticsearch-eck-operator-certified', { source: 'certified-operators' });

// ---------------------------------------------------------------- storage (ODF, local disks, LVM)
const storageClass = (name, provisioner, o = {}) => add({ apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass', metadata: meta(name, null, o.isDefault ? { annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } } : {}), provisioner, reclaimPolicy: o.reclaim || 'Delete', volumeBindingMode: o.binding || 'Immediate', allowVolumeExpansion: o.expand !== false, ...(o.parameters ? { parameters: o.parameters } : {}) });
storageClass('ocs-storagecluster-ceph-rbd', 'openshift-storage.rbd.csi.ceph.com', { isDefault: true, parameters: { clusterID: 'openshift-storage', pool: 'ocs-storagecluster-cephblockpool', imageFeatures: 'layering,deep-flatten,exclusive-lock,object-map,fast-diff' } });
storageClass('ocs-storagecluster-ceph-rbd-virtualization', 'openshift-storage.rbd.csi.ceph.com', { parameters: { clusterID: 'openshift-storage', pool: 'ocs-storagecluster-cephblockpool', mapOptions: 'krbd:rxbounce' } });
storageClass('ocs-storagecluster-cephfs', 'openshift-storage.cephfs.csi.ceph.com', { parameters: { clusterID: 'openshift-storage', fsName: 'ocs-storagecluster-cephfilesystem' } });
storageClass('ocs-storagecluster-ceph-rgw', 'openshift-storage.ceph.rook.io/bucket', { expand: false });
storageClass('openshift-storage.noobaa.io', 'openshift-storage.noobaa.io/obc', { expand: false });
storageClass('local-nvme', 'kubernetes.io/no-provisioner', { binding: 'WaitForFirstConsumer', reclaim: 'Retain', expand: false });
storageClass('lvms-vg1', 'topolvm.io', { binding: 'WaitForFirstConsumer', parameters: { 'csi.storage.k8s.io/fstype': 'xfs', 'topolvm.io/device-class': 'vg1' } });
for (const [n, d] of [['ocs-storagecluster-rbdplugin-snapclass', 'openshift-storage.rbd.csi.ceph.com'], ['ocs-storagecluster-cephfsplugin-snapclass', 'openshift-storage.cephfs.csi.ceph.com']]) add({ apiVersion: 'snapshot.storage.k8s.io/v1', kind: 'VolumeSnapshotClass', metadata: meta(n), driver: d, deletionPolicy: 'Delete' });
const pv = (name, claimNs, claim, size, cls, source, o = {}) => add({ apiVersion: 'v1', kind: 'PersistentVolume', metadata: meta(name), spec: { capacity: { storage: size }, accessModes: [o.mode || 'ReadWriteOnce'], persistentVolumeReclaimPolicy: o.reclaim || 'Delete', storageClassName: cls, volumeMode: o.volumeMode || 'Filesystem', claimRef: { namespace: claimNs, name: claim }, ...source, ...(o.nodeAffinity ? { nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: [o.nodeAffinity] }] }] } } } : {}) } });
const rbd = n => ({ csi: { driver: 'openshift-storage.rbd.csi.ceph.com', fsType: 'ext4', volumeHandle: `0001-0011-openshift-storage-0000000000000001-${n}`, volumeAttributes: { clusterID: 'openshift-storage', pool: 'ocs-storagecluster-cephblockpool', imageName: `csi-vol-${n}` } } });
const cephfs = n => ({ csi: { driver: 'openshift-storage.cephfs.csi.ceph.com', volumeHandle: `0001-0011-openshift-storage-0000000000000001-${n}`, volumeAttributes: { clusterID: 'openshift-storage', fsName: 'ocs-storagecluster-cephfilesystem', subvolumeName: `csi-vol-${n}` } } });
let volumeSeq = 0;
const bound = (namespace, name, size, cls, o = {}) => { const id = String(++volumeSeq).padStart(8, '0') + '-0000-4000-8000-000000000000', pvName = `pvc-${id}`;
  pvc(namespace, name, size, cls, { ...o, volumeName: pvName });
  pv(pvName, namespace, name, size, cls, o.local ? { local: { path: `/mnt/local-storage/local-nvme/${o.local}` } } : cls === 'lvms-vg1' ? { csi: { driver: 'topolvm.io', fsType: 'xfs', volumeHandle: id } } : cls.includes('cephfs') ? cephfs(id) : rbd(id),
    { mode: o.mode, volumeMode: o.volumeMode, reclaim: o.local ? 'Retain' : 'Delete', nodeAffinity: o.node }); };

// ---------------------------------------------------------------- cluster-wide security, network and tuning
add({ apiVersion: 'security.openshift.io/v1', kind: 'SecurityContextConstraints', metadata: meta('anyuid'), allowPrivilegedContainer: false, allowHostNetwork: false, runAsUser: { type: 'RunAsAny' }, seLinuxContext: { type: 'MustRunAs' }, users: [], groups: ['system:cluster-admins'] });
add({ apiVersion: 'security.openshift.io/v1', kind: 'SecurityContextConstraints', metadata: meta('privileged'), allowPrivilegedContainer: true, allowHostNetwork: true, allowHostPID: true, runAsUser: { type: 'RunAsAny' }, seLinuxContext: { type: 'RunAsAny' }, users: ['system:admin', 'system:serviceaccount:openshift-infra:build-controller'], groups: ['system:cluster-admins', 'system:nodes', 'system:masters'] });
add({ apiVersion: 'security.openshift.io/v1', kind: 'SecurityContextConstraints', metadata: meta('restricted-v2'), allowPrivilegedContainer: false, runAsUser: { type: 'MustRunAsRange' }, seLinuxContext: { type: 'MustRunAs' }, users: [], groups: ['system:authenticated'] });
add({ apiVersion: 'security.openshift.io/v1', kind: 'SecurityContextConstraints', metadata: meta('kestrel-legacy-erp'), allowPrivilegedContainer: false, allowHostNetwork: false, allowHostPorts: true, allowHostDirVolumePlugin: true, allowedCapabilities: ['NET_BIND_SERVICE', 'SYS_TIME', 'IPC_LOCK'], runAsUser: { type: 'RunAsAny' }, seLinuxContext: { type: 'RunAsAny' }, fsGroup: { type: 'RunAsAny' }, volumes: ['configMap', 'emptyDir', 'hostPath', 'persistentVolumeClaim', 'secret'], users: ['system:serviceaccount:legacy-erp:erp-core'], groups: [] });
add({ apiVersion: 'security.openshift.io/v1', kind: 'SecurityContextConstraints', metadata: meta('kestrel-cnf-dataplane'), allowPrivilegedContainer: true, allowHostNetwork: true, allowedCapabilities: ['NET_ADMIN', 'NET_RAW', 'IPC_LOCK', 'SYS_NICE'], runAsUser: { type: 'RunAsAny' }, seLinuxContext: { type: 'RunAsAny' }, users: ['system:serviceaccount:telco-edge:upf'], groups: [] });
cr('k8s.ovn.org/v1', 'EgressIP', null, 'payments-egress', { egressIPs: ['192.0.2.40', '192.0.2.41'], namespaceSelector: { matchLabels: { 'kestrel.example.com/egress': 'payments' } } });
cr('k8s.ovn.org/v1', 'EgressIP', null, 'legacy-erp-egress', { egressIPs: ['192.0.2.45'], namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'legacy-erp' } } });
cr('metallb.io/v1beta1', 'IPAddressPool', 'metallb-system', 'prod-public', { addresses: ['198.51.100.10-198.51.100.60'], autoAssign: false });
cr('metallb.io/v1beta1', 'IPAddressPool', 'metallb-system', 'prod-internal', { addresses: ['192.0.2.100-192.0.2.200'] });
cr('metallb.io/v1beta1', 'L2Advertisement', 'metallb-system', 'prod-internal', { ipAddressPools: ['prod-internal'] });
cr('metallb.io/v1beta1', 'BGPAdvertisement', 'metallb-system', 'prod-public', { ipAddressPools: ['prod-public'], peers: ['tor-a', 'tor-b'] });
cr('metallb.io/v1beta2', 'BGPPeer', 'metallb-system', 'tor-a', { myASN: 64512, peerASN: 64500, peerAddress: '192.0.2.1' });
cr('metallb.io/v1beta2', 'BGPPeer', 'metallb-system', 'tor-b', { myASN: 64512, peerASN: 64500, peerAddress: '192.0.2.2' });
cr('sriovnetwork.openshift.io/v1', 'SriovNetworkNodePolicy', 'openshift-sriov-network-operator', 'n3-dataplane', { resourceName: 'n3_dpdk', nodeSelector: { 'node-role.kubernetes.io/worker-cnf': '' }, numVfs: 16, nicSelector: { pfNames: ['ens2f0'] }, deviceType: 'vfio-pci' });
cr('sriovnetwork.openshift.io/v1', 'SriovNetwork', 'openshift-sriov-network-operator', 'n3-dataplane', { resourceName: 'n3_dpdk', networkNamespace: 'telco-edge', vlan: 310, ipam: '{"type":"whereabouts","range":"203.0.113.0/26"}' });
cr('performance.openshift.io/v2', 'PerformanceProfile', null, 'cnf-dataplane', { cpu: { isolated: '4-47', reserved: '0-3' }, hugepages: { defaultHugepagesSize: '1G', pages: [{ size: '1G', count: 32 }] }, nodeSelector: { 'node-role.kubernetes.io/worker-cnf': '' }, numa: { topologyPolicy: 'single-numa-node' }, realTimeKernel: { enabled: false } });
add({ apiVersion: 'node.k8s.io/v1', kind: 'RuntimeClass', metadata: meta('performance-cnf-dataplane'), handler: 'high-performance' });
add({ apiVersion: 'scheduling.k8s.io/v1', kind: 'PriorityClass', metadata: meta('kestrel-critical'), globalDefault: false });
add({ apiVersion: 'networking.k8s.io/v1', kind: 'IngressClass', metadata: meta('openshift-default'), spec: { controller: 'openshift.io/ingress-to-route' } });

// ================================================================= applications
// ---- retail-web: storefront, classic Deployments, blue/green and wildcard Routes, an Ingress, an HPA
appNs('retail-web', 'storefront', { description: 'Customer-facing web shop' });
sa('retail-web', 'storefront');
imageStream('retail-web', 'storefront', ['latest', 'v41', 'v42'], { local: true });
buildConfig('retail-web', 'storefront', s2i('nodejs:latest'), { contextDir: 'web', sourceSecret: 'git-credentials', imageTrigger: true });
for (const color of ['blue', 'green']) {
  deployment('retail-web', `storefront-${color}`, pod(`storefront-${color}`, [container('web', `${REG}/retail-web/storefront:${color === 'blue' ? 'v41' : 'v42'}`, { ports: [8080], probe: 8080, env: ['API_URL', 'SESSION_SECRET'] })], { serviceAccountName: 'storefront', labels: { version: color } }),
    { replicas: color === 'blue' ? 6 : 2, partOf: 'storefront', annotations: { 'image.openshift.io/triggers': `[{"from":{"kind":"ImageStreamTag","name":"storefront:${color === 'blue' ? 'v41' : 'v42'}"},"fieldPath":"spec.template.spec.containers[0].image"}]` } });
  service('retail-web', `storefront-${color}`, [{ name: 'http', port: 8080, targetPort: 8080 }]);
}
route('retail-web', 'shop', 'storefront-blue', { host: 'shop.kestrel.example.com', weight: 90, alternateBackends: [['storefront-green', 10]], tls: ownCert('edge'), annotations: { 'haproxy.router.openshift.io/balance': 'roundrobin', 'haproxy.router.openshift.io/disable_cookies': 'true', 'haproxy.router.openshift.io/timeout': '90s' } });
route('retail-web', 'shop-wildcard', 'storefront-blue', { host: 'stores.kestrel.example.com', wildcardPolicy: 'Subdomain', tls: ownCert('edge') });
route('retail-web', 'shop-preview', 'storefront-green', { host: null, tls: { termination: 'edge', insecureEdgeTerminationPolicy: 'Redirect' }, annotations: { 'haproxy.router.openshift.io/ip_whitelist': '192.0.2.0/24' } });
deployment('retail-web', 'cdn-cache', pod('cdn-cache', [container('varnish', 'docker.io/library/varnish:7.4', { ports: [6081], securityContext: { runAsUser: 0 } })], { serviceAccountName: 'cdn-cache' }), { replicas: 3, partOf: 'storefront' });
sa('retail-web', 'cdn-cache'); sccBinding('retail-web', 'anyuid', 'cdn-cache');
service('retail-web', 'cdn-cache', [{ name: 'http', port: 80, targetPort: 6081 }]);
add({ apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: meta('assets', 'retail-web', { annotations: { 'route.openshift.io/termination': 'edge', 'haproxy.router.openshift.io/rewrite-target': '/' } }), spec: { ingressClassName: 'openshift-default', tls: [{ hosts: ['assets.kestrel.example.com'], secretName: 'assets-tls' }], rules: [{ host: 'assets.kestrel.example.com', http: { paths: [{ path: '/static', pathType: 'Prefix', backend: { service: { name: 'cdn-cache', port: { number: 80 } } } }] } }] } });
secret('retail-web', 'assets-tls', 'kubernetes.io/tls'); secret('retail-web', 'git-credentials', 'kubernetes.io/basic-auth'); secret('retail-web', 'storefront-session');
hpa('retail-web', 'storefront-blue', 'Deployment', 4, 20, 65); pdb('retail-web', 'storefront-blue', 3);
netpol('retail-web', 'allow-from-router', { podSelector: {}, policyTypes: ['Ingress'], ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'network.openshift.io/policy-group': 'ingress' } } }] }] });
netpol('retail-web', 'allow-same-namespace', { podSelector: {}, ingress: [{ from: [{ podSelector: {} }] }] });
quota('retail-web', { 'requests.cpu': '40', 'requests.memory': '80Gi', 'persistentvolumeclaims': '10' }); limits('retail-web');
serviceMonitor('retail-web', 'storefront-blue', 'http');

// ---- retail-api: DeploymentConfigs with image triggers and deployer hooks, service-CA certificates, re-encrypt Routes
appNs('retail-api', 'commerce', { description: 'Catalogue, cart and order APIs' });
for (const s of ['catalog', 'cart', 'orders']) {
  imageStream('retail-api', s, ['latest', 'prod']);
  buildConfig('retail-api', s, s2i('ubi8-openjdk-17:latest'), { repo: `commerce/${s}`, sourceSecret: 'git-credentials', imageTrigger: true });
  dc('retail-api', s, pod(s, [container(s, `${REG}/retail-api/${s}:prod`, { ports: [8443], probe: 8443, env: ['DB_URL', 'DB_PASSWORD', 'KAFKA_BOOTSTRAP'], mounts: [['tls', '/etc/tls'], ['trust', '/etc/trust']] })],
    { volumes: [{ name: 'tls', secret: { secretName: `${s}-serving-cert` } }, { name: 'trust', configMap: { name: 'service-ca-bundle' } }] }),
    { replicas: s === 'orders' ? 4 : 3, partOf: 'commerce', triggers: [{ type: 'ConfigChange' }, imageTrigger(s, `${s}:prod`)],
      strategy: s === 'orders' ? { type: 'Recreate', recreateParams: { timeoutSeconds: 600, pre: { failurePolicy: 'Abort', execNewPod: { containerName: 'orders', command: ['/opt/app/migrate.sh'] } }, post: { failurePolicy: 'Ignore', execNewPod: { containerName: 'orders', command: ['/opt/app/warm-cache.sh'] } } } }
        : { type: 'Rolling', rollingParams: { maxSurge: '25%', maxUnavailable: 0, ...(s === 'cart' ? { pre: { failurePolicy: 'Retry', execNewPod: { containerName: 'cart', command: ['/opt/app/check-schema.sh'] } } } : {}) } } });
  service('retail-api', s, [{ name: 'https', port: 8443, targetPort: 8443 }], { annotations: { 'service.beta.openshift.io/serving-cert-secret-name': `${s}-serving-cert` } });
  secret('retail-api', `${s}-serving-cert`, 'kubernetes.io/tls', { 'service.beta.openshift.io/originating-service-name': s });
  route('retail-api', s, s, { host: `api.kestrel.example.com`, path: `/${s}`, port: 'https', tls: ownCert('reencrypt', { destinationCACertificate: '[redacted]' }), annotations: { 'haproxy.router.openshift.io/rate-limit-connections': 'true', 'haproxy.router.openshift.io/rate-limit-connections.rate-http': '200' } });
  hpa('retail-api', s, 'DeploymentConfig', 3, 12, 70, 'apps.openshift.io/v1');
}
configMap('retail-api', 'service-ca-bundle', { annotations: { 'service.beta.openshift.io/inject-cabundle': 'true' } });
secret('retail-api', 'git-credentials', 'kubernetes.io/basic-auth'); secret('retail-api', 'db-credentials');
add({ apiVersion: 'batch/v1', kind: 'CronJob', metadata: meta('order-export', 'retail-api', { labels: { app: 'order-export', 'app.kubernetes.io/part-of': 'commerce' } }), spec: { schedule: '15 2 * * *', concurrencyPolicy: 'Forbid', jobTemplate: { spec: { template: { spec: { restartPolicy: 'OnFailure', containers: [container('export', `${REG}/retail-api/orders:prod`, { env: ['SFTP_HOST', 'SFTP_KEY'], mounts: [['out', '/export']] })], volumes: [pvcVol('out', 'order-exports')] } } } } } });
bound('retail-api', 'order-exports', '50Gi', 'ocs-storagecluster-cephfs', { mode: 'ReadWriteMany', app: 'order-export' });
cr('k8s.ovn.org/v1', 'EgressFirewall', 'retail-api', 'default', { egress: [{ type: 'Allow', to: { dnsName: 'payments-gateway.example.net' } }, { type: 'Allow', to: { cidrSelector: '192.0.2.0/24' } }, { type: 'Deny', to: { cidrSelector: '0.0.0.0/0' } }] });
netpol('retail-api', 'default-deny', { podSelector: {}, policyTypes: ['Ingress'] });
netpol('retail-api', 'allow-web-and-router', { podSelector: {}, ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'retail-web' } } }, { namespaceSelector: { matchLabels: { 'network.openshift.io/policy-group': 'ingress' } } }] }] });
quota('retail-api', { 'requests.cpu': '60', 'requests.memory': '120Gi' }); limits('retail-api');

// ---- payments: mesh member, passthrough TLS, fixed egress IP, registry.redhat.io images, a Vault agent
appNs('payments', 'payments', { description: 'Card payments (PCI scope)', labels: { 'kestrel.example.com/egress': 'payments', 'maistra.io/member-of': 'istio-system' }, annotations: { 'openshift.io/node-selector': 'topology.kubernetes.io/zone=rack-a' } });
sa('payments', 'gateway', { imagePullSecrets: ['redhat-registry-pull'] });
deployment('payments', 'payment-gateway', pod('payment-gateway', [container('gateway', 'registry.redhat.io/ubi9/openjdk-17-runtime:1.18', { ports: [8443], env: ['HSM_PIN', 'ACQUIRER_URL'], mounts: [['hsm', '/dev/hsm'], ['vault', '/vault/secrets']] })],
  { serviceAccountName: 'gateway', imagePullSecrets: ['redhat-registry-pull'], priorityClassName: 'kestrel-critical', annotations: { 'sidecar.istio.io/inject': 'true', 'vault.hashicorp.com/agent-inject': 'true', 'vault.hashicorp.com/role': 'payments-gateway' },
    volumes: [{ name: 'hsm', hostPath: { path: '/dev/bus/usb', type: 'Directory' } }, { name: 'vault', emptyDir: { medium: 'Memory' } }],
    affinity: { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { app: 'payment-gateway' } }, topologyKey: 'kubernetes.io/hostname' }] } } }), { replicas: 3, partOf: 'payments' });
sccBinding('payments', 'hostmount-anyuid', 'gateway');
service('payments', 'payment-gateway', [{ name: 'tls', port: 8443, targetPort: 8443 }]);
route('payments', 'pay', 'payment-gateway', { host: 'pay.kestrel.example.com', port: 'tls', tls: { termination: 'passthrough', insecureEdgeTerminationPolicy: 'None' } });
deployment('payments', 'fraud-scoring', pod('fraud-scoring', [container('scoring', 'registry.redhat.io/rhel9/python-311:1-66', { ports: [8080], env: ['MODEL_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] })], { annotations: { 'sidecar.istio.io/inject': 'true' }, imagePullSecrets: ['redhat-registry-pull'] }), { replicas: 2, partOf: 'payments' });
service('payments', 'fraud-scoring', [{ name: 'http', port: 8080, targetPort: 8080 }]);
cr('objectbucket.io/v1alpha1', 'ObjectBucketClaim', 'payments', 'fraud-models', { generateBucketName: 'fraud-models', storageClassName: 'openshift-storage.noobaa.io' });
secret('payments', 'redhat-registry-pull', 'kubernetes.io/dockerconfigjson'); secret('payments', 'fraud-models');
cr('networking.istio.io/v1beta1', 'VirtualService', 'payments', 'payment-gateway', { hosts: ['payment-gateway'], http: [{ route: [{ destination: { host: 'payment-gateway', subset: 'v1' } }], retries: { attempts: 3, perTryTimeout: '2s' } }] });
cr('networking.istio.io/v1beta1', 'DestinationRule', 'payments', 'payment-gateway', { host: 'payment-gateway', trafficPolicy: { tls: { mode: 'ISTIO_MUTUAL' } }, subsets: [{ name: 'v1', labels: { version: 'v1' } }] });
cr('security.istio.io/v1beta1', 'PeerAuthentication', 'payments', 'default', { mtls: { mode: 'STRICT' } });
cr('security.istio.io/v1beta1', 'AuthorizationPolicy', 'payments', 'gateway-callers', { selector: { matchLabels: { app: 'payment-gateway' } }, action: 'ALLOW', rules: [{ from: [{ source: { principals: ['cluster.local/ns/retail-api/sa/default'] } }] }] });
cr('maistra.io/v2', 'ServiceMeshControlPlane', 'istio-system', 'basic', { version: 'v2.5', security: { dataPlane: { mtls: true } }, addons: { kiali: { enabled: true }, grafana: { enabled: true } } });
cr('maistra.io/v1', 'ServiceMeshMemberRoll', 'istio-system', 'default', { members: ['payments', 'payments-db'] });
netpol('payments', 'default-deny', { podSelector: {}, policyTypes: ['Ingress', 'Egress'] });
netpol('payments', 'allow-api-and-mesh', { podSelector: {}, ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'retail-api' } } }, { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'istio-system' } } }] }], egress: [{ to: [{ namespaceSelector: {} }] }] });
pdb('payments', 'payment-gateway', 2); quota('payments', { 'requests.cpu': '24', 'requests.memory': '48Gi' });

// ---- payments-db: PostgreSQL run by an operator, on local NVMe and Ceph block, with scheduled backups
appNs('payments-db', 'payments', { description: 'Payments ledger database', labels: { 'maistra.io/member-of': 'istio-system' } });
cr('postgres-operator.crunchydata.com/v1beta1', 'PostgresCluster', 'payments-db', 'ledger', { postgresVersion: 15, instances: [{ name: 'pg', replicas: 3, dataVolumeClaimSpec: { accessModes: ['ReadWriteOnce'], storageClassName: 'local-nvme', resources: { requests: { storage: '400Gi' } } } }], backups: { pgbackrest: { repos: [{ name: 'repo1', volume: { volumeClaimSpec: { accessModes: ['ReadWriteOnce'], storageClassName: 'ocs-storagecluster-ceph-rbd', resources: { requests: { storage: '800Gi' } } } } }] } } });
const pgOwner = { apiVersion: 'postgres-operator.crunchydata.com/v1beta1', kind: 'PostgresCluster', name: 'ledger', uid: '00000000-0000-4000-8000-0000000000a1', controller: true };
sa('payments-db', 'ledger-instance');
for (let i = 0; i < 3; i++) {
  statefulSet('payments-db', `ledger-pg-${i}`, pod(`ledger-pg-${i}`, [container('database', 'registry.connect.redhat.com/crunchydata/crunchy-postgres:ubi8-15.5-0', { ports: [5432], resources: { requests: { cpu: '4', memory: '32Gi', 'hugepages-2Mi': '8Gi' }, limits: { cpu: '4', memory: '32Gi', 'hugepages-2Mi': '8Gi' } }, mounts: [['postgres-data', '/pgdata']] }),
    container('replication-cert-copy', 'registry.connect.redhat.com/crunchydata/crunchy-postgres:ubi8-15.5-0')], { serviceAccountName: 'ledger-instance', labels: { 'postgres-operator.crunchydata.com/cluster': 'ledger' }, volumes: [pvcVol('postgres-data', `ledger-pg-${i}-pgdata`)],
    nodeSelector: { 'kubernetes.io/hostname': `worker-${i + 3}.ocp-prod.kestrel.example.com` }, securityContext: { fsGroup: 26 } }), [], { replicas: 1, partOf: 'ledger', owner: pgOwner });
  bound('payments-db', `ledger-pg-${i}-pgdata`, '400Gi', 'local-nvme', { app: `ledger-pg-${i}`, local: `nvme${i}n1`, node: `worker-${i + 3}.ocp-prod.kestrel.example.com` });
}
statefulSet('payments-db', 'ledger-repo-host', pod('ledger-repo-host', [container('pgbackrest', 'registry.connect.redhat.com/crunchydata/crunchy-pgbackrest:ubi8-2.47-2', { mounts: [['repo1', '/pgbackrest/repo1']] })], { volumes: [pvcVol('repo1', 'ledger-repo1')] }), [], { replicas: 1, partOf: 'ledger', owner: pgOwner });
bound('payments-db', 'ledger-repo1', '800Gi', 'ocs-storagecluster-ceph-rbd', { app: 'ledger-repo-host' });
service('payments-db', 'ledger-primary', [{ name: 'postgres', port: 5432, targetPort: 5432 }], { app: 'ledger-pg-0' });
service('payments-db', 'ledger-replicas', [{ name: 'postgres', port: 5432, targetPort: 5432 }], { app: 'ledger-pg-1' });
netpol('payments-db', 'allow-payments', { podSelector: {}, ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'payments' } } }, { podSelector: {} }], ports: [{ port: 5432 }] }] });
cr('velero.io/v1', 'Schedule', 'openshift-adp', 'payments-db-nightly', { schedule: '0 1 * * *', template: { includedNamespaces: ['payments-db'], snapshotMoveData: true, ttl: '720h0m0s' } });

// ---- messaging: Kafka by AMQ Streams, a MetalLB address for outside clients
appNs('messaging', 'platform-data', { description: 'Event backbone' });
cr('kafka.strimzi.io/v1beta2', 'Kafka', 'messaging', 'events', { kafka: { version: '3.6.0', replicas: 3, listeners: [{ name: 'tls', port: 9093, type: 'internal', tls: true }, { name: 'external', port: 9094, type: 'loadbalancer', tls: true }], storage: { type: 'persistent-claim', size: '500Gi', class: 'ocs-storagecluster-ceph-rbd' } }, zookeeper: { replicas: 3, storage: { type: 'persistent-claim', size: '20Gi', class: 'ocs-storagecluster-ceph-rbd' } }, entityOperator: { topicOperator: {}, userOperator: {} } });
const kafkaOwner = { apiVersion: 'kafka.strimzi.io/v1beta2', kind: 'Kafka', name: 'events', uid: '00000000-0000-4000-8000-0000000000b1', controller: true };
statefulSet('messaging', 'events-kafka', pod('events-kafka', [container('kafka', 'registry.redhat.io/amq-streams/kafka-36-rhel8:2.6.0', { ports: [9092, 9093, 9094], resources: { requests: { cpu: '2', memory: '16Gi' }, limits: { cpu: '4', memory: '16Gi' } }, mounts: [['data', '/var/lib/kafka/data']] })], { labels: { 'strimzi.io/cluster': 'events' } }), [['data', '500Gi', 'ocs-storagecluster-ceph-rbd']], { partOf: 'events', owner: kafkaOwner });
statefulSet('messaging', 'events-zookeeper', pod('events-zookeeper', [container('zookeeper', 'registry.redhat.io/amq-streams/kafka-36-rhel8:2.6.0', { ports: [2181], mounts: [['data', '/var/lib/zookeeper']] })], { labels: { 'strimzi.io/cluster': 'events' } }), [['data', '20Gi', 'ocs-storagecluster-ceph-rbd']], { partOf: 'events', owner: kafkaOwner });
for (let i = 0; i < 3; i++) { bound('messaging', `data-events-kafka-${i}`, '500Gi', 'ocs-storagecluster-ceph-rbd', { app: 'events-kafka' }); bound('messaging', `data-events-zookeeper-${i}`, '20Gi', 'ocs-storagecluster-ceph-rbd', { app: 'events-zookeeper' }); }
service('messaging', 'events-kafka-bootstrap', [{ name: 'tls', port: 9093, targetPort: 9093 }], { app: 'events-kafka' });
service('messaging', 'events-kafka-external-bootstrap', [{ name: 'external', port: 9094, targetPort: 9094 }], { app: 'events-kafka', type: 'LoadBalancer', loadBalancerIP: '192.0.2.120', externalTrafficPolicy: 'Local', annotations: { 'metallb.universe.tf/address-pool': 'prod-internal', 'metallb.universe.tf/allow-shared-ip': 'events' } });
for (const t of ['orders', 'payments', 'inventory']) cr('kafka.strimzi.io/v1beta2', 'KafkaTopic', 'messaging', t, { partitions: 12, replicas: 3 }, { labels: { 'strimzi.io/cluster': 'events' } });
cr('kafka.strimzi.io/v1beta2', 'KafkaUser', 'messaging', 'retail-api', { authentication: { type: 'tls' } }, { labels: { 'strimzi.io/cluster': 'events' } });
deployment('messaging', 'schema-registry', pod('schema-registry', [container('registry', 'quay.io/apicurio/apicurio-registry-kafkasql:2.5.8.Final', { ports: [8080] })]), { replicas: 2, partOf: 'events' });
service('messaging', 'schema-registry', [{ name: 'http', port: 8080, targetPort: 8080 }]);
route('messaging', 'schema-registry', 'schema-registry', { tls: { termination: 'edge' } });

// ---- analytics: shared CephFS, object storage, Elasticsearch on LVM, a GPU-free batch job
appNs('analytics', 'data-science', { description: 'Reporting and search' });
deployment('analytics', 'superset', pod('superset', [container('superset', 'quay.io/kestrel/superset:3.0.2', { ports: [8088], mounts: [['shared', '/app/shared']] })], { volumes: [pvcVol('shared', 'reports-shared')] }), { replicas: 2 });
deployment('analytics', 'report-worker', pod('report-worker', [container('worker', 'quay.io/kestrel/superset:3.0.2', { mounts: [['shared', '/app/shared']] })], { volumes: [pvcVol('shared', 'reports-shared')] }), { replicas: 4 });
bound('analytics', 'reports-shared', '200Gi', 'ocs-storagecluster-cephfs', { mode: 'ReadWriteMany', app: 'superset' });
service('analytics', 'superset', [{ name: 'http', port: 8088, targetPort: 8088 }]);
route('analytics', 'reports', 'superset', { host: 'reports.kestrel.example.com', tls: ownCert('edge'), annotations: { 'haproxy.router.openshift.io/timeout': '5m', 'haproxy.router.openshift.io/hsts_header': 'max-age=31536000;includeSubDomains' } });
cr('elasticsearch.k8s.elastic.co/v1', 'Elasticsearch', 'analytics', 'search', { version: '8.11.1', nodeSets: [{ name: 'data', count: 3, volumeClaimTemplates: [{ metadata: { name: 'elasticsearch-data' }, spec: { storageClassName: 'lvms-vg1', resources: { requests: { storage: '300Gi' } } } }] }] });
statefulSet('analytics', 'search-es-data', pod('search-es-data', [container('elasticsearch', 'docker.elastic.co/elasticsearch/elasticsearch:8.11.1', { ports: [9200, 9300], resources: { requests: { cpu: '2', memory: '16Gi' }, limits: { memory: '16Gi' } }, mounts: [['elasticsearch-data', '/usr/share/elasticsearch/data']] })],
  { initContainers: [container('sysctl', 'docker.elastic.co/elasticsearch/elasticsearch:8.11.1', { securityContext: { privileged: true, runAsUser: 0 } })], serviceAccountName: 'search' }), [['elasticsearch-data', '300Gi', 'lvms-vg1']], { owner: { apiVersion: 'elasticsearch.k8s.elastic.co/v1', kind: 'Elasticsearch', name: 'search', uid: '00000000-0000-4000-8000-0000000000c1', controller: true } });
sa('analytics', 'search'); sccBinding('analytics', 'privileged', 'search');
for (let i = 0; i < 3; i++) bound('analytics', `elasticsearch-data-search-es-data-${i}`, '300Gi', 'lvms-vg1', { app: 'search-es-data', node: `worker-${i}.ocp-prod.kestrel.example.com` });
service('analytics', 'search-es-http', [{ name: 'https', port: 9200, targetPort: 9200 }], { app: 'search-es-data' });
cr('objectbucket.io/v1alpha1', 'ObjectBucketClaim', 'analytics', 'report-archive', { generateBucketName: 'report-archive', storageClassName: 'ocs-storagecluster-ceph-rgw' });
add({ apiVersion: 'batch/v1', kind: 'CronJob', metadata: meta('nightly-etl', 'analytics', { labels: { app: 'nightly-etl' } }), spec: { schedule: '0 3 * * *', jobTemplate: { spec: { template: { spec: { restartPolicy: 'Never', containers: [container('etl', `${REG}/analytics/etl:latest`, { env: ['WAREHOUSE_DSN', 'BUCKET_HOST'], resources: { requests: { cpu: '8', memory: '64Gi' }, limits: { cpu: '8', memory: '64Gi' } } })] } } } } } });
imageStream('analytics', 'etl', ['latest']);
buildConfig('analytics', 'etl', { type: 'Docker', dockerStrategy: { dockerfilePath: 'Dockerfile', from: { kind: 'DockerImage', name: 'registry.redhat.io/ubi9/python-311:latest' } } }, { repo: 'data-science/etl', pushSecret: 'builder-dockercfg' });
service('analytics', 'warehouse', [], { externalName: 'dwh01.corp.kestrel.example.com' });

// ---- legacy-erp: lifted years ago; root, host ports, hostPath, a custom SCC, a Custom-strategy DeploymentConfig, NodePort and external IPs
appNs('legacy-erp', 'erp', { description: 'ERP moved from VMs in 2019', annotations: { 'openshift.io/node-selector': 'node-role.kubernetes.io/worker=' } });
sa('legacy-erp', 'erp-core'); sa('legacy-erp', 'erp-batch'); sccBinding('legacy-erp', 'anyuid', 'erp-batch');
imageStream('legacy-erp', 'erp-core', ['latest', '7.4.2']); imageStream('legacy-erp', 'erp-web', ['latest']);
buildConfig('legacy-erp', 'erp-web', s2i('php:latest'), { repo: 'erp/web' });
buildConfig('legacy-erp', 'erp-core', { type: 'Custom', customStrategy: { from: { kind: 'DockerImage', name: `${REG}/legacy-erp/erp-builder:latest` }, exposeDockerSocket: true } }, { repo: 'erp/core', outputKind: 'DockerImage', output: 'registry.corp.kestrel.example.com/erp/erp-core:7.4.2', pushSecret: 'corp-registry' });
dc('legacy-erp', 'erp-core', pod('erp-core', [container('erp', `${REG}/legacy-erp/erp-core:7.4.2`, { ports: [8000, 3200], env: ['ORACLE_SID', 'LICENSE_KEY'], securityContext: { runAsUser: 0, capabilities: { add: ['SYS_TIME', 'IPC_LOCK'] } }, resources: { requests: { cpu: '8', memory: '48Gi' }, limits: { cpu: '16', memory: '64Gi' } }, mounts: [['data', '/opt/erp/data'], ['interfaces', '/interfaces'], ['license', '/etc/erp-license']] })],
  { serviceAccountName: 'erp-core', volumes: [pvcVol('data', 'erp-data'), pvcVol('interfaces', 'erp-interfaces'), { name: 'license', hostPath: { path: '/etc/erp-license', type: 'Directory' } }], nodeSelector: { 'kubernetes.io/hostname': 'worker-5.ocp-prod.kestrel.example.com' } }),
  { replicas: 1, partOf: 'erp', strategy: { type: 'Custom', customParams: { image: `${REG}/legacy-erp/erp-deployer:latest`, command: ['/deploy.sh'] } }, triggers: [imageTrigger('erp', 'erp-core:7.4.2')] });
dc('legacy-erp', 'erp-web', pod('erp-web', [container('web', `${REG}/legacy-erp/erp-web:latest`, { ports: [8080], env: ['ERP_HOST'] })]), { replicas: 2, partOf: 'erp', triggers: [{ type: 'ConfigChange' }, imageTrigger('web', 'erp-web:latest')] });
bound('legacy-erp', 'erp-data', '1Ti', 'ocs-storagecluster-ceph-rbd', { app: 'erp-core' });
bound('legacy-erp', 'erp-interfaces', '100Gi', 'ocs-storagecluster-cephfs', { mode: 'ReadWriteMany', app: 'erp-core' });
service('legacy-erp', 'erp-core', [{ name: 'app', port: 8000, targetPort: 8000 }, { name: 'rfc', port: 3200, targetPort: 3200, nodePort: 32200 }], { type: 'NodePort' });
service('legacy-erp', 'erp-rfc-fixed', [{ name: 'rfc', port: 3200, targetPort: 3200 }], { app: 'erp-core', externalIPs: ['192.0.2.77'] });
service('legacy-erp', 'erp-web', [{ name: 'http', port: 8080, targetPort: 8080 }]);
route('legacy-erp', 'erp', 'erp-web', { host: 'erp.corp.kestrel.example.com', tls: ownCert('edge'), annotations: { 'haproxy.router.openshift.io/timeout': '10m', 'router.openshift.io/cookie_name': 'ERPSESSION' } });
route('legacy-erp', 'erp-insecure', 'erp-web', { host: 'erp-old.corp.kestrel.example.com' });
add({ apiVersion: 'apps/v1', kind: 'DaemonSet', metadata: meta('erp-print-spooler', 'legacy-erp', { labels: { app: 'erp-print-spooler', 'app.kubernetes.io/part-of': 'erp' } }), spec: { selector: { matchLabels: { app: 'erp-print-spooler' } }, template: pod('erp-print-spooler', [container('cups', 'docker.io/kestrel/cups:2.4', { ports: [631], securityContext: { privileged: true } })], { serviceAccountName: 'erp-batch', hostNetwork: true, volumes: [{ name: 'spool', hostPath: { path: '/var/spool/cups' } }] }) } });
add({ apiVersion: 'batch/v1', kind: 'CronJob', metadata: meta('month-end-close', 'legacy-erp', { labels: { app: 'month-end-close', 'app.kubernetes.io/part-of': 'erp' } }), spec: { schedule: '0 22 28-31 * *', jobTemplate: { spec: { template: { spec: { serviceAccountName: 'erp-batch', restartPolicy: 'Never', containers: [container('close', `${REG}/legacy-erp/erp-core:7.4.2`, { securityContext: { runAsUser: 0 }, mounts: [['data', '/opt/erp/data']] })], volumes: [pvcVol('data', 'erp-data')] } } } } } });
secret('legacy-erp', 'corp-registry', 'kubernetes.io/dockerconfigjson'); secret('legacy-erp', 'erp-license');
service('legacy-erp', 'oracle', [], { externalName: 'ora-scan.corp.kestrel.example.com' });

// ---- ml-inference: GPUs, NFD-based scheduling, a large model cache
appNs('ml-inference', 'data-science', { description: 'Recommendation and vision models' });
deployment('ml-inference', 'recommender', pod('recommender', [container('triton', 'nvcr.io/nvidia/tritonserver:23.12-py3', { ports: [8000, 8001], resources: { requests: { cpu: '8', memory: '32Gi', 'nvidia.com/gpu': '1' }, limits: { cpu: '8', memory: '32Gi', 'nvidia.com/gpu': '1' } }, mounts: [['models', '/models'], ['shm', '/dev/shm']] })],
  { volumes: [pvcVol('models', 'model-cache'), { name: 'shm', emptyDir: { medium: 'Memory', sizeLimit: '8Gi' } }], nodeSelector: { 'nvidia.com/gpu.product': 'NVIDIA-A40', 'feature.node.kubernetes.io/cpu-cpuid.AVX512F': 'true' }, tolerations: [{ key: 'nvidia.com/gpu', operator: 'Exists', effect: 'NoSchedule' }], imagePullSecrets: ['ngc-pull'] }), { replicas: 4 });
deployment('ml-inference', 'vision-batch', pod('vision-batch', [container('worker', `${REG}/ml-inference/vision:latest`, { resources: { requests: { cpu: '4', memory: '16Gi', 'nvidia.com/gpu': '2' }, limits: { 'nvidia.com/gpu': '2' } }, mounts: [['models', '/models']] })],
  { volumes: [pvcVol('models', 'model-cache')], nodeSelector: { 'node-role.kubernetes.io/gpu': '' }, tolerations: [{ key: 'nvidia.com/gpu', operator: 'Exists', effect: 'NoSchedule' }] }), { replicas: 2 });
imageStream('ml-inference', 'vision', ['latest']);
bound('ml-inference', 'model-cache', '750Gi', 'ocs-storagecluster-cephfs', { mode: 'ReadWriteMany', app: 'recommender' });
service('ml-inference', 'recommender', [{ name: 'http', port: 8000, targetPort: 8000 }, { name: 'grpc', port: 8001, targetPort: 8001 }]);
route('ml-inference', 'recommender', 'recommender', { tls: { termination: 'edge' }, annotations: { 'haproxy.router.openshift.io/timeout': '120s' } });
route('ml-inference', 'recommender-grpc', 'recommender', { host: 'recommender-grpc.kestrel.example.com', port: 'grpc', tls: { termination: 'passthrough' } });
secret('ml-inference', 'ngc-pull', 'kubernetes.io/dockerconfigjson');
cr('nvidia.com/v1', 'ClusterPolicy', null, 'gpu-cluster-policy', { driver: { enabled: true }, toolkit: { enabled: true }, devicePlugin: { enabled: true } });

// ---- telco-edge: a network function with SR-IOV, hugepages, pinned CPUs and a second network
appNs('telco-edge', 'network', { description: 'Private 5G user plane for stores' });
sa('telco-edge', 'upf');
cr('k8s.cni.cncf.io/v1', 'NetworkAttachmentDefinition', 'telco-edge', 'n3-dataplane', { config: '{"cniVersion":"0.3.1","type":"sriov","vlan":310,"ipam":{"type":"whereabouts","range":"203.0.113.0/26"}}' }, { annotations: { 'k8s.v1.cni.cncf.io/resourceName': 'openshift.io/n3_dpdk' } });
cr('k8s.cni.cncf.io/v1', 'NetworkAttachmentDefinition', 'telco-edge', 'oam-macvlan', { config: '{"cniVersion":"0.3.1","type":"macvlan","master":"bond0.120","ipam":{"type":"static"}}' });
statefulSet('telco-edge', 'upf', pod('upf', [container('upf', 'registry.corp.kestrel.example.com/network/upf:5.2.1', { ports: [8805], securityContext: { privileged: true, capabilities: { add: ['NET_ADMIN', 'IPC_LOCK', 'SYS_NICE'] } },
  resources: { requests: { cpu: '16', memory: '32Gi', 'hugepages-1Gi': '16Gi', 'openshift.io/n3_dpdk': '2' }, limits: { cpu: '16', memory: '32Gi', 'hugepages-1Gi': '16Gi', 'openshift.io/n3_dpdk': '2' } }, mounts: [['hugepages', '/dev/hugepages'], ['state', '/var/lib/upf']] })],
  { serviceAccountName: 'upf', runtimeClassName: 'performance-cnf-dataplane', hostNetwork: false, annotations: { 'k8s.v1.cni.cncf.io/networks': 'n3-dataplane, oam-macvlan', 'cpu-load-balancing.crio.io': 'disable', 'irq-load-balancing.crio.io': 'disable' },
    nodeSelector: { 'node-role.kubernetes.io/worker-cnf': '' }, tolerations: [{ key: 'kestrel.example.com/dedicated', operator: 'Exists', effect: 'NoSchedule' }], volumes: [{ name: 'hugepages', emptyDir: { medium: 'HugePages' } }] }), [['state', '10Gi', 'lvms-vg1']], { replicas: 2 });
for (let i = 0; i < 2; i++) bound('telco-edge', `state-upf-${i}`, '10Gi', 'lvms-vg1', { app: 'upf', node: `edge-${i}.ocp-prod.kestrel.example.com` });
service('telco-edge', 'upf-pfcp', [{ name: 'pfcp', port: 8805, targetPort: 8805, protocol: 'UDP' }], { app: 'upf', type: 'LoadBalancer', loadBalancerIP: '198.51.100.20', annotations: { 'metallb.universe.tf/address-pool': 'prod-public' } });
deployment('telco-edge', 'smf', pod('smf', [container('smf', 'registry.corp.kestrel.example.com/network/smf:5.2.1', { ports: [8080] })], { annotations: { 'k8s.v1.cni.cncf.io/networks': 'oam-macvlan' } }), { replicas: 2 });
service('telco-edge', 'smf', [{ name: 'sbi', port: 8080, targetPort: 8080 }]);

// ---- vm-workloads: OpenShift Virtualization. Virtual machines, not containers.
appNs('vm-workloads', 'infrastructure', { description: 'VMs not yet containerised' });
const vm = (name, cpu, memory, disk, o = {}) => { cr('kubevirt.io/v1', 'VirtualMachine', 'vm-workloads', name, { running: o.running !== false, dataVolumeTemplates: [{ metadata: { name: `${name}-rootdisk` }, spec: { storage: { resources: { requests: { storage: disk } }, storageClassName: 'ocs-storagecluster-ceph-rbd-virtualization' }, source: { registry: { url: `docker://${o.image || 'registry.redhat.io/rhel9/rhel-guest-image:9.3'}` } } } }],
  template: { metadata: { labels: { 'kubevirt.io/domain': name } }, spec: { domain: { cpu: { cores: cpu }, memory: { guest: memory }, devices: { disks: [{ name: 'rootdisk', disk: { bus: 'virtio' } }], interfaces: [{ name: 'default', masquerade: {} }, ...(o.bridge ? [{ name: 'vlan120', bridge: {} }] : [])] } },
    networks: [{ name: 'default', pod: {} }, ...(o.bridge ? [{ name: 'vlan120', multus: { networkName: 'vm-workloads/vlan120' } }] : [])], volumes: [{ name: 'rootdisk', dataVolume: { name: `${name}-rootdisk` } }] } } }, { labels: { app: name } });
  bound('vm-workloads', `${name}-rootdisk`, disk, 'ocs-storagecluster-ceph-rbd-virtualization', { app: name, volumeMode: 'Block', mode: 'ReadWriteMany' }); };
vm('win-licensing-01', 4, '16Gi', '120Gi', { image: 'registry.corp.kestrel.example.com/vm/windows2019:latest', bridge: true });
vm('oracle-rac-01', 16, '128Gi', '500Gi', { bridge: true }); vm('oracle-rac-02', 16, '128Gi', '500Gi', { bridge: true });
vm('ftp-gateway', 2, '4Gi', '60Gi'); vm('jump-rhel8', 2, '8Gi', '40Gi', { running: false });
cr('k8s.cni.cncf.io/v1', 'NetworkAttachmentDefinition', 'vm-workloads', 'vlan120', { config: '{"cniVersion":"0.3.1","type":"cnv-bridge","bridge":"br-vlan120","vlan":120}' });
service('vm-workloads', 'ftp-gateway', [{ name: 'ftp', port: 21, targetPort: 21 }], { app: 'ftp-gateway', type: 'LoadBalancer', annotations: { 'metallb.universe.tf/address-pool': 'prod-internal' } });

// ---- cicd: pipelines and GitOps that deploy all of the above
appNs('cicd', 'platform', { description: 'Build and delivery' });
sa('cicd', 'pipeline'); sccBinding('cicd', 'privileged', 'pipeline');
cr('tekton.dev/v1', 'Pipeline', 'cicd', 'build-and-deploy', { params: [{ name: 'git-url' }, { name: 'image' }], tasks: [{ name: 'clone', taskRef: { name: 'git-clone', kind: 'ClusterTask' } }, { name: 'build', taskRef: { name: 'buildah', kind: 'ClusterTask' }, runAfter: ['clone'] }, { name: 'deploy', taskRef: { name: 'openshift-client', kind: 'ClusterTask' }, runAfter: ['build'] }] });
cr('triggers.tekton.dev/v1beta1', 'EventListener', 'cicd', 'git-push', { serviceAccountName: 'pipeline', triggers: [{ name: 'push', template: { ref: 'build-and-deploy' } }] });
route('cicd', 'el-git-push', 'el-git-push', { tls: { termination: 'edge' }, port: 'http-listener' });
service('cicd', 'el-git-push', [{ name: 'http-listener', port: 8080, targetPort: 8080 }]);
bound('cicd', 'pipeline-workspace', '100Gi', 'ocs-storagecluster-cephfs', { mode: 'ReadWriteMany', app: 'pipeline' });
deployment('cicd', 'nexus', pod('nexus', [container('nexus', 'docker.io/sonatype/nexus3:3.63.0', { ports: [8081, 5000], mounts: [['data', '/nexus-data']], resources: { requests: { cpu: '2', memory: '8Gi' }, limits: { memory: '8Gi' } } })], { volumes: [pvcVol('data', 'nexus-data')], securityContext: { fsGroup: 200 } }), { replicas: 1, strategy: { type: 'Recreate' } });
bound('cicd', 'nexus-data', '300Gi', 'ocs-storagecluster-ceph-rbd', { app: 'nexus' });
service('cicd', 'nexus', [{ name: 'http', port: 8081, targetPort: 8081 }, { name: 'docker', port: 5000, targetPort: 5000 }]);
route('cicd', 'nexus', 'nexus', { tls: { termination: 'edge' } }); route('cicd', 'nexus-docker', 'nexus', { host: 'registry.corp.kestrel.example.com', port: 'docker', tls: ownCert('edge') });
for (const [app, namespace, repoPath] of [['storefront', 'retail-web', 'apps/storefront/overlays/prod'], ['commerce-apis', 'retail-api', 'apps/commerce/overlays/prod'], ['payments', 'payments', 'apps/payments'], ['events', 'messaging', 'platform/kafka']])
  cr('argoproj.io/v1alpha1', 'Application', 'openshift-gitops', app, { project: 'default', source: { repoURL: 'https://git.kestrel.example.com/platform/gitops.git', path: repoPath, targetRevision: 'main' }, destination: { server: 'https://kubernetes.default.svc', namespace }, syncPolicy: { automated: { prune: true, selfHeal: true } } });

// ---- identity: Red Hat SSO in front of the shop, with its own database
appNs('identity', 'security', { description: 'Customer and staff sign-in' });
cr('keycloak.org/v1alpha1', 'Keycloak', 'identity', 'sso', { instances: 2, externalAccess: { enabled: true } });
statefulSet('identity', 'keycloak', pod('keycloak', [container('keycloak', 'registry.redhat.io/rh-sso-7/sso76-openshift-rhel8:7.6', { ports: [8443], env: ['DB_ADDR', 'DB_PASSWORD', 'SSO_ADMIN_PASSWORD'] })], { imagePullSecrets: ['redhat-registry-pull'] }), [], { replicas: 2, owner: { apiVersion: 'keycloak.org/v1alpha1', kind: 'Keycloak', name: 'sso', uid: '00000000-0000-4000-8000-0000000000d1', controller: true } });
dc('identity', 'keycloak-postgresql', pod('keycloak-postgresql', [container('postgresql', `${REG}/openshift/postgresql:latest`, { ports: [5432], env: ['POSTGRESQL_PASSWORD'], mounts: [['data', '/var/lib/pgsql/data']] })], { volumes: [pvcVol('data', 'keycloak-postgresql')] }), { replicas: 1, strategy: { type: 'Recreate' }, triggers: [{ type: 'ConfigChange' }, imageTrigger('postgresql', 'postgresql:latest', 'openshift')] });
bound('identity', 'keycloak-postgresql', '20Gi', 'ocs-storagecluster-ceph-rbd', { app: 'keycloak-postgresql' });
service('identity', 'keycloak', [{ name: 'https', port: 8443, targetPort: 8443 }], { annotations: { 'service.beta.openshift.io/serving-cert-secret-name': 'sso-x509-https-secret' } });
service('identity', 'keycloak-postgresql', [{ name: 'postgresql', port: 5432, targetPort: 5432 }]);
route('identity', 'sso', 'keycloak', { host: 'login.kestrel.example.com', port: 'https', tls: ownCert('reencrypt') });
secret('identity', 'redhat-registry-pull', 'kubernetes.io/dockerconfigjson'); secret('identity', 'sso-x509-https-secret', 'kubernetes.io/tls');

// ---------------------------------------------------------------- the inventory
const apiVersions = [...new Set(['v1', 'apps/v1', 'batch/v1', 'networking.k8s.io/v1', 'storage.k8s.io/v1', 'policy/v1', 'autoscaling/v2', 'rbac.authorization.k8s.io/v1', 'security.openshift.io/v1', 'project.openshift.io/v1', 'template.openshift.io/v1', 'machineconfiguration.openshift.io/v1', ...items.map(i => i.apiVersion)])].sort();
const inventory = { apiVersion: 'v1', kind: 'List', sourceVersion: 'v1.27.10+c79e5e2',
  sample: { name: 'Kestrel Retail, OpenShift 4.14 on bare metal', note: 'Made up for testing and demonstration. Not taken from a real cluster.', generator: 'scripts/make-openshift-sample.cjs' },
  collection: { apiVersions }, items };
const out = JSON.stringify(inventory, null, 1) + '\n';
if (require.main !== module) { /* loaded by a test: write nothing */ }
else if (process.argv.includes('--stdout')) process.stdout.write(out);
else { const file = path.join(__dirname, '..', 'samples', 'openshift-baremetal-estate.json'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, out); console.log(`${file}: ${items.length} objects, ${Math.round(out.length / 1024)} KiB`); }
module.exports = { build: () => out };
