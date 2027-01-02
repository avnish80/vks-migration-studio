# VKS Migration Studio

Plan and pilot the move of Kubernetes workloads onto VMware vSphere Kubernetes Service (VKS).

Migration Studio analyses a source cluster inventory, compares it with a VKS target, and prepares a reviewable, isolated single-workload pilot. Separate local runners validate, deploy, observe, inspect and clean up that pilot against an explicit kubeconfig context.

> **Status: pre-release.** The automated suites use mocked cluster interfaces. VKS to VKS has been exercised in one lab (pilot, direct copy, Velero volume move, group cutover); it has not been used on production workloads. The engine never stops an application on the source and never switches traffic. Do not use this for production migrations yet.

## Run it on a VKS cluster

Use this when you can't run containers locally, or when the engine must reach clusters on your network. You need `kubectl` with admin access to the clusters involved.

1. **Publish the image (once per release).** On GitHub, **Releases** → **Draft a new release** → tag `v1.6.0-alpha.7` on `main` → **Publish**. CI builds and signs `ghcr.io/avnish80/vks-migration-studio:1.6.0-alpha.7`. The first time, make the package public: **Packages** → **vks-migration-studio** → **Package settings** → **Change visibility**. If your cluster can't pull from `ghcr.io`, copy the image into your Harbor and change `image:` in the manifest.
2. **Create a read-only collector login for each cluster to read** (source and target):
   ```bash
   scripts/collector-kubeconfig.sh my-source-context source.kubeconfig
   scripts/collector-kubeconfig.sh my-vks-context   target.kubeconfig
   (umask 077; KUBECONFIG=source.kubeconfig:target.kubeconfig kubectl config view --flatten > studio.kubeconfig)
   ```
   On Windows, use PowerShell. Keep `collector-kubeconfig.ps1` and `deploy\kubernetes\collector-rbac.yaml` in the repository layout (or the YAML next to the script):
   ```powershell
   .\scripts\collector-kubeconfig.ps1 -Context my-source-context -Output source.kubeconfig
   .\scripts\collector-kubeconfig.ps1 -Context my-vks-context -Output target.kubeconfig
   $env:KUBECONFIG = "source.kubeconfig;target.kubeconfig"
   kubectl config view --flatten | Set-Content -Encoding ascii studio.kubeconfig
   Remove-Item Env:KUBECONFIG
   ```
   (Use `Set-Content -Encoding ascii`, not `>`: Windows PowerShell's `>` writes UTF-16, which kubectl cannot read.)
   The collector can list exactly the kinds the inventory needs: workloads, networking, storage, RBAC and policy objects. It cannot read Secrets, ConfigMaps or Pods, or change anything. It can read Argo CD Applications and Flux HelmReleases, which may contain Helm values; the engine removes those values before storing anything. Its token does not expire like a `kubectl vsphere login` token, so keep these files private and delete them once the Secret below exists.
3. **Deploy the engine** to any cluster that can reach those API servers:
   ```bash
   kubectl apply -f deploy/kubernetes/vks-migration-studio.yaml
   kubectl -n vks-migration-studio create secret generic studio-kubeconfig --from-file=config=studio.kubeconfig
   ```
   The engine picks up the kubeconfig Secret within about a minute, and again whenever you replace it.
   It runs as one replica under the `restricted` pod security standard, with a 2 GiB volume for its database and up to 2 GiB of memory, enough for inventories of a few thousand workloads. Set `storageClassName` in the manifest if the cluster has no default storage class.
4. **Open it:**
   ```bash
   kubectl -n vks-migration-studio port-forward svc/vks-migration-studio 8080:8080
   kubectl -n vks-migration-studio exec deploy/vks-migration-studio -- cat /data/token
   ```
   Open http://127.0.0.1:8080 and paste the token. Then go to **Clusters**, add your source and VKS target, create a project and collect.
5. **Run a pilot (optional).** A pilot deploys one replica of a Deployment, with its ClusterIP Services, into the same namespace on the target, runs an HTTP smoke test against it, and later deletes exactly what it created. It needs a second, write-capable login for the target, limited to that namespace (which must already exist):
   ```bash
   scripts/pilot-kubeconfig.sh my-vks-context payments target-pilot.kubeconfig        # Windows: .\scripts\pilot-kubeconfig.ps1 -Context my-vks-context -Namespace payments -Output target-pilot.kubeconfig
   (umask 077; KUBECONFIG=source.kubeconfig:target.kubeconfig:target-pilot.kubeconfig kubectl config view --flatten > studio.kubeconfig)
   kubectl -n vks-migration-studio create secret generic studio-kubeconfig --from-file=config=studio.kubeconfig --dry-run=client -o yaml | kubectl apply -f -
   ```
   On Windows, merge with PowerShell instead of the `umask` line:
   ```powershell
   $env:KUBECONFIG = "source.kubeconfig;target.kubeconfig;target-pilot.kubeconfig"
   kubectl config view --flatten | Set-Content -Encoding ascii studio.kubeconfig
   Remove-Item Env:KUBECONFIG
   ```
   On **Clusters**, choose `my-vks-context-pilot-payments` as the target's pilot login (the engine refuses the inventory login and any login that can write in every namespace). Each namespace gets its own login; the token does not expire, so revoke it when you are done (commands at the top of `deploy/kubernetes/pilot-rbac.yaml`). Within that namespace the login can change any Deployment or Service, so pilot in a namespace without production traffic. Collect the target inventory, then open a workload on the project page and **Plan a pilot**: give digest-pinned images and the smoke test, confirm the prerequisites, and follow the run page (validate → deploy → observe → inspect → clean up). The engine must be able to port-forward to the pilot Pod for the smoke test.

### Run it with Docker instead

On a jump host with Docker and access to both clusters, skip steps 3–4: put `studio.kubeconfig` in a folder owned by user 10001 and run

```bash
mkdir -p /opt/vks-studio/kube && cp studio.kubeconfig /opt/vks-studio/kube/config
chown -R 10001:10001 /opt/vks-studio/kube && chmod 700 /opt/vks-studio/kube && chmod 600 /opt/vks-studio/kube/config
docker run -d --name vks-studio --restart unless-stopped -p 127.0.0.1:8090:8080 \
  -v vks-studio-data:/data -v /opt/vks-studio/kube:/etc/studio/kubeconfig:ro -e KUBECONFIG=/etc/studio/kubeconfig/config \
  ghcr.io/avnish80/vks-migration-studio:1.6.0-alpha.7
docker exec vks-studio cat /data/token
```

Reach it through an SSH tunnel (`ssh -L 8090:127.0.0.1:8090 <jump-host>`), not by publishing the port. To upgrade, `docker pull` the new tag, `docker rm -f vks-studio` and run it again: data and token stay in the volume.

### Source platform (what will not carry over)

After a source inventory is collected or imported, the project's **Source platform** tab shows a card: which platform the cluster is, the evidence for that, and what the platform provides that VKS does not have or does differently. It is read-only: nothing is converted or changed, and the list is a planning aid, not a guarantee that everything else works.

| Source | What is reported |
|---|---|
| **Red Hat OpenShift** (also ROSA) | Routes; DeploymentConfigs; images in the internal registry; ImageStreams; BuildConfigs; operators installed by OLM; service accounts that rely on an SCC, with the Pod Security level that corresponds on VKS; custom SCCs; service certificates from the service CA; egress firewalls and egress IPs; project node selectors |
| **Amazon EKS** (and Kubernetes on AWS) | IAM roles for service accounts; AWS load balancer settings and ACM certificates on Services; ALB Ingresses with their ACM, Cognito/OIDC and WAF settings; TargetGroupBindings; security groups for Pods; EBS, EFS, FSx and S3-mount volumes; images in ECR; scheduling tied to node groups, instance types or AWS zones; ExternalName Services pointing at AWS endpoints; Karpenter |
| **VKS**, other Kubernetes | The platform is named; there is nothing platform-specific to replace. GKE and AKS are recognised but have no specific checks yet |

Each finding is marked **Replace** (it will not work on VKS until replaced) or **Review** (it works differently or needs a decision), says what to do on VKS, and lists where it occurs. Workloads in the platform's own namespaces (`openshift-*`, `kube-system` and so on) are left out and appear under Platform add-ons.

To see it without an OpenShift cluster, import `samples/openshift-baremetal-estate.json`: a made-up but complex OpenShift estate on bare metal. `samples/README.md` lists what is in it, what is reported for it and what is not yet.

Limits to know about:

- Only objects in the cluster are read. IAM policies, EKS Pod Identity, security groups and the AWS services an application calls are configured in AWS and are not seen. Secrets and ConfigMaps are never read.
- OpenShift and EKS kinds are read by collector 0.5.0 and later. Re-apply `deploy/kubernetes/collector-rbac.yaml` on the source so the collector login may list them, then collect again. An inventory from an earlier version shows the platform but not these findings, and the card says so.
- A Route's inline TLS key is never stored, and its certificates are replaced by a marker; a BuildConfig's webhook secrets, inline Dockerfile and Git credentials are removed. This applies to collected and imported inventories alike.
- A DeploymentConfig is reported here but is not yet listed as a workload, so it cannot be piloted until it is rewritten as a Deployment.

### Watching a pilot deploy

While a pilot is being deployed, the run page shows what the target is doing, refreshed every few
seconds: how long it has run, what has been created, how many replicas are ready, the Pod's state
with the reason it is waiting (for example `ImagePullBackOff`), and the Pod's latest event. These are
read-only looks through the pilot login; container logs are never read. After a clean-up, the
repeated inspections are shown as the latest one with a count.

### Finding your way around a project

A project page has five tabs:

- **Overview**: one row per application group, with its stage (Plan, Pilot, Data, Cutover, Done) and
  what happens next. A next action that starts with **You:** waits on you (stopping the application,
  switching traffic), not on the engine.
- **Applications**: the source and target clusters, inventory collection and import, and every
  workload with its findings.
- **Groups**: create, suggest and list groups.
- **Data**: every volume with its recommended method and your decision.
- **Source platform**: what the source platform provides that VKS does not, and estate-wide findings.

**Open** on a group goes to the group's own page. Its stages run across the top and the one that is
next is open; choose another stage to see it. The pilot stage is advice, not a gate: a group can be
cut over without a pilot. **Edit group** shows the group's name, scope and members.

On a group's **Data** stage, **Ways to move the data of this group** compares the methods that fit its
volumes: how long the copying takes and how much of it falls while the application is stopped. A
direct copy does its one pass ahead of the stop; Velero makes three passes (clone on the source,
upload, download), all during it; zero-copy adoption copies nothing. These are estimates from the
volumes' provisioned sizes and the throughput you enter, not measurements.

**Archive group** (under Edit group) puts a finished group away: it leaves the Overview and the
group list, and keeps its cutover record, rollback commands and activity. **Delete group** removes the
group and that record from the Studio; neither changes anything on a cluster, and both are refused
while a cutover is open or an action is running. The group page's **Activity** lists its recent actions.

### One next step per group

A group's page says, above everything else, the one thing that happens next and whose turn it is:
**Your turn**, **The Studio is working**, or **Done**. When the step needs no further choice (capture
the objects, check that the source is stopped, check the target) the banner's button takes it;
otherwise the button leads to the stage where it is done, and that stage has one main button.

| Stage | What you see | The one main action |
| --- | --- | --- |
| Pilot | Each workload's pilot in plain words | **Run the pilot**: plans, checks the target and starts each workload there, one step after another, and stops when a step needs you. **Clean up the pilot** is asked for on its own. The pilot can be skipped. |
| Data | Only the method that was chosen | **Use this method for all volumes**, then **Start syncing** (it creates the copies itself). With Velero there is nothing to do before the cutover. The comparison of methods folds away once chosen. |
| Cutover | A numbered list with one open step | The open step's button. The final copy and the Velero move are run only from here. **If you need to go back** is always shown at the bottom. |

Every action has one place. The project's **Volumes** tab keeps each volume's log, the comparison
of source and target, and the methods that are run one volume at a time (zero-copy adoption); a
volume that belongs to a group says so and links to the group. The project's Overview is a board:
a column per stage, each group with its next step, and a filter for what waits on you.

### Application groups

Workloads that belong together can be put in a group, so that they are planned and (in later
releases) piloted, copied and cut over together. On the project's **Groups** tab:

- A group is either kept to **one namespace** or may span **several namespaces**; you can switch a
  group later. A workload belongs to one group.
- The engine suggests groups from the `app.kubernetes.io/part-of` label, Helm releases and
  namespaces. Create a suggestion as it is, then edit it.
- Each group shows its workloads, its volumes with their method and copy state, and the data
  logins still to create.

Creating or changing a group touches no cluster. A group is worked on from its own page (**Open**),
stage by stage; see *One next step per group* above. For volumes whose method is the direct copy,
**Start syncing** creates the copies and keeps them up to date; **More options: copy once, without
a schedule** makes a single copy instead. The final copy is run from the cutover, once the Studio
has checked that the application is stopped: if a Pod still uses a claim, nothing is started.

Each claim keeps its own copy, attempts and log on the project's Volumes tab. Copies that run as root take
turns within a namespace.

**Run the pilot** on the group's Pilot stage plans, checks the target and starts every workload of
the group that is ready, one step after another, and stops by itself when a step needs you; the
others are listed with the reason. **Clean up the pilot** looks at the target once more and removes
only what the pilot created. Each workload keeps its own plan, run and evidence; image digests and
smoke-test settings are still chosen on the workload and carried into the group's plans.

A pilot login is per namespace. The engine now uses the login named `<target-context>-pilot-<namespace>`
(what `scripts/pilot-kubeconfig.sh` writes) for a workload in that namespace when it is in the
engine's kubeconfig, so there is nothing to switch on the Clusters page between namespaces. It gets
the same checks as a login chosen there.

### Copy a volume (direct copy with pv-migrate)

For a claim whose recorded decision is **Rsync volume copy**, the engine can run the copy. It uses
[pv-migrate](https://github.com/utkuozdemir/pv-migrate) 3.7.0 (in the image): the source pushes with
rsync over SSH to a temporary endpoint on the target. The source claim is mounted read-only and the
engine never scales, changes or deletes anything on the source.

1. **Create the data logins** for the namespaces on both clusters. One command does it for a whole
   group: it creates a login per namespace and side, adds them to the engine's kubeconfig (keeping
   that file's owner, and a copy of it as it was), and asks each login whether it may do what a copy
   needs. The group's page shows the command with your contexts and namespaces filled in.

   ```bash
   scripts/group-logins.sh <source-context> <target-context> <namespace>[,<namespace>...] --allow-pod-security
   ```

   - `--allow-pod-security` lets the logins relax Pod Security on these namespaces while a copy runs
     as root. Leave it out if the copy runs without root or the namespaces already allow root.
   - `--create-target-namespaces` creates a namespace that is missing on the target, with the source
     namespace's Pod Security labels and nothing else. Without it the command stops and says which
     are missing: quotas and policies are yours to decide.
   - `--engine-kubeconfig FILE` names the kubeconfig the engine reads, if it is not
     `/opt/vks-studio/kube/config`.

   Run it with your admin contexts, as a user who may write that kubeconfig. Running it again only
   updates the logins' rights. The engine reads the file on each use; no restart is needed. The engine
   itself creates no login and never holds admin rights: before it starts a sync it only asks the
   logins what they may do, and refuses with this command if something is missing.

   A login's rights live in its namespace. If a namespace on the target is deleted and created
   again, the login answers as if it lacked a right: run the command again, with
   `--create-target-namespaces` if the namespace is gone.

   **When the group is done, take the logins away.** Their tokens never expire. The same command
   with `--remove` deletes what it created for these namespaces on both clusters (service accounts,
   tokens and rights) and their entries in the engine's kubeconfig; a finished group's Cutover stage
   shows it filled in. It touches nothing of the application, its namespaces or its volumes, and it
   leaves the shared `vks-migration-studio-data` namespace and cluster role, which the logins of
   other namespaces use. The kubeconfig as it was, tokens included, stays in `config.before-logins`
   until you delete it.

   ```bash
   scripts/group-logins.sh <source-context> <target-context> <namespace>[,<namespace>...] --remove
   ```

   For a single namespace and side, `scripts/data-kubeconfig.sh <context> <namespace> <source|target>`
   still writes one login file, which you then add to the engine's kubeconfig yourself. That file
   must stay owned by the user the engine runs as (10001 in the container).

   Read `deploy/kubernetes/data-rbac.yaml` first: pv-migrate installs Helm releases, so this login
   can read and write Secrets and run Jobs in that namespace, like a namespace administrator.
   Keep its kubeconfig private and remove the login when the copies are done.
2. **Stateful data → open the claim → Copy → Prepare copy.** Choose how the copy Pods run:
   - *As root*: keeps file ownership and modes; the namespaces must already allow root Pods.
   - *As root, and relax Pod Security for the copy*: for namespaces that enforce the restricted
     Pod Security Standard (the VKS default). The engine relaxes the source and target namespace
     while each copy runs (`restricted` becomes `baseline`; a namespace with no level becomes
     `privileged`, because `baseline` could be stricter than the cluster default) and then puts
     back what was there. If that fails, the copy says so, and the engine tries again at its next
     start and before the next copy in that namespace. Apart from pv-migrate's temporary objects,
     this label is the only thing the engine changes on the source; while it lasts, root Pods can
     be started in those namespaces. Create both data logins with `--allow-pod-security`, and
     read `deploy/kubernetes/data-rbac-pod-security.yaml` first: it is a strong permission.
   - *Without root*: nothing is relaxed, but ownership and modes are not preserved and files only
     their owner can read are not copied.
3. **Copy now** while the application runs. Repeat it to shorten the final copy.
4. **Scale the application to zero on the source yourself**, then run the **final copy** (type the
   claim to confirm). It refuses to run while any Pod uses the claim. Into a claim the Studio created
   (by this copy, or by an earlier copy of the same claim that was discarded), it also removes files
   that no longer exist on the source. A claim created by anyone else never has files removed.
5. **Compare source and target.** With the application stopped, a Job on each side mounts the claim
   read-only and hashes every file; the engine compares file count, size, content and, for root
   copies, owners and modes. Nothing is written. It reads all the data, so allow time for large
   volumes. A copy shows "Not compared" until this has passed.

The target needs a LoadBalancer address the source cluster can reach on the SSH port (pv-migrate
falls back to a node port). Both clusters pull `docker.io/utkuozdemir/pv-migrate-sshd` and
`pv-migrate-rsync`; for a private registry, mount a Helm values file and set
`STUDIO_PV_MIGRATE_VALUES` to its path (and `STUDIO_VERIFY_IMAGE` for the comparison Jobs, which
use the rsync image by default). `STUDIO_COPY_PARALLEL` (default 2) sets how many copies run
at once. Stop the container with `docker stop -t 300` so a running copy can remove its temporary
objects. pv-migrate generates a new SSH key pair for every copy and does not check the SSH host key,
so run copies over a network you trust between the two clusters.

### Keep a group in sync, then switch

The shortest stop for a group whose volumes move with the direct copy. On the group's **Data** stage,
decide **Direct copy** for the group, then **Keep in sync**: the engine prepares the copies, copies
everything once while the application runs, and repeats the copy on a schedule (every 5 minutes to
once a day). The page shows how far the target is behind, per volume. When you are ready, begin the
cutover: you stop the application, the final copy sends the last changes, and the target comes up.

- **A live copy is not consistent on its own.** A database copied while it writes cannot be started
  from. The final copy, with the application stopped, is what makes the target usable.
- **Files that are gone from the source are removed on the target in every pass**, in a claim the
  Studio created; otherwise an application that keeps replacing its files would fill the target
  volume. In a claim somebody else created nothing is ever removed, so watch its free space.
- **When no pass starts:** once the application was checked as stopped, while another action of the
  group runs, and after the group was cut over. A sync cannot be started for a group that was cut over.
- **When a pass fails** the next one waits longer (up to eight times the interval); after five
  failures in a row that volume waits for you. A missing data login pauses the sync and says why.
  **Sync now** tries again at once.
- Files that vanish while the application runs do not fail a pass. In a final copy they do.
- Passes use at most `STUDIO_COPY_PARALLEL` minus one slots, so that a final copy never waits behind
  them. With the default of 2 one volume is synced at a time: raise it for groups with many volumes.
- Each pass creates and removes a load balancer Service on the target and, if you chose so, relaxes
  Pod Security for its length. Choose a longer interval if that is too much churn.
- The audit log records starting, pausing and stopping a sync and every failed pass, not each pass
  that worked.

**What counts as moved.** A volume is moved when a final copy, or a Velero move, of that very claim
has finished. A claim that was deleted and made again under the same name is a new one, and after a
rollback or an abandoned cutover an earlier copy is out of date, since the application wrote on the
source again. The stopped check reads each claim's identity from the cluster for this. Once the
application is brought up on the target, and after the cutover, the engine refuses every copy to it.

**Moving a group once more.** After a completed cutover the engine copies nothing to the target, so
a group cannot be synced again by accident. To repeat a test, or after an application was taken
back to the source, use **Start over** on the group's Cutover stage: you confirm that the
application no longer runs on the target; the completed cutover stays on record as started over,
and the group counts as not moved. Its volumes on the target stay, and the next copy brings them up
to date.

**Workloads that are gone.** What an earlier inventory had and the last one has not is listed under
*No longer on the source* on the Applications tab. It is not counted and takes no part in a cutover.
*Remove* deletes the Studio's record of it, with its pilot plans and evidence; nothing changes on a
cluster. A workload in a group is kept until it is taken out of the group.

**Part of a namespace.** A cutover with *GitOps deploys it* or *I deploy it myself* may cover some of
a namespace's workloads. The stopped check then looks only at the Pods of the group's workloads and
at anything that mounts its claims, and the target check only at its workloads and claims. A claim
that a workload outside the group also uses is refused. With Velero the group must still cover whole
namespaces.

### Move a group's volumes with Velero and S3

For volumes whose decision is **Velero/Kopia backup and restore**. The unit is an application
group: Velero selects by namespace, so every claim in the group's namespaces moves together and each
needs that decision. It is one shot, with the applications stopped; there is no first copy while
they run.

What it needs:

- **Velero with CSI snapshot data movement on both clusters** (on VKS: data protection enabled, with
  the node agent running), and both connected to the same S3 store.
- **A read-only view of the source's backups on the target**, created once per pair of clusters with
  administrator contexts. It adds one read-only backup location on the target and changes nothing on
  the source:

  ```bash
  scripts/velero-source-location.sh <source-context> <target-context>
  ```

- **A Velero login on each cluster**, added to the engine's kubeconfig; the engine finds them by
  name, `<context>-velero`. Read `deploy/kubernetes/velero-rbac.yaml` first: a login that can create
  Velero backups or restores has Velero's reach.

  ```bash
  scripts/velero-kubeconfig.sh <source-context> source
  scripts/velero-kubeconfig.sh <target-context> target
  ```

Then: put the workloads in a group, record the Velero decision and target StorageClass for each of
its volumes, scale the applications to zero, and in the group's **Edit** panel use **Back up and
restore with Velero** (type the group name to confirm). The engine:

1. Checks both clusters: Velero and its node agent, the backup locations, that no Pod uses the
   claims, that none of the claims exists on the target yet, and that the namespaces hold no other claims.
2. Creates one Backup on the source (claims and volumes only, data moved to S3) and waits for it.
   The snapshot class is named on the backup, so nothing is labelled on the source.
3. Waits for the target to see the backup, then creates one Restore of the claims (never the
   workloads), replacing the StorageClass where the target's has another name.
4. Checks each claim on the target and records a finished copy for it, so you can **Compare source
   and target** under Stateful data (that step needs the data logins).

Progress and the result per claim are shown on the group. `STUDIO_VELERO_NAMESPACE` (default
`velero`) and `STUDIO_VELERO_SOURCE_LOCATION` (when the source has several backup locations) adjust
it. The backup is kept for seven days and then expires. This method has unit tests but no
end-to-end test in CI; treat the first move on a new platform as a rehearsal.

### Ready for the target?

Every group's page has a list, **Ready for the target?**, that compares what the group's workloads
need (from the source inventory) with what the target has (from the target inventory). It asks no
cluster anything and changes nothing. Each line is *missing* (the group would not come up, or would
come up less protected), *to confirm* (an inventory cannot tell), *fine*, or a note.

| Area | What is checked |
| --- | --- |
| Platform | Operators: a workload an operator created needs that operator's API on the target. Other custom objects in the group's namespaces the target could not store. Node selectors against the target's node labels. Node affinity, special hardware, priority and runtime classes are named for you to confirm. |
| Storage | The StorageClass chosen for each volume exists on the target. |
| Network | Ingress and Gateway classes. A note that addresses change, inbound and outbound. |
| Security | **Cluster-wide access:** ClusterRoleBindings of the group's service accounts, and ClusterRoles its RoleBindings use; a cutover moves nothing cluster-scoped. **Pod Security:** the level the Pods need against what the target namespace enforces. **Network isolation:** standard NetworkPolicies travel, a plug-in's own (Calico, Cilium, OVN) do not. **Outside secret stores:** ClusterSecretStores the group's ExternalSecrets read from. **Admission policies** the target enforces and the source does not. |

Security here means parity: the move must not leave the application less protected than it was. It
is not a vulnerability scan. The Studio reads no Secrets, so it cannot check pull secrets or keys;
and it sees objects, not traffic, so it cannot know which outside systems an application calls.
After you change something on the target, collect the target inventory again.

Custom objects are reported one line per product (Istio, Contour, KEDA, Flux, Argo CD and so on),
not one per kind. Advice is given in words; only real `kubectl` commands are shown as commands.

A group's page has four tabs under its stages: **Steps** (the work of the open stage), **Readiness**,
**Network** and **Activity**. The Readiness and Network tabs carry a mark that says what they hold
("1 missing", "2 to settle") before you open them. Readiness shows what needs you first; what is
fine is one line until you ask for it.

### Network plan

Every group's page has a **Network** tab with the network plan: how the group is reached from outside its cluster,
and what has to follow it to the target. It is read from the source inventory, asks no cluster and
no DNS server, and changes nothing. The Studio switches no traffic; this is the list for whoever does.

| Part | What it shows |
| --- | --- |
| Entry points | LoadBalancer and NodePort Services, Ingresses, Contour HTTPProxies, Gateway API Gateways with their routes' host names, and Istio gateways with the hosts bound to them. For each: host names, class, ports, where it is reached today, and where on the target. |
| DNS records to change | One line per host name: what it points to now and what it will point to. **Download as CSV** gives the same table for a change request. |
| What the group reaches outside | Only what is written down as an object: ExternalName Services, Services with hand-set endpoints, Istio ServiceEntries. |
| Ingresses on the target | With a target inventory: which IngressClass there serves each Ingress (the same class, the default, or none), and what each controller-only annotation becomes. The table covers NGINX settings going to Contour, the ingress VKS ships: an annotation on the Ingress, a field of an HTTPProxy, an annotation on the Service, or no counterpart. Only annotation names are read, never values, and the Studio rewrites nothing. |
| To keep in mind | Fixed load balancer addresses that the source still holds, node ports, annotations only one ingress controller reads, certificates issued by cert-manager, TLS Secrets, and the change of outbound addresses. |

An entry point that is reached through a gateway outside the group's namespaces (an Istio mesh's
ingress gateway, a shared Gateway) has no address of its own: the plan says whose address it is
instead of showing one, and the DNS record follows that gateway's address on the target.

The target's addresses are not known before the group runs there: they appear after the cutover's
**check the target** step, which is before you switch traffic. "Reached today at" needs a source
inventory collected with collector 0.6.0 or later (the one in this release), which keeps the
addresses of entry points from each object's status and nothing else of it. Collect the source
inventory again after updating. "Points to now" is where the entry point is reached, not a lookup
of the name: if a name goes through a proxy or CDN first, it is that system's origin you change.

### Rehearse a cutover (no downtime)

Before the real cutover, a group can be brought up on the target once as a trial, while the
application keeps running on the source. A rehearsal answers two questions: does the application
come up on the target, and how long does that take. On the group's **Cutover** stage, **Start a
rehearsal**:

1. One Velero backup of the namespaces' objects on the source, as a cutover's capture takes it. It
   expires after a day.
2. On the target, Velero snapshots the claims the sync has put there (CSI snapshots; no volume data
   goes to S3) and restores them as new claims into `<namespace>-rehearsal`. The group's real
   namespaces and claims on the target are not touched, and the sync goes on afterwards.
3. Each side namespace gets one NetworkPolicy before anything runs in it: its Pods reach each other
   and DNS, and nothing else reaches them. The rehearsed application has the real configuration and
   Secrets and must not reach the systems the running application uses.
4. The objects are restored into the side namespaces, without Ingresses, HTTPProxies, Gateway and
   mesh routes, certificates and the source's NetworkPolicies, and the Studio waits up to 15 minutes
   for every workload to be ready. It reports how long that took.

You then look at it with your own login, delete the side namespaces with the command shown, and
press **I removed it: check**. The Studio deletes nothing; while a rehearsal is on the target, the
cutover does not begin.

What it needs:

- The group covers its whole namespaces (Velero works by namespace), and its volumes are kept in
  sync with at least one pass done. Volumes that move with Velero arrive only during the cutover, so
  such a group cannot be rehearsed.
- Velero on both clusters with the Velero logins, a writable backup location of the target's own,
  and a VolumeSnapshotClass on the target for the volumes' CSI driver.
- Two more permissions for the target's Velero login, once:
  `scripts/velero-kubeconfig.sh <target-context> target --refresh`. It may then create Backups on the
  target and create (not change or delete) NetworkPolicies.
- A network plug-in that enforces NetworkPolicies on the target. Antrea and Calico do. The Studio
  cannot test this: on a cluster that ignores NetworkPolicies, a rehearsal is not cut off.

What to expect:

- The data is as of the last sync pass, which copied while the application was running. A database
  may run its crash recovery when it starts, and in rare cases refuse a copy taken mid-write. The
  real cutover copies again after the application has stopped.
- Whatever the application reaches outside its own namespaces does not answer in a rehearsal. An
  application that is not ready without such a dependency shows as "up but not ready"; its logs say
  what it waits for.
- In a group of several namespaces the parts reach each other, but under the side namespaces' names:
  a part that calls another by its full name (`db.shop-db.svc`) does not find it.
- A LoadBalancer Service in the rehearsal is given an address by the target, but the NetworkPolicy
  lets no traffic in. It goes when the side namespace is deleted.
- Velero creates the snapshot objects for the copied claims, which are cluster-scoped. They, and the
  snapshots, are removed when the snapshot backup expires after a day, or at once with the
  command shown with the rehearsal, which asks Velero to delete the backup and needs only `kubectl`.

### Cut over a group

The real move of an application group, after its pilots and data preparation. In the group's editor, **Cut over this group** takes the steps in order and will not run one before the steps it depends on: Every step is started where it is listed and reports there; steps that change something ask first. While a cutover is open, the group's pilot and separate Velero blocks are hidden, and after it ends its rollback commands stay visible for reference.

Notes from lab runs:

- A group's method is chosen in one step on its **Data** stage ("Use this method for all volumes"): keeping in sync (the direct copy) or Velero, and the StorageClass on the target, for every volume of the group. A single volume can still be given another method on the project's Volumes tab.
- A move stops as soon as one volume's upload or download has failed in Velero, with Velero's own message, instead of waiting for the others. When a running move has reported the same thing for ten minutes, its line says so and gives the commands to look at the uploads and downloads. From the cutover's "Volumes moved" step a failed Velero move can be switched to the direct copy: that only changes the decision; you then prepare the copies and run the final copy.
- A completed move reports what it measured: the size moved and the throughput over backup and restore together. Use it as the throughput in "Ways to move the data" for the next group.
- A target StorageClass that binds only when a Pod uses the claim (`WaitForFirstConsumer`, the late-binding classes on VKS) stalls a Velero volume move: the restore brings claims and no Pods, so no node is ever chosen and the downloads stay `Accepted`. Either decide an Immediate-binding class of the same storage for those claims, or name the node yourself when the step says it is waiting for you: `kubectl -n <namespace> annotate pvc <claims> volume.kubernetes.io/selected-node=<worker node>`. The engine shows the command; it does not change claims.
- A Velero move first clones every volume from its snapshot on the source, at the volume's full size; on a busy vSAN that took 30 to 45 minutes for a 20 GiB volume. The engine sets Velero's wait for the uploads (`itemOperationTimeout`) to the time the move is allowed, one day by default; a Velero installation's own default can be as short as one hour and then ends the backup as PartiallyFailed while the uploads are still running. The node agent's `--data-mover-prepare-timeout` (30 minutes by default) is a setting of the Velero installation and may also need raising.
- The **Application stopped** step shows the `kubectl scale` commands for the group; you run them. A workload managed by an operator must be stopped through the operator.
- What a service mesh issues into every namespace for its own cluster (Istio's `istio-ca-root-cert` and `istio-ca-crl`, labelled `istio.io/config=true`) is left out of the objects backup.
- When you deploy the application yourself, deploy from your manifests or Git. A plain `kubectl get -o yaml` of the source carries server-side fields and fails over existing objects.
- A rollback removes what runs on the target. Services, ConfigMaps, Secrets and restored volumes stay until you delete them.
- A Helm release is suggested as a group only when it has its namespace to itself; otherwise the whole namespace is suggested, since that is what a cutover moves.

A cutover cannot begin while a pilot of one of the group's workloads is still on the target (deployed, or its clean-up still finishing): the cutover brings up objects with the same names. Clean the pilot up first.

| Step | Who | What happens |
|---|---|---|
| Capture the objects | engine | While the application still runs, one Velero backup of the namespaces' objects: workloads, Services, configuration, Secrets. No volume data |
| Application stopped | **you**, then engine | You scale the application to zero on the source. The engine only checks that no Pod runs in the group's namespaces, and lists the ones that do |
| Volumes moved | engine | The group's final copy or Velero volume move, as before. Not needed for a group without volumes |
| Bring up on the target | engine | One Velero restore of the captured objects. Nothing that exists on the target is overwritten |
| Target ready | engine | Every workload ready, every claim Bound; lists the load balancer addresses, Ingress hosts and HTTPProxy names traffic can now use |
| Traffic switched | **you** | You change DNS or the load balancer and say so. The cutover is then complete |

Choose how the application gets onto the target when you begin: **Velero restores the objects** (above), or **GitOps** / **I deploy it myself**, where the engine captures and restores nothing: you sync or apply, say so, and the engine checks the result.

What to know:

- **Whole namespaces.** Velero works by namespace, so the group must hold every application workload of its namespaces; the cutover says which are missing.
- **The engine does not stop the source and does not switch traffic.** On the source it creates one Backup object; it never scales, labels or deletes anything there.
- **Secrets** are in the objects backup, which Velero writes to the source's own S3 location. The engine never reads a Secret or ConfigMap. Anyone who can read that bucket can read them, as with any Velero backup; the backup expires after seven days.
- **Not restored:** claims and volumes (moved separately), Pods, ReplicaSets, Jobs, events, and anything cluster-scoped (CRDs, ClusterRoles, StorageClasses). Operators and CRDs an application needs must be on the target first.
- The "stopped" check must be less than 30 minutes old when the target is brought up; check again if it is older.
- **Rollback.** Once anything was restored on the target, the cutover shows the commands to remove the restored workloads there and to scale the source back to the replica counts recorded at capture. You run them; the engine deletes nothing. Data written on the target after it came up is not on the source.
- The Velero login needs to read workloads, Services and Ingresses for this. Logins created before 1.5.0-alpha.10 lack that: run `scripts/velero-kubeconfig.sh <context> source --refresh` and `scripts/velero-kubeconfig.sh <context> target --refresh`. This applies the rules again and writes no file; the token stays the same, so the engine's kubeconfig does not change.

- **Workloads that something else manages.** The commands to stop the source are ordered for what the inventory shows: a Flux HelmRelease (which is how a VKS add-on installs) is suspended first, an Argo CD application is named so that you turn its automated sync off, and workloads that an operator's object owns are listed last, after the operator itself when it is in the group. Lines that start with `#` are notes, not commands.
- **Bringing it up yourself.** The moved volumes are picked up only when the application asks for claims of the same names in the same namespaces: keep the installation's name, namespace, replica count and volume sizes. Install an operator before what it runs. An add-on form in VCF Automation defaults its target namespace to `default`; set it to the application's namespace.
- **Cleaning up the source afterwards** is yours to do, in this order: the application, then the operator that manages it, then the claims of volumes kept by a Retain policy. An operator removed first leaves its application stuck while it is deleted.
- "Where traffic can go" leaves out Services that exist only to be scraped (named for metrics, or with every port named so); they are listed separately.

### Adopt a VKS volume without copying (assisted)

For a volume of a VKS cluster whose target cluster is in the **same Supervisor namespace**. The disk stays where it is: a static PersistentVolume in the target cluster points at the Supervisor claim the source volume already uses. The Studio writes a script for the claim; **you run it, and the Studio changes nothing on any cluster**. It follows the validated VKS-to-VKS procedure (scenario 1), which its authors describe as a proof of concept: rehearse it with a disposable volume first, and keep an independent backup.

1. On the **Data** tab, open the claim, choose the method **vSphere volume adoption (FCD)** and **Save decision**.
2. In **Adopt the disk (zero-copy)**, optionally fill in the Supervisor's kubeconfig context and the Supervisor namespace, then **Write the runbook** and download `adopt-<namespace>-<claim>.sh`.
3. On a machine whose kubeconfig has the source cluster, the target cluster and the Supervisor, run the stages in order and read what each prints:

   ```bash
   export SUP_CONTEXT=<supervisor context> SUP_NS=<supervisor namespace>   # if not filled in above
   bash adopt-shop-data.sh discover          # reads and checks; changes nothing
   # stop the application on the source and keep it stopped
   bash adopt-shop-data.sh snapshot          # Supervisor snapshot that protects the disk
   bash adopt-shop-data.sh remove-source     # deletes the source claim and PersistentVolume; asks first
   bash adopt-shop-data.sh adopt             # creates the claim on the target
   bash adopt-shop-data.sh verify            # lists the files from a read-only Pod on the target
   bash adopt-shop-data.sh cleanup           # removes that Pod; then start the application on the target
   bash adopt-shop-data.sh release-snapshot  # only when rollback is no longer needed; asks first
   ```

   To roll back after `remove-source`, run `restore-source` instead of `adopt` (or after deleting the target claim and its PersistentVolume): it gives the volume back to the source cluster.

What the script checks before it deletes the source claim: the claim, PersistentVolume and Supervisor claim are the ones in the inventory; the Supervisor claim is in the namespace you gave (otherwise the clusters are not in one Supervisor namespace and it stops); no Pod uses the claim and the volume is detached; the snapshot is ready; and the target does not already have the claim. A query that fails is never read as "not there". It never removes finalizers, never forces a deletion and never changes a reclaim policy; if a stage stops, leave things as they are and read its message.

The login for the Supervisor needs to read PersistentVolumes and to manage claims and VolumeSnapshots in the Supervisor namespace. The adopted claim on the target has no StorageClass, which is expected. Not covered in this release: a target in another Supervisor namespace or vCenter (those procedures need vCenter access), sources that are not VKS clusters, shared and raw block volumes.

### Operations

- **Expired logins.** A collection whose login is rejected (an expired `kubectl vsphere login`, a revoked token) is **paused**, not failed, and keeps no partial inventory. Log in again and update the kubeconfig, then press **Resume** on the project page, collect again, or **Check** the cluster on **Clusters**: each resumes it.
- **Audit export.** **Audit log** → **Export JSON Lines** or **Export CSV** downloads the whole trail, oldest first. From a script: `curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8080/api/audit/export?format=jsonl&since=2026-12-01"` (`since` and `until` take ISO 8601 dates). Each export is itself recorded.
- **Metrics.** `GET /api/metrics` serves Prometheus text with the same bearer token: version, uptime, projects, clusters by status, workloads by state (applications and platform add-ons), jobs by type and state (watch `state="Paused"`), pilot runs and step results, snapshots and audit events. To scrape it in the cluster, add the Service name to `STUDIO_ALLOWED_HOSTS` (for example `vks-migration-studio.vks-migration-studio.svc`) and give Prometheus the token as a bearer credential.
- **Istio.** Collections read Istio VirtualServices, DestinationRules, Gateways and ServiceEntries, and workloads in a mesh (sidecar or ambient) get a *Service mesh membership* finding. Before a pilot deploys, the runner refuses if a VirtualService in any namespace routes to a pilot Service. Logins created before 1.3 lack these read permissions. To add them, re-run `collector-kubeconfig` and `pilot-kubeconfig` against the same contexts with a new output file name: that updates the permissions, the token stays the same, so your existing `studio.kubeconfig` keeps working and you can delete the new file.

## What has been measured

One run, on a nested lab with two VKS clusters on vSAN (1 January 2027). It shows what the Studio
does with a real database; the times say little about other hardware.

| | |
| --- | --- |
| Application | PostgreSQL 16 in a StatefulSet, 65 million rows, about 11 GiB on a 20 GiB volume, written to at 20 transactions per second during the sync |
| First pass of the sync | 8 minutes |
| Later pass | 11 minutes: no quicker than the first |
| Rehearsal on the live copy | PostgreSQL recovered in 6 seconds; the group was up 64 seconds after the restore began |
| Final copy and restore of the objects | about 2.5 minutes, with the writer stopped before the cutover |
| Data on the target | identical to the source: row counts, totals and a fingerprint of every row of all four tables |

What it taught:

- **A catch-up pass is not quick for a database.** The copy sends only what changed, but it reads
  every changed file in full, and a database that writes all over its tables changes most of its
  files. Plan the downtime of the final copy at about the time a pass takes. The sync panel shows
  the measured time for exactly that reason. Block-level change tracking would remove this; the
  vSphere CSI driver does not offer it to Kubernetes yet.
- **A volume can stay attached after its copy.** In that run a node failed to remove the copy's Pod,
  which kept the volume attached, and the application waited for it for twelve minutes. Since
  1.6.0-alpha.6 the bring-up waits for the copy's Pods to be gone, refuses while one still holds a
  volume (nothing is restored, so going back to the source stays simple), and names the Pod and the
  node.

- **A pass can be slow without anything being wrong with it.** In a second run of the same volume
  (2 January 2027) the first pass ran at about 3 MB/s where the day before it had run at 11 to 23,
  and nothing on the page said so. Since 1.6.0-alpha.7 a running pass shows how far it is, at what
  speed, and on which nodes its Pods run; a pass at less than half the speed of the last one is
  flagged; the last passes of each volume are listed with their time, amount, speed and nodes; and
  the receiving Pod can be kept off named target nodes, from the sync panel, without cordoning them.
  The downtime of the final copy is planned with the longest of the last three passes, not the
  most recent one.

Not measured yet: an application run by an operator, a group of several namespaces, and volumes of
100 GiB and more.

### Labels the Studio writes

What the Studio creates on a cluster carries a label or annotation under `vks-migration-studio.io/`:
`copy` and `copied-from` on a target claim it created, `pilot-run` on a pilot's objects, `cutover`,
`rehearsal` and `move` on its Velero objects, `adopted-from` on an adopted claim. Versions before
1.6.0-alpha.7 wrote them under `migration-studio.openai/`. Claims and pilots that carry the old
ones are still recognised: a claim an earlier version created is still the Studio's own, and a pilot
an earlier version deployed can still be observed, inspected and cleaned up.

## Try it in your browser (GitHub Codespaces)

No local installs needed: everything runs in a cloud VM on your GitHub account.

1. On the repository page, choose **Code** → **Codespaces** → **Create codespace on main**.
2. Wait for the first set-up to finish (a few minutes). A terminal then builds and starts the engine and prints a sign-in link ending in `app.github.dev/?token=…`.
3. Open that link. The address is private to your GitHub account.

Your projects are kept in `.studio-data/` inside the Codespace and survive stopping and restarting it. Stop the Codespace when you're done so it doesn't use your monthly hours. A Codespace cannot reach clusters in your own network: use **Load demo inventory** or **Import file** on a project there, or run the engine on a VKS cluster as above.

To restart the engine yourself in the Codespace terminal: `bash scripts/codespace-start.sh`.

## Run the engine (1.0.0-alpha)

The engine is a container that serves the new UI and API on your machine. It reads your kubeconfig and never stores cluster credentials.

Until the first release image is published, build it from the repository root:

```bash
docker build -f deploy/Dockerfile -t vks-migration-studio .
docker run --rm --read-only --tmpfs /tmp -p 127.0.0.1:8080:8080 \
  -v "$HOME/.kube:/home/studio/.kube:ro" \
  -v studio-data:/data \
  vks-migration-studio
```

On Windows PowerShell, use `-v "$env:USERPROFILE\.kube:/home/studio/.kube:ro"`. If your kubeconfig points at certificate files by path, those paths must also exist inside the container.

The engine runs as user 10001. Use a named volume for `/data` as shown; if you bind-mount a host folder instead, make it writable by uid 10001. On Linux, a kubeconfig readable only by your own user (mode 0600) will not be readable inside the container; this matters from milestone 1.1, when the engine starts using it.

On first start the engine prints a sign-in link containing an access token. The token is also kept in the data volume (`/data/token`). The engine only answers on `127.0.0.1`; to reach it under another host name, set `STUDIO_ALLOWED_HOSTS`.

Milestone 1.1 adds cluster registration, inventory collection as engine jobs, snapshot comparison and the workload estate with findings. Engine-run pilots (1.2) follow; see [the phase 1 design](docs/design/phase-1-engine.md).

### Develop

```bash
cd engine && npm ci && npm run dev      # API on http://127.0.0.1:8080
cd ui && npm ci && npm run dev          # UI on http://127.0.0.1:5173, proxied to the engine
```

## Run the v0.20 browser app

The original browser-only app is still in `dist/` until its views move into the new UI in phase 2:

```bash
python3 -m http.server 8080 --bind 127.0.0.1 --directory dist   # Windows: py -3 -m http.server ...
```

## Run the local tools

The scripts in `dist/` run on your workstation and need Python 3. `collect.py`, `target-preflight.py` and `pilot-runner.py` also need `kubectl`; `image-runner.py` needs Skopeo. Each takes an explicit `--context`. See the release notes below for each tool's commands and safety checks.

## Run the tests

```bash
./scripts/run-tests.sh          # planning core and runners
(cd engine && npm test)          # engine
(cd ui && npm test)              # UI
```

This needs Node.js 22, Python 3 and PyYAML (`pip install pyyaml`, used by the GitOps test). CI runs all three, and builds and smoke-tests the container, on every push and pull request.

## License

Apache License 2.0. See [LICENSE](LICENSE).

This is a community project. It uses only public Kubernetes APIs and open-source tools, and is not a VMware or Broadcom product.

## Original design notes

Read-only inventory analysis MVP. Buildless browser application with no external dependencies.

Serve `dist/` using any static web server. The browser makes no cluster API calls and stores no cluster credentials, server uploads or automatic browser persistence. Downloaded local runners use explicit kubeconfig contexts; the pilot runner can create scoped resources only through its separately invoked deploy command. Explicit downloadable project files provide save/resume. Import processing occurs in browser memory.

# Release notes

## Guided action checklist and focused pilot workflow (v0.20)
The dashboard now provides a migration action checklist derived from the same current handoff review. Filter Project, Selected pilot and Inventory work; inspect priority items and open the relevant workbench directly. Existing-run recovery moves to the top when unresolved. Status labels distinguish recorded scope, no generated blockers, reported evidence and required independent review; there is no readiness percentage or manual completion toggle.

The pilot page now has four focused steps: Prepare draft, Validate & run, Observe & timeline, and Inspect & recover. A shared workload selector, reported lifecycle state, receipt import and error area stay visible. Checklist shortcuts open the appropriate pilot step. A successful receipt import selects its relevant step; invalid imports preserve current evidence. Changing workload returns to preparation and invalidates scope-bound evidence as before. Phase and checklist filter selection are navigation state only, not saved approval/project state. Save form edits before changing steps.

Project JSON, source/target behavior and local runner safeguards remain unchanged. Export `migration-action-checklist.json` from the dashboard; the full migration ZIP also includes `handoff/migration-action-checklist.json`. The full handoff remains in Project & bundle. The older migration-flow reference is collapsible to reduce dashboard clutter.

Validation: handoff/checklist tests cover scope separation, reported-evidence labels, recovery priority and immutable derivation. UI tests cover each pilot phase in isolation, navigation without evidence invalidation, scope filters, safe shortcut targets, shared selection and checklist exports/ZIP inclusion. Full existing regression checks pass; live VKS and visual browser verification remain pending.

## Guided pilot handoff (v0.19)
Project & bundle now includes a guided handoff review, linked from the dashboard. It groups current execution blockers, unverified owner prerequisites, missing/failing preflight checks, reported pilot/recovery state, security coverage, application acceptance, data recovery, inventory-wide blockers and external approvals. Unresolved existing-run observations/recovery take priority over further migration work. Pilot and inventory scopes remain explicit; counts are not combined into a readiness score.

The review includes reported evidence date ranges and existing acceptance/data owner labels and references. Dates are historical and do not establish freshness. Role labels identify a required reviewer without assigning a person or recording approval. Generated prerequisites, external state/writer ownership, security coverage and production-change authorization remain open even after complete reported cases. No PVC or observed security control is not proof of statelessness or coverage.

Download `pilot-handoff.md` / `pilot-handoff.json` from the project page. The full migration ZIP includes `handoff/pilot-handoff.md` and `.json`, alongside the project, original-bound execution plan, timeline and acceptance workbook. Assessment and Markdown plan exports also contain the current derived review. Resume through project JSON; handoff exports are for review and never execute commands or authorize production. The handoff is recomputed from current saved form settings and validated observations; no new manual approval state is trusted.

Validation: `test-handoff.cjs` covers scoped missing evidence, complete reported cases with permanently closed approval, recovery-first guidance, scoped absence, stale/foreign receipt rejection, dates/references, immutable derivation and Markdown escaping. UI tests cover the project review, both downloads and ZIP entries. Live VKS and browser visual verification remain pending.

## Pilot observation history and timeline (v0.18)
The pilot workbench now displays the original deployment/validation, up to 50 normalized observation receipts, and the current linked inspection/cleanup in reported UTC order. Each observation shows changes in rollout, HTTP smoke, root identity and container observations versus the previous retained observation, with expandable startup/image details. Import earlier observations without replacing newer state. Exact duplicates are ignored; observations with identical timestamps conservatively prefer unresolved results for the current summary.

History is scoped to the original plan and run. Reimporting an identical normalized original receipt preserves it; changing the original receipt or relevant workspace scope clears it. Save the matching project before switching runs. History retains the most recent 50 observations and displays a notice when earlier imports may have been omitted. Save previous project exports for a complete review. The timeline is a historical review, not a live monitor or authenticated audit log; it includes only the latest inspection/cleanup, not their complete history.

Download `pilot-timeline.json` from the pilot workbench, or use project JSON / the full migration ZIP to preserve validated history. Standalone timeline JSON is for review; resume through project JSON. Existing v0.17 single-observation projects automatically seed their history. Projects without execution evidence remain supported. Every restored/imported observation is revalidated against the original run and current plan; production approval remains closed.

Validation: `test-timeline.cjs` covers ordering, equal timestamps, deduplication, retention, deltas, invalid linkage and export structure. Project/UI tests cover legacy migration, save/resume, older imports, duplicate original receipts, downloads and scope reset. Live VKS execution and browser visual verification remain pending.

## Observe an existing pilot (v0.17)
The exported runner adds `observe --context TARGET --receipt pilot-run.json --output pilot-observation.json`. Use the original bound plan and deploy receipt, with recorded UIDs for every root. Observation checks cluster/root identity and scope, refreshes rollout and owned Pod/container startup observations, repeats the approved loopback HTTP GET, then checks roots again. It makes no Kubernetes resource writes; the application GET may have effects and must remain approved. Partial, missing, replaced or terminating roots require recovery review before probing. Observation does not redeploy or remove resources.

Import the observation alongside its original deploy receipt. The dashboard now shows the latest linked execution, observation and recovery state by observation time, and directs unresolved runs to recovery review. Reports and project ZIPs preserve observation records; older projects remain compatible. Scope changes clear current observations. Records are historical, unauthenticated imports, not continuous monitoring. The probe bypasses Service/Ingress paths and production approval remains closed.

Validation: `test-pilot-observe.py` covers identity/partial-run guards, rollout and probe failures, identity changes during probing, private exclusive output and browser importer compatibility. `test-observation.cjs`, project, journey and UI checks cover linkage, chronology, persistence and navigation. Cluster commands are mocked; live VKS and visual verification remain pending.

## Pilot recovery inspection and cleanup (v0.16)
The runnable pilot package now supports inspect and a separately invoked cleanup command using the original bound execution plan and deploy receipt. Save the matching project and retain the original package before changing the workspace. New recovery modes also work with a v0.15 plan/receipt using the updated runner and matching preflight helper beside the original bound plan/receipt; download links are on the recovery panel. Existing execution bindings are preserved.

Inspect is read-only: it binds the live cluster UID, queries each planned root by exact name, checks recorded UID/run label, isolated run selectors, stateless scope and unexpected owner references, and reports resource versions and finalizer counts. Unknown creates are recoverable only when the original receipt marked the name uncertain and the live run label matches. It lists at most 200 run-labeled Pods/ReplicaSets in the pilot namespace. Absent means only that the scoped roots and queried run-labeled descendants were not observed; external state and other resources remain unverified.

Cleanup requires the exact --confirm-run, explicit --ack-external-state and an unblocked inspection less than ten minutes old. This acknowledgment means the operator has owner approval for writer fencing, external effects/reconciliation and resource removal; it is not independent proof that these steps were completed. It checks the complete frozen root scope before any delete, then rechecks cluster UID, object UID, resourceVersion, run label and owner/deletion status immediately before each request. Kubernetes DeleteOptions includes both UID and resourceVersion preconditions. Any changed object requires another inspection. It requests Service deletion before Deployment deletion with Foreground propagation and normal grace/finalizer behavior; no forced deletion or finalizer removal is implemented. Garbage collection may remove dependents of the requested root objects, so review effective owner relationships.

Deletion requests are journaled before submission. A failed response may still have requested deletion; no automatic retry or rollback occurs. Reports distinguish Failed, Pending and scoped Absent, rather than equating accepted deletion with completed cleanup. Re-run inspect with a fresh output filename after partial/failed cleanup or while termination/garbage collection is pending. Explicit targets exclude namespaces, PVCs, policies, secrets, registry/source resources and arbitrary label-wide deletion. Runtime Service exposure/selector or persistent-storage scope changes block the normal cleanup path for manual review.

The existing pilot importer accepts original deploy, inspection and cleanup receipts in order. Cleanup imports require the matching imported inspection; new deployment/inspection imports clear downstream receipts. Project saves revalidate this linkage; older projects get null recovery records. Relevant scope changes clear recovery observations, and migration reports/ZIPs include the latest records. The production gate always stays closed.

Validation: python3 -B test-pilot-recovery.py covers read-only inspection, protected deletes, API precondition races, stale inspection, wrong cluster/object/run identity, selector/storage changes, ambiguous creates, pending descendants/finalizers, partial/lost delete responses, exclusive outputs and browser import compatibility. node test-recovery.cjs plus project/UI tests cover schema/linkage/persistence and truthful absence. All kubectl requests in tests are mocked; no real cluster cleanup or browser visual verification has occurred here.

References: https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/delete-options/ and https://github.com/kubernetes/kubectl/blob/master/pkg/cmd/delete/delete.go

## Runnable isolated pilot (v0.15)
Stateless pilot now exports a runnable ZIP with execution-plan.json, a separate review-only manifest snapshot, pilot-runner.py, target-preflight.py, README.md and RECOVERY.md. The exported execution Deployment is one replica, with digest-pinned images and runtime run-label refinement of Deployment/Service selectors. Scope is exactly one apps/v1 Deployment and up to ten matching ClusterIP Services in the existing source namespace on the target. Existing draft review and dry-run-only downloads remain available separately.

Import source and target inventories containing distinct kube-system namespace UIDs, configure the target context in Target preflight, and define the approved Pod HTTP smoke port/path, status, optional response marker, latency ceiling and rollout timeout. Namespace, referenced configuration, security controls, external-state permissions and recovery must be prepared and owner-approved. Inherited Argo/Helm/Flux/external DNS behavior annotations are blocked for execution. Source image/draft blockers remain blockers. A stateless manifest is not proof of harmless application startup.

Run validate with an explicit context and a new output filename. Deploy requires a passing validation bound to this plan/context within thirty minutes, exact --confirm-workload and --ack-prerequisites. It repeats live identity/prerequisite/isolation checks, dry-runs create semantics with the exact runtime labels, then uses create-only API calls for Services followed by the Deployment. It cannot merge/overwrite a same-named object. It checks live cluster identity again before each create. Existing target Services, controllers and Pods whose labels/selectors overlap block the pilot; this observation is not a lock, so coordinate reconcilers and concurrent target changes.

Private, exclusive output receipts are atomically updated after each checkpoint and record run labels, created object UIDs and uncertain responses. A timed-out/failed API response may still have created resources; the runner attempts name/run-label-based UID recovery and preserves uncertainty. Rollout and current owned Pod/container image IDs are recorded; unresolved startup observations include waiting reason codes without raw messages where available. A loopback-only kubectl port-forward performs one HTTP GET without proxies or redirects; response bodies, raw API objects/diagnostics and credentials are omitted from result observations. The HTTP probe bypasses normal Service/Ingress/policy paths. Runtime image IDs are observations, not comparison against a multi-platform manifest digest.

Failures keep resources and receipts for owner review; there is no automatic deletion, rollback, source traffic switch or data reconciliation. RECOVERY.md requires current cluster/object UID and run-label verification and an approved UID-preconditioned cleanup procedure. Retain source service and reconcile any external writes before failback. Import validate/deploy results back into the pilot page; project save/resume and migration exports preserve bound historical observations. Relevant scope/settings changes invalidate them. Execution outcomes never auto-complete source/target acceptance or open the production gate. Older projects receive default execution settings.

Tests: node test-execution.cjs checks plan scope and result consistency; python3 -B test-pilot-runner.py exercises mocked kubectl creates, stale validation, explicit acknowledgment, isolation/identity failure, ambiguous create recovery, rollout failure, loopback cleanup and exclusive private receipts. Project/UI tests cover persistence, imports, exports and invalidation. No real cluster deployment, image pull or rollout has been performed here. Browser visual and real kubectl/version integration remain pending.

## Workload migration waves (v0.14)
The existing Migration plan page now includes explicit workload wave planning, without adding navigation items. Start with three empty draft waves, customize names/owners/entry criteria/exit criteria/rollback procedures, add up to twelve waves, reorder them, and remove only unassigned waves while retaining at least one. Names such as Pilot and Stateful workloads are suggestions; no workload is assigned automatically.

Assign discovered Deployments, StatefulSets, DaemonSets, Jobs, CronJobs and observed Pods without a reported controlling owner to a wave and application group, record an owner and notes, and declare up to twenty prerequisite workloads. ReplicaSets and Pods/Jobs with a reported controlling owner are excluded; collect their controlling desired-state resources even if absent from the current snapshot. Remaining observed resources can still overlap application boundaries; reconcile membership with application owners before estimating workload totals. The planner does not infer runtime service calls or external dependencies from manifest reference edges.

Reviews distinguish unassigned prerequisites, later-wave prerequisites, manual ordering within a wave and workloads in/dependent on a cyclic chain. Earlier-wave placement is order only, never evidence that a prerequisite is ready. Notes about retained-source arrangements do not suppress structural conflicts. StatefulSets and declared PVC/hostPath volumes receive data consistency/recovery cautions; absence does not prove statelessness. Resource-scoped open findings are counted separately from global findings and remain open after assignment. Wave statuses always require owner review; the production gate remains closed.

Project saves restore validated wave definitions and source-bound assignments; old projects receive empty defaults. Unknown workload/wave/dependency references, self-dependencies, duplicates and malformed fields are rejected. Source adoption resets wave planning, while target adoption retains planning definitions for renewed review. Wave planning edits do not alter manifests or test scope, and therefore do not clear unrelated security/preflight/acceptance evidence. JSON assessment exports, Markdown plans and migration ZIPs include wave plans and runbooks. No execution, deployment, scheduling or cutover occurs.

Validation: node test-waves.cjs covers assignment gaps, dependency direction/cycles, scoped findings, storage cautions, reorder/remove constraints, unsafe inputs and readiness. Project/UI tests cover save/restore, legacy defaults, forms, exports and inventory-refresh behavior. Browser visual and live integration checks remain pending.

## Inventory change review (v0.13)
Inventory changes is under Discover & assess. Stage a fresh source or target JSON snapshot without replacing the active workspace; normal imports route through review when replacing an imported source or an existing target. First imports and replacement of the illustrative demo retain their existing behavior. Review added, no-longer-observed, changed and recreated objects, version/collection differences and reported kube-system UID identity before adopting.

Identity is API group + kind + namespace + name; API version changes are compared, and changed known UIDs are reported as recreations. Object keys and inventory order are canonicalized. Runtime metadata/status and common secret/configuration payloads are excluded by sanitization; arrays remain order-sensitive. Reviews export changed JSON Pointer paths only, without field values, bounded at 100 paths per resource. Tables paginate 100 objects. Missing resources can reflect permissions, scope or collection errors, not deletion. Unknown UID evidence does not establish cluster identity.

Adoption validates a complete prepared project before replacing active state. A different reported cluster UID requires explicit identity review. Source adoption resets source-bound plans, selections, mappings and external evidence. Target adoption clears class/security mappings, security/preflight/acceptance results, target storage references and measured recovery values; source registry records and planning definitions remain historical inputs, never target validation. A changed known target UID also clears target context labels. Save your current project before adopting if its old state is needed.

Staged snapshots and latest change review are session-only. Project saves contain only active adopted inventories; download the review separately. The latest adopted review is also included in assessment JSON and migration ZIPs within the same session. Restoring a project or directly replacing inventories discards pending session review state. No cluster query, apply, delete or readiness escalation occurs.

Validation: node test-changes.cjs covers canonical comparisons, runtime noise, API group/version boundaries, recreation/cluster identity, redaction, bounded paths and duplicate/invalid input. UI tests cover read-only staging, failed-import preservation, source/target adoption, evidence invalidation, identity acknowledgment, context reset and atomic validation failure. Browser visual and live cluster verification remain pending.

## Application acceptance (v0.12)
Application acceptance is a secondary workbench under Validate & hand off. It documents six cases for the selected Deployment pilot: functional smoke test, image pull/startup, dependency/route behavior, observability, load/scaling and recovery. Define an accountable owner, approved procedure and measurable expectation for each; procedures are documentation and never executed by the app.

Bind distinct source/target context names. If target preflight has a configured context, the acceptance target must match it. These names do not authenticate cluster identity. Export the plan, Markdown workbook and JSON evidence template; externally execute approved tests, then import source/target observations. Executed outcomes require a timestamp with timezone, detail and artifact reference. Blank templates, missing cases, Fail and Error remain unresolved. A reported pass requires a complete case definition. Pass on both sides means the owner reports that the documented expectation was met; the app does not compare measurements or authenticate references.

Evidence is bound to pilot, plan revision, case and side/context. Relevant settings changes (including acceptance definitions) clear imported acceptance, security and preflight records. Save/resume preserves revalidated historical records; old projects receive empty acceptance settings. Reports and migration ZIPs include acceptance plans, templates, review and workbook. Dashboard guidance points to acceptance after scoped preflight and observed security cases; the production gate always remains closed, even with all reported matches.

Tests: node test-acceptance.cjs covers complete/partial/error cases, definitions, stale revision, wrong scope/context, duplicate/unknown records and no readiness escalation. Project and UI tests cover persistence, legacy compatibility, invalidation and exports. No behavior test was run against a real application or cluster. Visual browser verification remains pending.

## Guided workspace (v0.11)
Six navigation groups retain all fourteen workbench hashes. Secondary links expose each group's workbenches, and a persistent context bar shows source mode, target snapshot, selected pilot and the closed production gate.

The dashboard derives the next action from current state: replace demo inventory, supply target evidence, select a pilot, resolve its transformation blockers, collect preflight observations, review security evidence/coverage, then review remaining acceptance gates. This sequence is guidance rather than authorization to deploy. Inventory findings remain open and distinct from scoped pilot blockers, unverified prerequisites and external reported results. Images, routing and stateful data remain explicit additional workstreams.

Derived journey state is recomputed after project restore; it is included in assessment reports, Markdown plans and migration-journey.json in the full ZIP. No new saved-project schema is required. No imported or complete reported result opens the production gate.

Validation: node test-journey.cjs covers navigation coverage, action precedence, scope separation, immutability and the closed gate. node test-ui.cjs checks all workbench hashes, grouped links, selected secondary links, shared context, project restore and consolidated export. Browser visual verification and live cluster integration remain pending.

## Real inventory
Download `collect.py` from the application. Requires Python 3, kubectl and a configured explicit source context:

    python3 collect.py --context SOURCE --output inventory.json

The collector only reads. Secret/ConfigMap queries are skipped. It removes data, stringData, binaryData, env value, status and managedFields recursively. Arbitrary custom fields, annotations and commands may contain sensitive data; inspect output locally. Output is created exclusively with mode 0600. API query failures and collection limitations are recorded. Coverage is deliberately never attested complete.

Imports accept an array, Kubernetes List, or collector object with items. Limits: 15 MB / 30,000 resources. Imported secret payloads and env values are removed from the model before rendering/export.

## Runnable target preflight (v0.10)
Target preflight replaces the former target-profile-only page while retaining destination assumptions below the checker. Export target-plan.json and target-preflight.py, run from a configured kubectl workstation with an explicit --context, and import target-results.json. Scope is the selected stateless pilot plus optional routing.

Checks include kube-system UID binding against the imported target and source inventories, required API group/versions, node Ready/uncordoned counts, active namespaces, name-only required Secret/ConfigMap/ServiceAccount/IngressClass reads, same-name object conflicts, current Gateway Programmed/listener observations, and final server-side dry-run. Unknown identity, failed/unknown prerequisites, empty manifests or known blockers prevent dry-run. The UID check is an inventory binding heuristic; imported reports are not an authenticated attestation.

Every kubectl call carries the explicit context; no current-context switch or persistent resource write occurs. Server-side dry-run still requires normal create/patch authorization and compatible admission webhooks. Node health is not placement/free-capacity validation. Name-only reads do not verify secret/config keys, registry credentials or application access. Secret/ConfigMap objects are requested locally with name-only CLI output; values, raw objects and raw stderr are not exported. Runtime errors remain errors; ignore-not-found separates successful absence from failed reads.

Reports must match the current plan revision and expected context, contain recognized unique checks and valid observation timestamps. Dry-run pass contradicting unresolved prerequisites is rejected. Complete reported checks still leave production readiness false. Configuration and relevant artifact changes clear old results. Project save/resume preserves historical external records, and migration ZIPs include a target/ directory with plan, review and runner. Existing project files remain compatible.

Tests: node test-target-checks.cjs and python3 test-target-preflight.py cover identity, scope, references, stale/partial records, wrong contexts, absence/forbidden distinction, node cordoning, Gateway generations and dry-run gating. Runner tests mock kubectl; no live target has been queried in this session. All fourteen UI views and project restore tests pass. Browser visual verification remains pending.

References: https://kubernetes.io/docs/reference/using-api/api-concepts/ and https://kubernetes.io/docs/reference/node/node-status/

## GitOps handoff (v0.9)
GitOps handoff packages the selected stateless pilot as a repository scaffold: portable cleaned base resources, destination JSON patches under overlays/vks, optional reviewed routing, an Argo CD Application draft, an expected-resource fixture and a local validation script. Image patching is per-container index to preserve distinct mappings for different tags of the same repository and for init containers. Namespace is preserved. Routing that references Services outside the selected pilot scope is blocked. Source Argo/Helm behavior annotations are omitted and explicitly blocked for owner review.

The Application uses an explicit HTTPS Git URL, revision/path, Argo project/namespace and registered destination cluster name. Embedded credentials, queries and fragments are rejected. Automated sync is omitted, FailOnSharedResource is enabled, and no pruning/force/replace, namespace creation, cascade-delete finalizer or ignore-differences bypass is introduced. These settings do not transfer repository credentials, register clusters or resolve existing desired-state ownership.

Download the GitOps handoff ZIP or find it under gitops/ in the full migration ZIP. Copy repository/ contents into the configured repository path only after review. Run validate-gitops.sh TARGET_CONTEXT from the package root: known blockers stop it; otherwise it runs kubectl Kustomize rendering, server dry-run and diff. It never pushes Git, installs an Application, syncs Argo or deploys resources. GitOps settings survive project save/resume; older projects get defaults.

The scaffold comes from sanitized inventory, not the original Helm/Git desired state. Recover omitted configuration, establish ownership, close security/data gates and verify actual versions before any synchronization. expected-resources.json is an expected-object fixture, not proof of a Kustomize build. Helm charts/values, ApplicationSets, operators and stateful migration are not generated.

Validation: node test-gitops.cjs uses an independent YAML parser and JSON-patch application, checks per-container changes, namespace/routing scope and inherited directives, verifies manual-sync settings, and exercises Bash against mocked kubectl. Project compatibility and fourteen UI views pass. kubectl/Kustomize/Argo CD are not installed here; actual rendering, controller integration and browser visual checks remain pending.

References: https://kubernetes.io/docs/tasks/manage-kubernetes-objects/kustomization/ and https://argo-cd.readthedocs.io/en/latest/user-guide/application-specification/

## Stateful storage planning (v0.8)
Stateful & data inventories actual PVCs, direct declared workload consumers and separate StatefulSet volumeClaimTemplate rows. Templates expose replica count, starting ordinal and retention settings; they may overlap observed claims and must not be added to actual capacity totals. Node-local/non-PVC storage and StatefulSets with no observed persistent claim declaration create coverage gaps. External databases and operator-managed state remain unknown.

Record per-claim/template destination class, optional destination PVC, application-supported strategy, owner, consistency group, RPO/RTO targets, writer fencing/quiescence and failback after destination writes. Optional measured loss/recovery durations and backup/restore/integrity/failback references are owner-supplied planning records, never authenticated evidence. Existing target claims are inspected only: smaller requested size, class, access-mode or volume-mode mismatches are flagged. StorageClass presence does not prove CSI capabilities, topology, performance or usable capacity. Supported common decimal/binary quantities use exact integer arithmetic; unsupported formats remain unknown.

CSI snapshot transfer requires explicit portability evidence; snapshot API presence does not prove transfer compatibility. Raw block volumes cannot use file-level backup/restore. Exceeding recorded RPO/RTO targets is a blocker. Consistency-group labels are planning identifiers and implement no synchronization. The checkpoint before accepting target writes is explicit: reversing DNS alone cannot reconcile new data. Target inventory replacement clears target-specific validation references and measurements.

Export stateful-plan.json and stateful-runbook.md. Settings are preserved in project files and included under stateful/ in migration ZIPs. v0.7 project files open with empty stateful settings. No PVC/PV, retention, snapshot, replication, backup, write-fencing, data transfer, cutover or failback operation executes. The data migration gate remains closed regardless of reported planning inputs. Collector v0.4 additionally queries discoverable CSI driver and snapshot class metadata.

Tests: node test-storage.cjs covers quantities, templates, capacity mismatches, RPO/RTO breaches, snapshot/volume constraints and incomplete coverage. Project round-trip/backward compatibility and all thirteen UI views pass. Real CSI/application recovery and visual browser verification remain pending.

References: https://kubernetes.io/docs/concepts/storage/volume-snapshots/ and https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/

## Portable projects and consolidated bundles (v0.7)
Project & bundle saves a versioned VKSProject JSON file and opens it locally to resume source/target inventory, target profile, class mappings, image settings/reported evidence, selected pilot and routing drafts, security mappings/scenarios/evidence and checklist notes. Project names and notes are included. There is no automatic browser or server persistence; explicitly save a snapshot after changes. Only saved form settings are included.

Opening a file validates schema, limits, resource selections, mapping types and reported evidence before replacing current state. Invalid files preserve the existing workspace. Inventories are sanitized again; findings are recomputed and claimed readiness flags in imported files are ignored. Security expectations and evidence are re-evaluated against restored cases; image evidence must match the restored registry plan. External evidence stays historical, unauthenticated and subject to new tests after environment changes. Production readiness remains false. Project files are unencrypted and may contain sensitive annotations, commands, notes or evidence references despite common secret-field redaction.

Export migration ZIP creates a portable uncompressed archive containing the project, inventories, assessment/comparison, Markdown plan, security plan/template/summary/evidence, image plan/runner/evidence, collector and selected pilot/routing drafts with review reports and dry-run scripts. Missing selections are documented, not invented. Runner assets must download successfully before the ZIP is emitted. No script or cluster/registry action executes when saving, opening or exporting. Project JSON is capped at 75 MB and bundle content at 200 MB. Archive entries use fixed safe paths, verified CRC32 values and appropriate local file attributes.

The Security workbench finding-table update bug is fixed. UI tests now return null for absent finding-table elements rather than implicitly creating every requested element.

Validation: node test-project.cjs tests snapshot round trips, secret-field redaction, evidence revalidation, unsafe/invalid inputs, recomputed readiness and ZIP interoperability with Python zipfile. UI tests render twelve views, exercise invalid/valid project opening, bundle creation and failed asset download. Browser visual verification remains pending.

## Security mapping and evidence (v0.6)
The Security workbench inventories observed native/vendor network controls, Gatekeeper/Kyverno, PSA, RBAC definitions/bindings, cloud service accounts, secret integrations, mesh, webhooks and NADs. Each required control has an explicit retain/replace/manual action, observed target resource, rationale and positive/violation scenario. Known source deny/warn/audit expectations cannot be weakened by destination mapping. Definitions/dependencies use documented review cases. Unknown modes require explicit expected behavior and actual source/target tests.

Export security-plan.json, security-evidence-template.json and security-review.json. Import externally run test records bound to the current session revision. Records require context, timestamp, exact outcome, evidence reference and detail. Duplicate, unknown and mismatched-revision records are rejected. Missing data, future timestamps, runtime errors and mismatching outcomes remain unresolved. A timeout or auth failure is not a policy denial. A control needs both cases on distinct source and target contexts, complete scenarios and an observed mapping to be shown as reported complete.

The production gate is always closed in this release: external records are not authenticated or rerun, coverage is partial and independent owner review has no automated completion mechanism. Nothing installs policy, alters enforcement, performs network probes, or grants access. Source/target imports, security scenarios and relevant artifact/mapping changes invalidate evidence. Plans and reports expose security status; normal pilot dry-run remains available for schema testing. The UI contains no waiver/bypass or claimed automatic parity score.

Collector v0.3 adds native admission bindings and optional Gatekeeper dependency/mutation, Kyverno and extended network-policy types when discoverable. Unsupported, inaccessible and unknown resources still require collection/review; full coverage is never attested.

Validation: node test-security.cjs covers catalog modes, fixed source expectations, revision matching, blank/error evidence, missing references, source/target context checks and the closed production gate. All eleven UI views render in stub tests; actual security enforcement and visual browser verification remain pending.

References: https://kubernetes.io/docs/concepts/services-networking/network-policies/ and https://open-policy-agent.github.io/gatekeeper/website/docs/api/

## Routing migration workbench (v0.5)
Convert standard networking.k8s.io/v1 Ingress into an Ingress with an explicit destination class, or HTTPRoutes attached to an existing Gateway listener. Namespace remains unchanged. Gateway mode emits one HTTPRoute per host rule, translates Exact/Prefix paths and resolves named backend ports to source Service port numbers. No Gateway, certificate or DNS object is created or changed.

The preview includes changed fields, unconverted annotations, blockers, prerequisites and route test cases marked Not run. Download routing-draft.json, routing-review.json and validate-routing.sh. The script stops on blockers; otherwise it runs server dry-run and diff only with an explicit context.

Blockers cover unconverted controller annotations, ImplementationSpecific paths, Gateway defaultBackend translation, wildcard hostname semantics, unresolved Service ports, observed TLS downgrades, denied listener namespace/kind attachments, hostname scope loss, missing observed classes/listeners, target API absence and same-name conflicts. Annotation-free demos illustrate the basic path. Target presence never proves enforcement or traffic readiness.

Existing HTTPRoutes, proprietary API gateway resources/plugins, WAF/auth/rate-limit translations, TLS passthrough, automated traffic tests, DNS updates and live cutover remain outside this release. TLS secrets, controller support, route status, certificate lifecycle and ownership transfer require separate validation.

Validation: node test-routing.cjs covers transformations, restrictions, TLS, API gaps and conflicts; UI stub tests render eleven views and exercise routing mode selection. Real controller integration and browser visual verification remain pending.

References: https://gateway-api.sigs.k8s.io/guides/getting-started/migrating-from-ingress/ and https://gateway-api.sigs.k8s.io/docs/concepts/api-overview/

## Image Migration Manager (v0.4)
Plan registry reuse or copying to an explicit destination registry/project. The planner normalizes Docker Hub shorthand, retains repository paths, detects destination collisions and rejects unsupported/credential-bearing references. Copy destinations are tags; source digest pins and successful externally reported results can supply destination digest pins to the pilot builder. Planned mappings never imply a successful copy.

Download image-plan.json and image-runner.py. The Python runner requires locally installed Skopeo and local registry authentication. Default mode inspects registry manifests only. Explicit --copy writes destination tags (which can overwrite existing tags), resolves mutable source tags to immutable digests, uses skopeo copy --all --preserve-digests, and compares source/destination raw manifest digests. It never deletes source images or changes a cluster. Reports are created with exclusive mode 0600 and sanitized failure summaries; registry stderr is not included. Copy operations are sequential and failures are recorded per image. Partial failures do not trigger automatic rollback or deletion.

Import results to display reported digest matches/failures and optionally supply matching digest pins to the pilot. Reports are externally supplied, not independently authenticated by the app. Results must match current plan references, and changing the plan clears prior evidence and pilot mappings. Signatures, SBOM/referrer migration, vulnerability scans, full platform compatibility, credential setup, and VKS node image pulls require separate testing. Registry size, copy progress, private cloud identity and automatic image deletion are not implemented.

Tests: node test-images.cjs, python3 test-image-runner.py, plus the existing analyzer/preflight/pilot/UI tests. Registry runner tests mock Skopeo: no real registry transfer or target pull has been verified. UI tests render ten views and exercise planned-image handoff to the pilot. Browser visual verification remains unavailable.

Skopeo references: https://github.com/podman-container-tools/skopeo/blob/main/docs/skopeo-copy.1.md and https://github.com/podman-container-tools/skopeo/blob/main/docs/skopeo-inspect.1.md

## Stateless pilot builder (v0.3)
The Stateless pilot view generates a Kubernetes JSON List containing one apps/v1 Deployment and matching isolated ClusterIP Services. It preserves the namespace and pod selector labels, removes source lifecycle metadata and source Service IP allocations, and records explicit image and service-account mappings. Target registry images are references only: no image copying occurs.

Download pilot-draft.json, pilot-review.json and validate-pilot.sh. The review report includes exact manifests, changes, blockers, prerequisites and omitted resource IDs. The shell script requires an explicit context; it performs server dry-run and diff only and stops before kubectl when blockers exist. It handles diff exit 1 as expected differences and propagates errors above 1. It never deploys, changes current context or performs a cutover.

Blockers include redacted inline environment values, durable/node-local storage, NAD/host networking, privileged/GPU requirements, unresolved cloud identity, shared/non-ClusterIP Services, operator ownership, invalid source selector absence and same-name destination objects. Configuration, secrets, security parity, namespace policy, external state, ingress, scaling and disruption controls require separate preparation and verification. JSON exports are drafts, including when no rule-detected blocker remains. Use complete desired-state repositories to restore omitted data and transfer GitOps ownership.

The added web-pilot demo demonstrates a basic Deployment path; all example image access and behavior remain unverified.

Tests: node test-pilot.cjs covers transformations and actual Bash execution against a mocked kubectl. Existing analyzer, preflight and UI stub tests also pass. Browser visual verification and real-cluster integration remain pending.

## Target comparison (v0.2)
Collect source and target with collector v0.2 and import target JSON in Target comparison. Successful API discovery and resource queries distinguish observed presence, confirmed gaps and unknown coverage. Explicit class mappings record intent only. Presence is not verified controller behavior. A collected target version drives removed-API checks.

The migration plan includes prerequisite phases, finding references, target gaps and workload dependencies. StatefulSets, PVC and hostPath consumers enter the stateful phase; other workloads need owner confirmation for external state. Full dependency scheduling and cycle resolution are not implemented. Reports include comparison and generated plan. Evidence or mapping changes clear checklist notes.

Verification: node test-engine.cjs; node test-preflight.cjs; node test-ui.cjs; Python collector syntax checks. UI tests use a DOM stub and are not visual browser tests.

## Current capabilities
- Evidence-led rules for APIs, images, storage, cloud identity, admission/network policies, NAD, scheduling, GPU, RBAC, GitOps and controllers.
- Declared references and service-to-workload selector relationships.
- Target assumptions, finding detail, local import, report export, planning checklist and Markdown plan export.
- Demo inventory explicitly identified as illustrative.

## Limits / next stages
Not an exhaustive analyzer or support matrix. No live-cluster connection, DB transfer or cluster execution. Registry copying is available only through the exported, explicitly invoked local runner. Manifest transformation is limited to the scoped pilot drafts. No claimed security equivalence. Version support, image access, enforcement, runtime dependencies and data consistency remain unverified. Target profile is input, not evidence. Imported destination inventory establishes presence/coverage only. Live API exports cannot detect obsolete desired-state versions hidden in Git. Planning checkboxes are not validated test results.

Next: secure collector service, release-specific capability catalog, Git/Helm parsing, scoped custom-resource adapters, target preflight, behavioral test runners, registry copy, then stateless execution with reversible checkpoints.
