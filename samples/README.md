# Sample inventories

## `openshift-baremetal-estate.json`

A made-up OpenShift 4.14 estate on bare metal for a fictional company, "Kestrel Retail": 373 objects, 12 application namespaces, 34 volume entries of about 9 TiB. It is written by `scripts/make-openshift-sample.cjs` from OpenShift's documented object shapes.

**It is not taken from a real cluster.** It tests the Studio against our understanding of OpenShift, and is useful as a demonstration and as a regression fixture. It does not replace an inventory from a real estate, which will contain things nobody thought to write here.

Like a collected inventory it has no Secret or ConfigMap data, no environment values, no certificates or keys and no status. Host names are under `example.com` and addresses are from the documentation ranges.

### Use it

1. Create a new project in the Studio.
2. Under the source side, choose **Import file** and pick `openshift-baremetal-estate.json`.
3. Look at the **Source platform** card, the workload list, **Application groups** and **Stateful data**.

To change the sample, edit the generator and run `node scripts/make-openshift-sample.cjs`; `test-openshift-sample.cjs` fails if the committed file and the generator differ.

### What is in it

| Namespace | What it models |
|---|---|
| `retail-web` | Storefront on Deployments: blue/green Route with a 90/10 split, wildcard Route, router-assigned host, an Ingress served by the router, image triggers on Deployments, HPA, an `anyuid` cache |
| `retail-api` | Three DeploymentConfigs with ImageStream triggers and deployer hooks, service-CA certificates, re-encrypt Routes with rate limits, S2I builds, an egress firewall, an HPA on a DeploymentConfig |
| `payments` | Service mesh member, passthrough Route, fixed egress IP, `registry.redhat.io` images with a pull secret, hostPath device, Vault agent, object bucket claim, project node selector |
| `payments-db` | PostgreSQL run by the Crunchy operator on local NVMe disks pinned to nodes, hugepages, backups to Ceph block, an OADP schedule |
| `messaging` | Kafka and ZooKeeper run by AMQ Streams on Ceph block, external listener on a MetalLB address |
| `analytics` | Shared CephFS volume (ReadWriteMany), Elasticsearch on LVM storage with a privileged init container, Ceph object bucket, Docker-strategy build, ExternalName to a data warehouse |
| `legacy-erp` | An application lifted from VMs: root, added capabilities, hostPath, a custom SCC, a Custom-strategy DeploymentConfig, NodePort, external IPs, a host-network DaemonSet, a 1 TiB volume |
| `ml-inference` | GPU workloads scheduled by NVIDIA and node-feature labels, a 750 GiB shared model cache, a gRPC passthrough Route |
| `telco-edge` | A network function with SR-IOV and macvlan networks, 1 GiB hugepages, pinned CPUs, a performance RuntimeClass, a UDP LoadBalancer on a BGP-advertised MetalLB pool |
| `vm-workloads` | OpenShift Virtualization: five virtual machines with block-mode disks and a bridged VLAN |
| `cicd`, `identity` | Tekton pipeline and event listener, Nexus, Argo CD Applications; Red Hat SSO with a DeploymentConfig database |

Around them: 13 bare-metal nodes (control plane, workers, GPU, network-function), ODF, Local Storage and LVM storage classes, MetalLB pools and BGP peers, SR-IOV policy, a PerformanceProfile, five SCCs, 18 operator subscriptions, and OpenShift's own namespaces with a few of its workloads.

### What the Studio reports for it today

The source profile recognises **Red Hat OpenShift on bare metal**, version 4.14, and lists 39 items to replace and 47 to review:

| Finding | Count |
|---|---|
| Route has no equivalent object on VKS | 17 |
| Image is in the OpenShift internal registry | 12 |
| DeploymentConfig must become a Deployment | 6 |
| Service certificate issued by OpenShift's service CA | 4 |
| OpenShift platform operator | 14 |
| ImageStream tags are resolved by OpenShift | 8 |
| Image builds run on OpenShift | 7 |
| Service account relies on an SCC | 7 |
| Operator installed by OLM | 4 |
| Custom SCCs, project node selectors, egress IPs, egress firewall | 7 |

The general assessment adds its own findings for the 28 workloads it lists (storage mapping, mutable image tags, GPUs, secondary networks, host networking, privileged containers and others), and Stateful data plans the 34 volumes with nothing offered for zero-copy, as there are no vSphere disks.

### What it does not report yet

These are in the sample on purpose. Each is a gap to close in the OpenShift and bare-metal work:

- **DeploymentConfigs are not workloads.** The six are reported, but cannot be assessed, grouped or piloted, and the HPA that targets one is not connected to it.
- **Virtual machines** (OpenShift Virtualization) are not called out as something that belongs on vSphere, not on VKS.
- **Red Hat registries.** Images from `registry.redhat.io` and `registry.connect.redhat.com` need a Red Hat entitlement to pull; this is not flagged.
- **Bare-metal storage.** ODF block, file and object classes, local disks pinned to a node, and LVM storage are planned as ordinary volumes; object bucket claims are not mentioned at all.
- **MetalLB.** Address pools, BGP peers and the Services that ask for a pool or a fixed address are not tied together.
- **Node tuning.** Hugepages, pinned CPUs, the performance RuntimeClass and the PerformanceProfile behind them.
- **Router behaviour on other objects.** The Ingress served by the OpenShift router, `image.openshift.io/triggers` on Deployments, and service-CA bundles injected into ConfigMaps.
- **Service mesh membership** (Maistra control plane and member roll) as distinct from upstream Istio.
- **External IPs and NodePorts** that outside systems connect to.
- **Sizing.** Nothing translates the bare-metal nodes and the workloads' requests into VKS node pools.
- **No conversion.** Everything above is reported; nothing is rewritten for VKS.
