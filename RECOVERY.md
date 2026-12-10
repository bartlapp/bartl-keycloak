# Keycloak recovery and replacement

Use this runbook with a selected `keycloak.bartl.sh/v1alpha2` package that consumes a supplied TLS Secret without owning certificate issuance, on independent empty storage, for replacement and supported replacement upgrades. The [README](README.md) owns acquisition, the API and Secret-only interface prerequisites and routine operation; [release records](https://github.com/bartlapp/bartl-keycloak/releases) own version-specific qualification and limits. A resumed recovery keeps its recorded exact target package rather than resolving latest again. Older selected releases use their matching prior procedure.

## Before starting

Use workstation Bash and the [README prerequisites](README.md#prerequisites): retained installation/cluster context, operator tools and compatible backup access. Have the independently retained `installation.yaml`, protected database/repository inputs, administrator access to the recovered realm, backup history and encryption key available. The target cluster must already be prepared and independently accessible through its retained selector.

Run the sequence in one workstation Bash session; wait for a new shell prompt after each directory change so direnv selects the recorded context. Do not run the reachable-source branch against a lost source. The examples use the ordinary ACME paths; select the actual retained directories and recorded keys for the installation.

```bash
set -euo pipefail
umask 077
```

## Recover or replace a deployment

Recover or replace on independent storage with the selected exact v1alpha2 package. The package restores the latest matching complete point and performs supported native migration automatically. Have target capacity, the target artifact, protected inputs and usable backup history available; for planned replacement, prepare these before interruption. The operator arranges source isolation and production cutover. The installation's operating agreement supplies interruption, data-loss and acceptance limits.

| Recovery input        | Supported contract                                                                                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Point format          | Format 1: one verified native PostgreSQL custom archive and its integrity/identity manifest.                                                                                                          |
| Keycloak source data  | 26.6.1 or 26.6.2, with the matching immutable image identity below.                                                                                                                                   |
| PostgreSQL source     | 17.6 with the package-pinned PostgreSQL image; PostgreSQL major changes are unsupported.                                                                                                              |
| Destination procedure | Native Keycloak 26.6.2 startup migrates 26.6.1 directly or starts 26.6.2 state. No intermediate runtime image or operator-selected migration hop is needed for this pair. Downgrades are unsupported. |

The format-1 image identities accepted by this package are:

```text
quay.io/keycloak/keycloak:26.6.1@sha256:dea26401d06341095cc4ea9d66896200b55de5ca1daa1d2fcbe58493afa6e0ad
quay.io/keycloak/keycloak:26.6.2@sha256:f9ba7b2af90db8dc749a57ca9aedca51e840cb9224441ab546a968da941da900
docker.io/library/postgres:17.6@sha256:00bc86618629af00d2937fdc5a5d63db3ff8450acf52f0636ec813c7f4902929
```

Source package/API versions are provenance, not migration hops or management state to adopt. The selected destination chart pins its required runtime/worker images; retain those immutable artifacts independently.

Source and target keep the same `VALUES`, logical instance and hostname, but use independent namespaces, PVCs, database passwords and deployment intent. Another namespace on the same host does not establish host/provider-loss protection.

Choose the starting mode:

| Starting condition             | Source handling                                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reachable source               | Resume it as described below, capture final writes with PostgreSQL running, then retire all source processes.                                                   |
| Lost or already retired source | Use independently retained inputs and a verified recovery point, without contacting the source. The operator keeps a returning source isolated from production. |

The operator owns source isolation and production activation, including disaster recovery, under the contract's [responsibility boundaries](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#responsibility-boundaries) and [service authority and promotion](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#service-authority-and-promotion). Unreachability and DNS changes do not isolate a source. The reachable-source commands below assume Kubernetes administrative control and confirmed process termination, with ordinary users denied Kubernetes workload/CR mutation. Disable or pause external reconcilers, GitOps pipelines and scheduled scripts that could undo the selected stop intent. For a lost source, use the operator's infrastructure/dependency isolation measures; the target reconstructs independently and does not discover, contact, retire or prove exclusion of the predecessor. If source isolation is unresolved, keep production activation blocked, not independent target reconstruction.

For secondary recovery, use that repository's URL, credentials, encryption key and full **destination** snapshot ID (also after `restic copy`). Verify the matching point before reconstruction; lookup or integrity errors stop startup.

### Recover onto fresh storage

#### 1. Retain source inputs and choose the target

Choose exactly one source branch below, then continue at **Choose the target**.

At the actual beginning of a new recovery, record its start time once:

```bash
export RECOVERY_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
```

For an already started operation, reuse its recorded actual start instead; never substitute the current time to fill a missing historical measurement. Duration timestamps (`startedAt` and target `observedAt`) use explicit whole-second UTC, `YYYY-MM-DDTHH:MM:SSZ`, as produced above. Fractional seconds and timezone offsets are rejected, not silently rounded. The elapsed interval measures this recovery procedure from initiation to restricted acceptance or verified ordinary service; it is not an outage measurement. Interrupted operations with a retained handoff use [the readback below](#interrupted-cutover-and-a-returning-source), not a newly selected target.

**Reachable source.** Enter its actual deployment directory; for the ordinary example:

```bash
cd "${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation/clusters/cluster-1/applications/keycloak"
```

For a nested replacement, enter its `applications/<instance>/deployments/<deployment>` directory instead. Wait for the next shell prompt so direnv loads its approved deployment selector and cluster access. Acquire its recorded chart and render connections without changing the recorded version:

```bash
set -euo pipefail
umask 077
if [ ! -d "$CHART" ]; then
  mkdir -p "$(dirname "$CHART")"
  CHART_STAGE=$(mktemp -d "$WORK_DIR/packages/.keycloak.XXXXXX")
  if [ -n "${CHART_ARCHIVE:-}" ]; then
    test "$(helm show chart "$CHART_ARCHIVE" | yq -er '.version')" = "$PACKAGE_VERSION"
    tar -xzf "$CHART_ARCHIVE" -C "$CHART_STAGE"
  else
    helm pull "$CHART_REF" --version "$PACKAGE_VERSION" --untar --untardir "$CHART_STAGE"
  fi
  mv "$CHART_STAGE/bartl-keycloak" "$CHART"
  rm -r "$CHART_STAGE"
fi
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/connections.yaml"
KC_URL=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.url' "$INSTALL_DIR/connections.yaml")
KC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/connections.yaml")
INGRESS_NAMESPACE=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.controllerNamespace' "$INSTALL_DIR/connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
```

Retain the selected source context and complete service configuration before changing target inputs. This includes any legacy `tls.managed` and `tls.acmeServer` choices:

```bash
SOURCE_DEPLOYMENT=$DEPLOYMENT
SOURCE_INSTANCE=$INSTANCE
SOURCE_DIR=$INSTALL_DIR
SOURCE_CONTEXT=$KUBE_CONTEXT
SOURCE_KUBECONFIG=$KUBECONFIG
SOURCE_NAMESPACE=$NS
SOURCE_API=$(kubectl --context "$KUBE_CONTEXT" config view --minify -o jsonpath='{.clusters[0].cluster.server}')
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json > "$SOURCE_DIR/source-application.json"
SOURCE_CR_UID=$(jq -er '.metadata.uid' "$SOURCE_DIR/source-application.json")
SOURCE_SERVICE_CONFIGURATION=$(SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -o=json \
  '.services[strenv(SOURCE_INSTANCE)]' "$VALUES")
SOURCE_STATIC_RETURN=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json |
  jq -c '{spec:{ingress:.spec.ingress,backup:.spec.backup}}')
```

**Lost or already retired source.** Skip the reachable-source commands. Select the independently retained installation root and source deployment key without contacting it. Set `SOURCE_DIR` to the recovered database/repository inputs and backup receipt; it need not contain a usable source context. For the ordinary example:

```bash
export WORK_DIR="${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation"
export VALUES="$WORK_DIR/installation.yaml"
SOURCE_DEPLOYMENT=keycloak
SOURCE_DIR="$WORK_DIR/clusters/cluster-1/applications/keycloak"
SOURCE_INSTANCE=$(jq -er '.instance' "$SOURCE_DIR/backup-result.json")
test "$(jq -er '.installation' "$SOURCE_DIR/backup-result.json")" = "$(yq -er '.installation' "$VALUES")"
SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -e '.services[strenv(SOURCE_INSTANCE)] != null' "$VALUES" >/dev/null
```

Use retained source PVC/PV identities where available. A return is possible only after restoring the source directory's approved selector and independent cluster access; a protected-input copy alone is not a source context.

**Choose the target.** Choose an unused deployment key and an unoccupied blue/green namespace on the supplied target cluster. Slots exchange roles only after a retention decision releases the previous placement; never delete an occupied slot to make creation pass. A source using a pre-v1alpha2 CRD requires a **new target cluster**. No CRD conversion, stored-object migration or adoption is part of this procedure. The registry command below resolves the latest stable chart once, independently of the source's retained package, and checks the required API and Secret-only interface before recording the target version. A failed check blocks this procedure pending a compatible stable release; do not substitute a prerelease. Keep the source package entry unchanged and reuse the retained target version on resumption. For an unpublished qualification candidate only, supply its verified archive through `TARGET_CHART_ARCHIVE`.

```bash
set -euo pipefail
umask 077
export TARGET_DEPLOYMENT=keycloak-recovery
export TARGET_CLUSTER=cluster-1
export TARGET_NAMESPACE=keycloak-green
export SOURCE_DEPLOYMENT
export TARGET_PACKAGE=keycloak-recovery
mkdir -p "$WORK_DIR/packages"
TARGET_CHART_STAGE=$(mktemp -d "$WORK_DIR/packages/.keycloak.XXXXXX")
if [ -n "${TARGET_CHART_ARCHIVE:-}" ]; then
  tar -xzf "$TARGET_CHART_ARCHIVE" -C "$TARGET_CHART_STAGE"
else
  helm pull oci://ghcr.io/bartlapp/bartl-keycloak --untar --untardir "$TARGET_CHART_STAGE"
fi
helm show chart "$TARGET_CHART_STAGE/bartl-keycloak" |
  yq -e '.annotations."keycloak.bartl.sh/supported-api" == "keycloak.bartl.sh/v1alpha2"' >/dev/null
jq -e '.definitions.service.properties |
  type == "object" and (has("tls") | not)' \
  "$TARGET_CHART_STAGE/bartl-keycloak/interface.schema.json" >/dev/null
TARGET_PACKAGE_VERSION=$(helm show chart "$TARGET_CHART_STAGE/bartl-keycloak" | yq -er '.version')
export TARGET_PACKAGE_VERSION
MATCHING_PACKAGE=$(yq -o=json '.packages // {}' "$VALUES" |
  jq -r --arg version "$TARGET_PACKAGE_VERSION" '[to_entries[] |
    select(.value.chart == "oci://ghcr.io/bartlapp/bartl-keycloak" and .value.version == $version) | .key][0] // empty')
if [ -n "$MATCHING_PACKAGE" ]; then TARGET_PACKAGE="$MATCHING_PACKAGE"; fi
yq -e '.packages[strenv(TARGET_PACKAGE)] == null or
  (.packages[strenv(TARGET_PACKAGE)].version == strenv(TARGET_PACKAGE_VERSION) and
   .packages[strenv(TARGET_PACKAGE)].chart == "oci://ghcr.io/bartlapp/bartl-keycloak")' "$VALUES" >/dev/null
yq -e '.deployments[strenv(TARGET_DEPLOYMENT)] == null' "$VALUES" >/dev/null
SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i '
  .packages[strenv(TARGET_PACKAGE)] = (.packages[strenv(TARGET_PACKAGE)] // {
    "version": strenv(TARGET_PACKAGE_VERSION), "chart": "oci://ghcr.io/bartlapp/bartl-keycloak"
  }) |
  .deployments[strenv(TARGET_DEPLOYMENT)] = {
    "instance": strenv(SOURCE_INSTANCE), "cluster": strenv(TARGET_CLUSTER),
    "namespace": strenv(TARGET_NAMESPACE), "release": "keycloak", "package": strenv(TARGET_PACKAGE)
  } |
  .operations.deployments[strenv(TARGET_DEPLOYMENT)] = {
    "ingressEnabled": false, "maintenance": true, "backupSuspend": true
  }
' "$VALUES"
TARGET_DIR="$WORK_DIR/clusters/$TARGET_CLUSTER/applications/$SOURCE_INSTANCE"
if [ "$TARGET_DEPLOYMENT" = "$SOURCE_INSTANCE" ]; then
  TARGET_CLUSTER_ENV=../../.envrc
else
  TARGET_DIR="$TARGET_DIR/deployments/$TARGET_DEPLOYMENT"
  TARGET_CLUSTER_ENV=../../../../.envrc
fi
mkdir -p "$TARGET_DIR" "$WORK_DIR/packages/$TARGET_PACKAGE"
(
  set -o noclobber
  printf 'source_env %s\nload_deployment "%s"\n' "$TARGET_CLUSTER_ENV" "$TARGET_DEPLOYMENT" > "$TARGET_DIR/.envrc"
)
TARGET_CHART="$WORK_DIR/packages/$TARGET_PACKAGE/$TARGET_PACKAGE_VERSION"
if [ ! -d "$TARGET_CHART" ]; then
  mv "$TARGET_CHART_STAGE/bartl-keycloak" "$TARGET_CHART"
fi
rm -r "$TARGET_CHART_STAGE"
direnv allow "$TARGET_DIR"
```

The target selector is prepared and approved, but not entered. A reachable source remains selected for final capture and retirement. Package entries are immutable release identities: reuse an exact match, and give a different artifact a new package key rather than rewriting the source's entry.

For an already v1alpha2 source, inspect both installed and target CRD definitions before interruption and require compatibility for every remaining controller. Never let a new Helm install overwrite an incompatible cluster-wide definition. If compatibility cannot be established, choose a new target cluster. A separate namespace does not isolate the CRD.

For a replacement on the source's supplied cluster, compare the installed definition with a server-normalized dry run of the retained target definition. This includes Kubernetes defaults without changing the shared CRD:

```bash
if [ "$TARGET_CLUSTER" = "$CLUSTER_ID" ]; then
  kubectl --context "$KUBE_CONTEXT" get crd keycloakapplications.keycloak.bartl.sh -o json |
    jq -S '.spec' > "$TARGET_DIR/installed-crd-spec.json"
  helm show crds "$TARGET_CHART" |
    kubectl --context "$KUBE_CONTEXT" apply --server-side --dry-run=server -f - -o json |
    jq -S '.spec' > "$TARGET_DIR/target-crd-spec.json"
  cmp "$TARGET_DIR/installed-crd-spec.json" "$TARGET_DIR/target-crd-spec.json"
fi
```

An identical spec supports these package/controller versions on the existing shared definition. A difference requires an explicit compatibility assessment; without that evidence, use a new target cluster rather than changing the shared schema during cutover.

Choose the administrator's actual source CIDR for restricted acceptance. Ingress must preserve client IPs and enforce the allowlist without direct-service, NodePort or alternate-ingress bypass; maintenance restricts both login and administration.

```bash
export ADMIN_CIDR=203.0.113.10/32  # Replace with the authorized administrator's actual source CIDR.
SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i '.services[strenv(SOURCE_INSTANCE)].ingress.administratorSourceRanges = [strenv(ADMIN_CIDR)]' "$VALUES"
```

The supported package's native NetworkPolicy limits Keycloak egress to its own PostgreSQL, Keycloak peers and cluster DNS. It therefore isolates restored SMTP, LDAP/federation and remote custom-listener endpoints before startup, provided NetworkPolicy is enforced and no additional selecting policy grants egress. Do not add production dependency grants during acceptance. The executable policy inspection and probe below are mandatory; a policy object alone is not proof of enforcement. Extensions requiring additional network or persistent state need their own supported inventory and procedure before this run can proceed.

#### 2. Capture final writes and retire a reachable source

For a lost or already retired source, skip these source commands and continue at [Prepare independent target access](#3-prepare-independent-target-access-storage-and-credentials); the operator handles source isolation independently. For a reachable source, exclude concurrent Helm and manual backup operations during handover.

The source is still selected. For a v1alpha2 source, suspend schedules/withdraw access using its durable static CR settings, then reduce only Keycloak:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak --type=merge \
  -p '{"spec":{"backup":{"suspend":true},"ingress":{"enabled":false},"application":{"replicas":0}}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Quiescent --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak \
  --for=jsonpath='{.status.application.activePods}'=0 --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status deployment/keycloak --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete ingress/keycloak --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status statefulset/keycloak-db --timeout=5m
```

For a pre-v1alpha2 source, the patch above uses only its already supported replica/ingress/backup fields; do not send it `spec.running`. With released 0.8.0, Keycloak-only zero may report its historical Stopped condition; still require Quiescent, no Keycloak/worker processes and ready PostgreSQL. Keep its exact retained package/API unchanged; its [release-specific instructions](https://github.com/bartlapp/bartl-keycloak/blob/v0.8.0/README.md) remain authoritative. Target reconstruction uses backup data, never source Kubernetes state.

Confirm graceful drain, current-generation `Quiescent=True`, no Keycloak process or unresolved native Job and failed public login, including previously established connections. PostgreSQL must remain ready and `spec.running` true on v1alpha2 for final capture. Whole-application Stopped is deliberately not the condition at this stage. Resolve uncertain Jobs first; do not force-delete Pods to pass.

```bash
FINAL="keycloak-final-$(date -u +%Y%m%d%H%M%S)"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create job "$FINAL" --from=cronjob/keycloak-backup
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "job/$FINAL" --for=condition=complete --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs "job/$FINAL" -c backup > "$SOURCE_DIR/backup-result.json"
jq -e '.snapshotID | test("^[a-f0-9]{64}$")' "$SOURCE_DIR/backup-result.json"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json > "$SOURCE_DIR/source-pvc.json"
```

After a verified final backup and completed Jobs, stop the **whole v1alpha2 source** and retain durable stop intent:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Stopped --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,ingresses
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale deployment/keycloak-controller --replicas=0
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete pod \
  -l app.kubernetes.io/name=keycloak-controller --timeout=5m
```

For a pre-v1alpha2 source, use **only** this branch after its final verified capture, not the `spec.running` patch above:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale deployment/keycloak-controller --replicas=0
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete pod \
  -l app.kubernetes.io/name=keycloak-controller --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale statefulset/keycloak-db --replicas=0
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete pod/keycloak-db-0 --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,ingresses
```

Keep the original API/package unchanged and record those release-specific observations.

Require no source component or native worker still running. Keep source PVCs intact and all restart automation disabled. Record confirmed retirement only after these checks; a stop request or an earlier backup receipt is not confirmation. The inventory's [typed handoff model](https://github.com/bartlapp/bartl-app/blob/main/docs/how-to-bartlize.md#one-installation-record) retains public native identities and the intended target key, not another runtime controller. The stopped processes and excluded restart paths enforce retirement.

The following producer reads the already captured public metadata, without contacting the source. If resuming with independently retained files, set `SOURCE_APPLICATION`, `SOURCE_PVCS` and `SOURCE_RECEIPT` to those files first. The PVC's bound PV name is its retained volume identity; a PV object UID may be retained when available but is not required.

```bash
# Retain source handoff (after confirmed retirement).
: "${RECOVERY_STARTED_AT:?Use the actual recorded recovery start}"
SOURCE_APPLICATION=${SOURCE_APPLICATION:-"$SOURCE_DIR/source-application.json"}
SOURCE_PVCS=${SOURCE_PVCS:-"$SOURCE_DIR/source-pvc.json"}
SOURCE_RECEIPT=${SOURCE_RECEIPT:-"$SOURCE_DIR/backup-result.json"}
SOURCE_CLUSTER=$(SOURCE_DEPLOYMENT="$SOURCE_DEPLOYMENT" yq -er '.deployments[strenv(SOURCE_DEPLOYMENT)].cluster' "$VALUES")
RECORDED_SOURCE_CONTEXT=$(SOURCE_CLUSTER="$SOURCE_CLUSTER" yq -er '.clusters[strenv(SOURCE_CLUSTER)].kubeconfig.context' "$VALUES")
RECORDED_SOURCE_API=$(SOURCE_CLUSTER="$SOURCE_CLUSTER" yq -er '.clusters[strenv(SOURCE_CLUSTER)].observed.api.endpoint' "$VALUES")
test "${SOURCE_CONTEXT:-$RECORDED_SOURCE_CONTEXT}" = "$RECORDED_SOURCE_CONTEXT"
test "${SOURCE_API:-$RECORDED_SOURCE_API}" = "$RECORDED_SOURCE_API"
test "$(jq -er '.instance' "$SOURCE_RECEIPT")" = "$SOURCE_INSTANCE"
test "$(jq -er '.installation' "$SOURCE_RECEIPT")" = "$(yq -er '.installation' "$VALUES")"
test "$(jq -er '.applicationUID' "$SOURCE_RECEIPT")" = "$(jq -er '.metadata.uid' "$SOURCE_APPLICATION")"
SOURCE_OBSERVATION=$(jq -cn \
  --slurpfile application "$SOURCE_APPLICATION" --slurpfile pvcs "$SOURCE_PVCS" '
  {application:($application[0] | {apiVersion,kind,name:.metadata.name,uid:.metadata.uid}),
   volumes:[$pvcs[0].items[] | {claim:.metadata.name,claimUID:.metadata.uid,volume:.spec.volumeName}]}')
EXPECTED_SNAPSHOT=$(jq -er '.snapshotID | select(test("^[a-f0-9]{64}$"))' "$SOURCE_RECEIPT")
export RETIRED_AT="${RETIRED_AT:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
SOURCE_DEPLOYMENT="$SOURCE_DEPLOYMENT" SOURCE_INSTANCE="$SOURCE_INSTANCE" \
SOURCE_OBSERVATION="$SOURCE_OBSERVATION" EXPECTED_SNAPSHOT="$EXPECTED_SNAPSHOT" yq -i '
  .deployments[strenv(SOURCE_DEPLOYMENT)].observed = env(SOURCE_OBSERVATION) |
  .operations.recovery.points[strenv(SOURCE_INSTANCE)].final = {
    "deployment":strenv(SOURCE_DEPLOYMENT),"snapshot":strenv(EXPECTED_SNAPSHOT)} |
  .operations.recovery.handoffs[strenv(SOURCE_INSTANCE)] = {
    "source":strenv(SOURCE_DEPLOYMENT),"point":"final","intendedTarget":strenv(TARGET_DEPLOYMENT),
    "retirementMethod":"ordinary-stop","retiredAt":strenv(RETIRED_AT),"startedAt":strenv(RECOVERY_STARTED_AT)}
' "$VALUES"
```

Retain this inventory and its protected companion independently before discarding the working files. Do not copy entire CRs, Secret data or credential-bearing kubeconfigs into plain inventory. This extraction retains only public identities.

#### 3. Prepare independent target access, storage and credentials

For source-loss recovery, retain the point and intended target using this branch. Registration at selection time records the approved placement, not a running or active application. Unresolved isolation does not block independent reconstruction or restricted acceptance; it still blocks production activation. If isolation is already confirmed, export `SOURCE_ISOLATED_AT` as its actual UTC confirmation time; otherwise leave it unset. Neither unreachability nor a receipt establishes isolation. Preserve any known source observations; missing observations do not require contacting or starting the source.

```bash
# Lost-source handoff only; skip for the reachable-source path.
: "${RECOVERY_STARTED_AT:?Use the actual recorded recovery start}"
EXPECTED_SNAPSHOT=$(jq -er '.snapshotID' "$SOURCE_DIR/backup-result.json")
SOURCE_INSTANCE="$SOURCE_INSTANCE" EXPECTED_SNAPSHOT="$EXPECTED_SNAPSHOT" yq -i '
  .operations.recovery.points[strenv(SOURCE_INSTANCE)].final = {
    "deployment":strenv(SOURCE_DEPLOYMENT),"snapshot":strenv(EXPECTED_SNAPSHOT)} |
  .operations.recovery.handoffs[strenv(SOURCE_INSTANCE)] = {
    "source":strenv(SOURCE_DEPLOYMENT),"point":"final","intendedTarget":strenv(TARGET_DEPLOYMENT),
    "retirementMethod":"independent-isolation",
    "startedAt":strenv(RECOVERY_STARTED_AT)}
' "$VALUES"
if [ -n "${SOURCE_ISOLATED_AT:-}" ]; then
  SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i \
    '.operations.recovery.handoffs[strenv(SOURCE_INSTANCE)].retiredAt = strenv(SOURCE_ISOLATED_AT)' "$VALUES"
fi
```

Select the full ID of the latest verified matching snapshot in the target repository. For the final primary capture:

```bash
EXPECTED_SNAPSHOT=$(SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -er '.operations.recovery.points[strenv(SOURCE_INSTANCE)].final.snapshot' "$VALUES")
```

For secondary recovery, select its verified destination snapshot ID as `EXPECTED_SNAPSHOT`, and update the configured repository URL and reader/writer Secret bindings in `installation.yaml` to that destination before continuing. Do not reuse a primary repository's snapshot ID or access credentials. The target connections below must describe the selected destination.

After selecting a secondary point, retain that selection before reconstruction:

```bash
SOURCE_INSTANCE="$SOURCE_INSTANCE" EXPECTED_SNAPSHOT="$EXPECTED_SNAPSHOT" yq -i '
  .operations.recovery.points[strenv(SOURCE_INSTANCE)].selected = {
    "deployment":strenv(SOURCE_DEPLOYMENT),"snapshot":strenv(EXPECTED_SNAPSHOT)} |
  .operations.recovery.handoffs[strenv(SOURCE_INSTANCE)].point = "selected"
' "$VALUES"
```

If the installation uses the optional service-version assertion, retain its source value and update it for the selected target package:

```bash
SOURCE_SERVICE_RELEASE=$(SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -r '.services[strenv(SOURCE_INSTANCE)].release // ""' "$VALUES")
if [ -n "$SOURCE_SERVICE_RELEASE" ]; then
  SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i '.services[strenv(SOURCE_INSTANCE)].release = strenv(TARGET_PACKAGE_VERSION)' "$VALUES"
fi
```

After retiring a legacy source, remove only that logical service's obsolete runtime and certificate-issuance inputs before target rendering. Do not copy runtime inputs into the target's new runtime intent; the target consumes a separately prepared TLS Secret:

```bash
SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i '
  del(.services[strenv(SOURCE_INSTANCE)].application,
      .services[strenv(SOURCE_INSTANCE)].running,
      .services[strenv(SOURCE_INSTANCE)].replicas,
      .services[strenv(SOURCE_INSTANCE)].tls) |
  .deployments as $deployments |
  del(.operations.deployments[] | select(key as $id |
    $deployments[$id].instance == strenv(SOURCE_INSTANCE)) | .running) |
  del(.operations.deployments[] | select(key as $id |
    $deployments[$id].instance == strenv(SOURCE_INSTANCE)) | .replicas)
' "$VALUES"
```

Enter the prepared target **deployment** directory, keeping the same `VALUES`:

```bash
cd "$TARGET_DIR"
```

Wait for the next shell prompt: direnv selects target cluster access, placement and the already acquired version-specific `CHART`.

Check the target API endpoint before creating runtime resources:

```bash
ACTUAL_API=$(kubectl --context "$KUBE_CONTEXT" config view --minify -o jsonpath='{.clusters[0].cluster.server}')
EXPECTED_API=$(yq -r '.clusters[strenv(CLUSTER_ID)].observed.api.endpoint // ""' "$VALUES")
if [ -n "$EXPECTED_API" ]; then test "$ACTUAL_API" = "$EXPECTED_API"; fi
printf 'Selected target API: %s\n' "$ACTUAL_API"
test "$CHART" = "$TARGET_CHART"
kubectl --context "$KUBE_CONTEXT" get nodes
kubectl --context "$KUBE_CONTEXT" create namespace "$NS"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/connections.yaml"
KC_URL=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.url' "$INSTALL_DIR/connections.yaml")
KC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/connections.yaml")
INGRESS_NAMESPACE=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.controllerNamespace' "$INSTALL_DIR/connections.yaml")
```

Before any controller executes, inspect the target namespace for **all** egress policies. The package's Keycloak policy must remain the only egress grant selecting Keycloak; policies combine by union. Supplied clusters must provide enforced NetworkPolicy, CoreDNS's documented `kube-system`/`k8s-app=kube-dns` labels, and no host-network or admission mutation bypass. Otherwise stop and establish those prerequisites.

Use a different source/target cluster-namespace tuple and empty target storage. Do not copy PVC annotations, application status or database-binding metadata. Keep database names and the recovered administrator; generate new database passwords:

```bash
mkdir -p "$INSTALL_DIR/credentials/database" "$INSTALL_DIR/credentials/database-admin"
cp "$SOURCE_DIR/credentials/database/username" "$INSTALL_DIR/credentials/database/username"
cp "$SOURCE_DIR/credentials/database/database" "$INSTALL_DIR/credentials/database/database"
printf postgres > "$INSTALL_DIR/credentials/database-admin/username"
(
  set -o noclobber
  openssl rand -hex 32 | tr -d '\n' > "$INSTALL_DIR/credentials/database/password"
  openssl rand -hex 32 | tr -d '\n' > "$INSTALL_DIR/credentials/database-admin/password"
)
```

Supply `INSTALL_DIR/repository/` with the selected repository's encryption password, transport username/password and optional CA as described in [External backup inputs](README.md#external-backup-inputs). Both backup operation bindings default to the same append-only Secret; explicit Secret names remain supported. Reuse retained source inputs only when the repository survives unchanged; secondary recovery needs its own access. Keep administrator access to the recovered realm independently available for browser acceptance; it is not copied into the target or injected into the controller.

```bash
for pair in credentials/database:database credentials/database-admin:databaseAdmin; do
  directory=${pair%%:*}; role=${pair#*:}
  name=$(ROLE="$role" yq -er '.credentials.bindings[strenv(INSTANCE)][strenv(ROLE)].secretName' "$INSTALL_DIR/connections.yaml")
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$name" \
    --from-file="$INSTALL_DIR/$directory/"
done
for name in $(yq -er '.credentials.bindings[strenv(INSTANCE)] | [.backupReader.secretName, .backupWriter.secretName] | unique | .[]' "$INSTALL_DIR/connections.yaml"); do
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$name" \
    --from-file="$INSTALL_DIR/repository/"
done
```

Before installation, follow [Prepare TLS](README.md#prepare-tls) with the target `KUBE_CONTEXT`, `NS`, `KC_HOST` and rendered `TLS_SECRET` above. The namespace already exists, and the connection declaration retains the binding while target ingress is disabled. Complete either separate DNS-01 issuance or the supplied-certificate command before continuing; no application A-record cutover is needed for DNS-01 issuance.

Retain the new target credentials independently.

The target ingress must preserve real client addresses for restricted acceptance. Base establishes this during provisioning; an externally supplied cluster must provide equivalent behavior. Verify allowed and denied access through the application route before activation.

#### 4. Route DNS, install and inspect reconstruction

For this production-hostname routing sequence, the operator first confirms source isolation. The package's reconstruction itself does not require predecessor access or exclusion proof. Discover the target ingress address:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$INGRESS_NAMESPACE" get service traefik -o wide
INGRESS_IPV4=$(kubectl --context "$KUBE_CONTEXT" -n "$INGRESS_NAMESPACE" get service traefik \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
printf '%s -> %s\n' "$KC_HOST" "$INGRESS_IPV4"
```

Point the authorized hostname at the target ingress if its address changed. Certificate preparation is already complete and application ingress remains disabled until acceptance.

For hosting.de, use a separate record-management credential, not the certificate runtime key `HOSTINGDE_API_KEY`. The retained installation's `operations.dns[KC_HOST].address` must identify the retired source address; a live DNS answer alone does not establish ownership. If that retained address is absent or ambiguous, stop and reconcile the installation record before changing DNS. This sequence supports exactly one A record and no AAAA or CNAME at this hostname:

```bash
set +x
: "${HOSTINGDE_OPERATOR_API_KEY:?Supply the authorized record-management key in the environment}"
export HOSTINGDE_OPERATOR_API_KEY
DNS_ZONE=${DNS_ZONE:-$(yq -er '.providers[.dns.provider].scope.zone // .dns.root' "$VALUES")}
SOURCE_IPV4=$(KC_HOST="$KC_HOST" yq -er '.operations.dns[strenv(KC_HOST)].address' "$VALUES")
case "$KC_HOST" in "$DNS_ZONE"|*."$DNS_ZONE") ;; *) exit 1 ;; esac
for address in "$SOURCE_IPV4" "$INGRESS_IPV4"; do
  jq -en --arg ip "$address" '$ip | split(".") |
    length == 4 and all(.[]; test("^(0|[1-9][0-9]{0,2})$") and tonumber <= 255)' >/dev/null
done
DNS_API=https://secure.hosting.de/api/dns/v1/json
hostingde_request() {
  jq -ce '. + {authToken:env.HOSTINGDE_OPERATOR_API_KEY}' |
    curl --fail --silent --show-error --connect-timeout 10 --max-time 20 \
      --header 'Content-Type: application/json' --data-binary @- "$DNS_API/$1" |
    jq -e 'if .status == "success" or .status == "pending" then .
      else error("hosting.de request failed; reconcile before retrying") end'
}
hostingde_zone() {
  jq -nc --arg zone "$DNS_ZONE" '{filter:{field:"zoneName",value:$zone},limit:2,page:1}' |
    hostingde_request zonesFind |
    jq -e --arg zone "$DNS_ZONE" '
      select(.status == "success" and .response.totalEntries == 1) |
      .response.data | select(length == 1) | .[0] |
      select(.zoneConfig.name == $zone)'
}
DNS_BEFORE=$(hostingde_zone)
jq -e '.zoneConfig.status == "active"' <<<"$DNS_BEFORE" >/dev/null
DNS_RECORD=$(jq -ce --arg host "$KC_HOST" --arg source "$SOURCE_IPV4" --arg target "$INGRESS_IPV4" '
  [.records[] | select(.name == $host and (.type == "A" or .type == "AAAA" or .type == "CNAME"))] |
  select(length == 1) | .[0] |
  select(.type == "A" and (.content == $source or .content == $target)) |
  {id,name,type,ttl,content} |
  select((.id | type == "string" and length > 0) and (.ttl | type == "number"))
' <<<"$DNS_BEFORE")
printf '%s\n' "$DNS_RECORD" | jq .
```

Only the content of that exact record changes; its ID, name, type and TTL remain intact. Skip the write if the target already matches. A `pending` API response is not completion: reread the zone until it is active and the exact record matches. Do not retry an uncertain write; rerun the read and reconcile first.

```bash
DNS_EXPECTED=$(jq -c --arg ip "$INGRESS_IPV4" '.content = $ip' <<<"$DNS_RECORD")
if [ "$DNS_RECORD" != "$DNS_EXPECTED" ]; then
  jq -nc --arg zone "$DNS_ZONE" --argjson record "$DNS_EXPECTED" \
    '{zoneName:$zone,recordsToAdd:[],recordsToDelete:[],recordsToModify:[$record]}' |
    hostingde_request recordsUpdate | jq '{status}'
fi
DNS_READY=false
for attempt in $(seq 1 30); do
  DNS_AFTER=$(hostingde_zone)
  if jq -e --arg host "$KC_HOST" --argjson expected "$DNS_EXPECTED" '
    .zoneConfig.status == "active" and
    ([.records[] | select(.name == $host and (.type == "A" or .type == "AAAA" or .type == "CNAME")) |
      {id,name,type,ttl,content}] == [$expected])
  ' <<<"$DNS_AFTER" >/dev/null; then
    DNS_READY=true
    break
  fi
  sleep 5
done
test "$DNS_READY" = true
```

A failed or exhausted check blocks installation. Verify all three hosting.de authorities and both public resolvers before continuing:

```bash
for resolver in ns1.hosting.de ns2.hosting.de ns3.hosting.de; do
  for type in A AAAA CNAME; do
    dig @"$resolver" "$KC_HOST" "$type" +norecurse +noall +comments +answer
  done
done
for resolver in 1.1.1.1 8.8.8.8; do
  for type in A AAAA CNAME; do
    dig @"$resolver" "$KC_HOST" "$type" +noall +comments +answer
  done
done
```

Require `NOERROR`, authoritative `aa` on all three authority replies, exactly the target A address, and no AAAA or CNAME answers. Public answers must match too; cached source answers require waiting for their TTL, not another write. After convergence, update only this hostname's retained address:

```bash
KC_HOST="$KC_HOST" INGRESS_IPV4="$INGRESS_IPV4" yq -i \
  '.operations.dns[strenv(KC_HOST)].address = strenv(INGRESS_IPV4)' "$VALUES"
```

Create the target CR with explicitly selected **new** intent before controller execution. Do not copy the source CR or its stopped settings. Follow [Select initial runtime intent before controller execution](README.md#select-initial-runtime-intent-before-controller-execution), choosing `INITIAL_RUNNING=true INITIAL_REPLICAS=1`; its native `create` rejects an occupied CR. Keep the selected target's static ingress disabled, maintenance true and schedules suspended as recorded above, then run its Helm install command.

Continue after Helm installation:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json > "$INSTALL_DIR/recovery-result.json"
jq -e --arg snapshot "$EXPECTED_SNAPSHOT" '
  .metadata.generation as $g | .status.observedGeneration == $g and
  any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g) and
  .status.operation.snapshot.id == $snapshot
' "$INSTALL_DIR/recovery-result.json"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json > "$INSTALL_DIR/target-pvc.json"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get deployments,statefulsets,pods
```

Compare source and target PVC UIDs and backing PVs; they must be independent. Check the operation's repository and snapshot identity. A different snapshot is failed recovery even if the target reports Ready: keep it isolated. Reconstruction retains native Keycloak session behavior without forced logout or a new revocation cutoff. Authentication and authorization changes after the selected backup may be lost; security-incident recovery requires reconciliation of affected access before activation.

#### 5. Accept under restricted access

The operator confirms source isolation through the chosen source or infrastructure controls before enabling the target's administrator-restricted route. Target Ready does not establish that isolation:

```bash
yq -i '.operations.deployments[strenv(DEPLOYMENT)].ingressEnabled = true' "$VALUES"
helm upgrade "$RELEASE" "$CHART" --kube-context "$KUBE_CONTEXT" -n "$NS" \
  --server-side=false --reset-values -f "$VALUES" --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout 10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
curl --fail --silent --show-error --retry 10 --retry-all-errors --retry-delay 2 \
  --retry-max-time 60 --max-time 10 "$KC_URL/realms/master/.well-known/openid-configuration" \
  -o "$INSTALL_DIR/restored-discovery.json"
jq -e --arg issuer "$KC_URL/realms/master" '.issuer == $issuer' "$INSTALL_DIR/restored-discovery.json"
```

The HTTPS probe allows the ingress controller to apply the new route after application reconciliation. It still requires trusted TLS and HTTP success; persistent failure blocks acceptance.

Require current-generation Ready, trusted TLS and unchanged issuer. From the allowed address, log in with the retained administrator in a fresh browser session. From an independent ordinary address, verify ordinary login and administration denial. Check restored realm/client/user IDs and agreed login behavior including MFA/OIDC/PKCE where configured. Check ClusterIP-only service exposure, no alternate Ingress/NodePort path and denied direct Pod/Service access from the independent client. Additional forged-forwarding and bypass probes belong to [maintainer qualification](DESIGN.md#replacement-migration-harness).

Inspect outbound isolation using native resources:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" get networkpolicy -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get service/keycloak -o json | jq -e '.spec.type == "ClusterIP"'
kubectl --context "$KUBE_CONTEXT" get ingress --all-namespaces -o wide
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods -l app.kubernetes.io/name=keycloak -o wide
```

Check the Keycloak egress rules: only its own database on 5432, peers on 7800/57800 and cluster DNS on TCP/UDP 53 may be allowed. Check every other policy that selects these Pods; any broader egress grant blocks acceptance until its owner removes it. Use a known reachable production SMTP/LDAP/custom-listener endpoint from the installation's dependency inventory for an enforced-denial probe; choose its actual host/port once:

```bash
export EFFECT_HOST=smtp.example.net EFFECT_PORT=587
KC_POD=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods \
  -l app.kubernetes.io/name=keycloak -o jsonpath='{.items[0].metadata.name}')
if kubectl --context "$KUBE_CONTEXT" -n "$NS" exec "$KC_POD" -c keycloak -- \
  /bin/bash -c 'timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2"' bash "$EFFECT_HOST" "$EFFECT_PORT"; then
  printf 'Outbound isolation failed; do not activate\n' >&2
  exit 1
fi
```

Confirm that the failure is timeout/denial, not absent shell tooling or failed DNS, and that this endpoint is reachable from the authorized independent client. Repeat for each distinct production effect path. No configured external effects means an empty dependency inventory, not permission to invent a test endpoint. This stock network-isolated profile does not support enabling SMTP/federation/custom outbound integrations: such a change requires a separately supported, scoped policy and qualification, not deletion of isolation at activation.

Create an authorized disposable user in a restored realm, reopen its details to verify a new write/read, then remove it. Produce a new complete point from the recovered application:

```bash
JOB="keycloak-recovered-$(date -u +%Y%m%d%H%M%S)"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create job "$JOB" --from=cronjob/keycloak-backup
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "job/$JOB" --for=condition=complete --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs "job/$JOB" -c backup > "$INSTALL_DIR/recovered-backup-result.json"
jq -e --arg previous "$EXPECTED_SNAPSHOT" \
  '(.snapshotID | test("^[a-f0-9]{64}$")) and .snapshotID != $previous' \
  "$INSTALL_DIR/recovered-backup-result.json"
```

Check the receipt for successful readback and target application/PVC identities distinct from the source. The target is now accepted under restricted access, with ordinary access closed and scheduled backups suspended. In a composed installation, pause here until the coordinator has accepted the dependent services; keep outbound isolation and source retirement enforced.

Record acceptance only after all checks above pass. Capture the target's public identities and then retain the observation using native JSON/YAML tools:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json > "$INSTALL_DIR/accepted-application.json"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json > "$INSTALL_DIR/accepted-pvc.json"
```

```bash
# Record accepted target (no source API access).
TARGET_OBSERVATION=$(jq -cn \
  --slurpfile application "$INSTALL_DIR/accepted-application.json" \
  --slurpfile pvcs "$INSTALL_DIR/accepted-pvc.json" '
  {application:($application[0] | {apiVersion,kind,name:.metadata.name,uid:.metadata.uid}),
   volumes:[$pvcs[0].items[] | {claim:.metadata.name,claimUID:.metadata.uid,volume:.spec.volumeName}]}')
STARTED_AT=$(yq -er '.operations.recovery.handoffs[strenv(INSTANCE)].startedAt' "$VALUES")
export TARGET_OBSERVED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
RECOVERY_SECONDS=$(jq -nr --arg start "$STARTED_AT" --arg end "$TARGET_OBSERVED_AT" \
  '($end | fromdateiso8601) - ($start | fromdateiso8601)')
TARGET_OBSERVATION="$TARGET_OBSERVATION" RECOVERY_SECONDS="$RECOVERY_SECONDS" yq -i '
  .deployments[strenv(DEPLOYMENT)].observed = env(TARGET_OBSERVATION) |
  .operations.recovery.handoffs[strenv(INSTANCE)].target = {
    "deployment":strenv(DEPLOYMENT),"state":"accepted","observedAt":strenv(TARGET_OBSERVED_AT),
    "recoverySeconds":env(RECOVERY_SECONDS),"acceptance":{
      "restrictedAccess":true,"outboundIsolation":true,"writeRead":true,"backupReadback":true}}
' "$VALUES"
```

The target package version remains at the deployment's canonical `package` reference. These booleans record performed acceptance checks, not instructions to execute them. Retain the updated inventory independently before pausing or deleting receipts.

#### 6. Open service

After standalone acceptance or the coordinator's activation decision, open ordinary access and schedules. Keep stock outbound isolation; no production egress policy is removed by this step.

For source-loss recovery whose exclusion was still unresolved during restricted acceptance, independently confirm it now. Only after actual confirmation, export its UTC time as `SOURCE_ISOLATED_AT` and retain it before opening ordinary access:

```bash
# Record independently confirmed isolation, not a request or inference.
if [ "$(yq -r '.operations.recovery.handoffs[strenv(INSTANCE)].retirementMethod' "$VALUES")" = independent-isolation ] &&
   [ "$(yq -r '.operations.recovery.handoffs[strenv(INSTANCE)].retiredAt // ""' "$VALUES")" = "" ]; then
  : "${SOURCE_ISOLATED_AT:?Activation requires independently confirmed source isolation}"
  yq -i '.operations.recovery.handoffs[strenv(INSTANCE)].retiredAt = strenv(SOURCE_ISOLATED_AT)' "$VALUES"
fi
yq -e '.operations.recovery.handoffs[strenv(INSTANCE)].retiredAt != null' "$VALUES" >/dev/null
```

```bash
yq -i '
  .operations.deployments[strenv(DEPLOYMENT)].maintenance = false |
  .operations.deployments[strenv(DEPLOYMENT)].backupSuspend = false
' "$VALUES"
helm upgrade "$RELEASE" "$CHART" --kube-context "$KUBE_CONTEXT" -n "$NS" \
  --server-side=false --reset-values -f "$VALUES" --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout 10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
```

Verify current-generation Ready and normal client access. Only then change the accepted observation to active, retaining its selected point, acceptance results and native identities:

```bash
# Record confirmed activation.
yq -e '.operations.recovery.handoffs[strenv(INSTANCE)].target.deployment == strenv(DEPLOYMENT)' "$VALUES" >/dev/null
STARTED_AT=$(yq -er '.operations.recovery.handoffs[strenv(INSTANCE)].startedAt' "$VALUES")
export TARGET_OBSERVED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
RECOVERY_SECONDS=$(jq -nr --arg start "$STARTED_AT" --arg end "$TARGET_OBSERVED_AT" \
  '($end | fromdateiso8601) - ($start | fromdateiso8601)')
RECOVERY_SECONDS="$RECOVERY_SECONDS" yq -i '
  .operations.recovery.handoffs[strenv(INSTANCE)].target.state = "active" |
  .operations.recovery.handoffs[strenv(INSTANCE)].target.observedAt = strenv(TARGET_OBSERVED_AT) |
  .operations.recovery.handoffs[strenv(INSTANCE)].target.recoverySeconds = env(RECOVERY_SECONDS)
  | .operations.recovery.handoffs[strenv(INSTANCE)].target.acceptance.ordinaryAccess = true
' "$VALUES"
```

Retain the inventory and protected target inputs independently. JSON/API output files are disposable working files, not a permanent execution diary. Keep the source stopped until retention or destruction is authorized. A recorded observation is not proof of present authority; resumption still inspects live target state and independent source exclusion.

#### Interrupted cutover and a returning source

These are operator observations and actions for an actual interrupted cutover or returning source, not additional package qualification cases. They do not replace the operator's infrastructure/dependency isolation measures or make the target responsible for proving predecessor exclusion.

After any lost acknowledgement, do not infer which generation is active from DNS or a local receipt. Re-enter each reachable deployment's approved selector and inspect the live CR UID, `spec.running`, replica intent, ingress, component Pods and native Jobs; compare its recorded API and PVC/PV identities. Inspect authoritative DNS and actual allowed/denied HTTPS paths. Keep the old source stopped and its controller at zero. Enter `TARGET_DIR` and wait for its selector to load at the next prompt.

If the shell was lost, select the already recorded target deployment, not a new placement. Derive its directory from the retained installation record:

```bash
set -euo pipefail
export WORK_DIR="${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation"
export VALUES="$WORK_DIR/installation.yaml"
export TARGET_INSTANCE=keycloak
# Read retained handoff (no source API or receipt files).
HANDOFF=$(yq -o=json -I=0 '.operations.recovery.handoffs[strenv(TARGET_INSTANCE)]' "$VALUES")
export TARGET_DEPLOYMENT=$(jq -er '.intendedTarget' <<<"$HANDOFF")
SOURCE_DEPLOYMENT=$(jq -er '.source' <<<"$HANDOFF")
SOURCE_BINDING=$(yq -o=json "$VALUES" | jq -ce --arg id "$SOURCE_DEPLOYMENT" --argjson handoff "$HANDOFF" '
  if $handoff.disposedSource then $handoff.disposedSource
  else .deployments[$id] as $source | .clusters[$source.cluster] as $cluster |
    {cluster:$source.cluster,namespace:$source.namespace,package:$source.package,
     context:$cluster.kubeconfig.context,api:$cluster.observed.api.endpoint,observed:$source.observed}
  end')
SOURCE_CLUSTER=$(jq -er '.cluster' <<<"$SOURCE_BINDING")
SOURCE_NAMESPACE=$(jq -er '.namespace' <<<"$SOURCE_BINDING")
SOURCE_CONTEXT=$(jq -r '.context // ""' <<<"$SOURCE_BINDING")
SOURCE_API=$(jq -r '.api // ""' <<<"$SOURCE_BINDING")
SOURCE_CR_UID=$(jq -r '.observed.application.uid // ""' <<<"$SOURCE_BINDING")
RECOVERY_STARTED_AT=$(jq -er '.startedAt' <<<"$HANDOFF")
POINT=$(jq -er '.point' <<<"$HANDOFF")
EXPECTED_SNAPSHOT=$(POINT="$POINT" yq -er '.operations.recovery.points[strenv(TARGET_INSTANCE)][strenv(POINT)].snapshot' "$VALUES")
jq '.observed.volumes' <<<"$SOURCE_BINDING"
printf 'Retained handoff: %s\n' "$HANDOFF"
TARGET_REGISTERED=$(yq -r '.deployments[strenv(TARGET_DEPLOYMENT)] != null' "$VALUES")
if [ "$TARGET_REGISTERED" = true ]; then
  TARGET_CR_UID=$(yq -r '.deployments[strenv(TARGET_DEPLOYMENT)].observed.application.uid // ""' "$VALUES")
  TARGET_CLUSTER=$(yq -er '.deployments[strenv(TARGET_DEPLOYMENT)].cluster' "$VALUES")
  TARGET_PACKAGE=$(yq -er '.deployments[strenv(TARGET_DEPLOYMENT)].package' "$VALUES")
  TARGET_PACKAGE_VERSION=$(TARGET_PACKAGE="$TARGET_PACKAGE" yq -er '.packages[strenv(TARGET_PACKAGE)].version' "$VALUES")
  yq '.deployments[strenv(TARGET_DEPLOYMENT)].observed.volumes' "$VALUES"
  TARGET_DIR="$WORK_DIR/clusters/$TARGET_CLUSTER/applications/$TARGET_INSTANCE"
  if [ "$TARGET_DEPLOYMENT" != "$TARGET_INSTANCE" ]; then
    TARGET_DIR="$TARGET_DIR/deployments/$TARGET_DEPLOYMENT"
  fi
  cd "$TARGET_DIR"
else
  printf 'No registered target: %s is only an intended key; do not run target commands.\n' "$TARGET_DEPLOYMENT"
fi
```

With a registered target, wait for the next prompt before continuing. This procedure retains its approved placement at selection time, before runtime creation or acceptance; read it back rather than selecting it again. The model also permits an unregistered prospective key, but that alone supplies no placement or activation acknowledgement: do not run target commands until an approved placement is recorded. This readback requires neither the source API nor disposable receipts. Recover source access only if a returning source is reachable, through its approved cluster selector and existing protected-input binding as described below. An encrypted ExecCredential JSON is authentication input, not a kubeconfig. Missing source observations on the source-loss branch are not permission to guess identities or start the source; a disposed historical binding does not imply usable live access.

From the selected target, inspect the native release and live authority before any new state-changing command:

```bash
test "$INSTALL_DIR" = "$TARGET_DIR"
helm status "$RELEASE" --kube-context "$KUBE_CONTEXT" -n "$NS" -o json |
  jq '{revision:.version,status:.info.status}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get deployments,statefulsets,pods,jobs,ingresses -o wide
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json |
  jq '.items[] | {name:.metadata.name,uid:.metadata.uid,volume:.spec.volumeName}'
if [ -n "$TARGET_CR_UID" ]; then
  test "$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o jsonpath='{.metadata.uid}')" = "$TARGET_CR_UID"
fi
```

If target production writes/effects cannot be excluded, treat it as potentially authoritative, keep the source retired and withdraw only the selected target's ingress while resolving state:

```bash
test "$INSTALL_DIR" = "$TARGET_DIR"
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"ingress":{"enabled":false}}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete ingress/keycloak --timeout=5m
```

Resolve actual state with the responsible operator before reopening either generation. No DNS reversal, automatic fallback or restore replay resolves ambiguous writes.

When inspection establishes the recorded target UID and independent volume, current-generation Ready, the selected reconstruction point and enforced source retirement, that target remains authoritative. If its route is still restricted, resume [Open service](#6-open-service) with the same recorded package. If ordinary access is already enabled, verify actual ordinary HTTPS/application use and its backup schedule instead of replaying reconstruction or reverting to the source. A `pending-*`/failed Helm release is not a committed activation acknowledgement: keep its route withdrawn, retain the native release/CR/Job diagnostics and use the independent-target retry procedure when safe completion cannot be established. Do not edit Helm release Secrets or clear native execution markers.

Only for a still-registered, reachable returning source, activate or recover its approved cluster access through [Use supplied cluster access](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#use-supplied-cluster-access) and [Retrieve protected inputs](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#retrieve-protected-inputs), using its retained access mode. Then resolve the real kubeconfig from that activated source cluster scope, not from the retrieved authentication payload:

```bash
# Resolve approved source access; historical disposal is not live access.
jq -e 'has("disposedSource") | not' <<<"$HANDOFF" >/dev/null
test -n "$SOURCE_CONTEXT"
SOURCE_KUBECONFIG=$(direnv exec "$WORK_DIR/clusters/$SOURCE_CLUSTER" \
  bash -c 'printf "%s\n" "${KUBECONFIG:?Cluster access must be activated}"')
test -n "$SOURCE_KUBECONFIG"
```

Keep the recorded `SOURCE_CONTEXT` explicit in every source command. Public-profile access continues to use its encrypted ExecCredential through the existing exec binding; supplied-kubeconfig access keeps its existing kubeconfig mode. Neither path recreates a plaintext bootstrap kubeconfig. A removed source's historical context/API support comparison only, not access reconstruction or recreation.

A reachable returning v1alpha2 source is re-retired through its recorded context, without starting its controller or database first:

```bash
test "$(kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" config view --minify -o jsonpath='{.clusters[0].cluster.server}')" = "$SOURCE_API"
test "$(kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" -n "$SOURCE_NAMESPACE" get keycloakapplication/keycloak -o jsonpath='{.metadata.uid}')" = "$SOURCE_CR_UID"
kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" -n "$SOURCE_NAMESPACE" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":false,"ingress":{"enabled":false},"backup":{"suspend":true}}}'
kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" -n "$SOURCE_NAMESPACE" get pods,jobs,ingresses
```

Check the source's retained whole-stop intent and actual component/worker termination; a stop request alone is not confirmation. If any source execution or effect is observed, the operator isolates its production dependency credentials/access through the approved infrastructure/dependency interfaces and stops target activation until authority is resolved. For an older source, do not restart its controller: repeat the recorded controller-then-database retirement commands and keep all restart automation excluded. If source access is unavailable, the operator uses independent isolation measures rather than treating these Kubernetes commands or target status as proof of exclusion.

#### Failure and bounded return to the source

On failed or ambiguous native work, keep the target isolated and retain diagnostics. Correct inputs and repeat on another independent empty target; do not replay the failed target. See [troubleshooting](README.md#troubleshooting-and-operations).

Return to the source only if its state remains untouched and the target produced no consequential production writes or external effects. Otherwise establish authoritative state and reconcile it; DNS reversal or Helm rollback cannot merge writes.

For an authorized return, with the target still selected:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":false,"ingress":{"enabled":false},"backup":{"suspend":true}}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Stopped --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete ingress/keycloak --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs
```

Confirm target stop, no unresolved work and withdrawal of its production effects before starting the source.

Restore the source's complete retained service configuration before returning, including its version assertion, access settings and any legacy `tls.managed`/`tls.acmeServer` choices. The saved object predates target-input cleanup, so an old chart retains its external-certificate or staging selection rather than reverting to defaults:

```bash
SOURCE_SERVICE_CONFIGURATION="$SOURCE_SERVICE_CONFIGURATION" SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i \
  '.services[strenv(SOURCE_INSTANCE)] = env(SOURCE_SERVICE_CONFIGURATION)' "$VALUES"
```

Explicitly enter the retained source deployment directory, not the example default deployment:

```bash
cd "$SOURCE_DIR"
```

Wait for the next shell prompt. Require the retained selector and independent cluster access; no chart acquisition is needed to return a v1alpha2 source:

```bash
test "$DEPLOYMENT" = "$SOURCE_DEPLOYMENT"
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale deployment/keycloak-controller --replicas=1
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status deployment/keycloak-controller --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak --type=merge \
  -p "$(jq -nc --arg cidr "$ADMIN_CIDR" '{spec:{running:true,application:{replicas:1},ingress:{enabled:true,maintenance:true,administratorSourceRanges:[$cidr]},backup:{suspend:true}}}')"
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
```

For an authorized pre-v1alpha2 source return, use this branch **instead of** the running-intent block above:

```bash
test "$DEPLOYMENT" = "$SOURCE_DEPLOYMENT"
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale statefulset/keycloak-db --replicas=1
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status statefulset/keycloak-db --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak --type=merge \
  -p "$(jq -nc --arg cidr "$ADMIN_CIDR" '{spec:{application:{replicas:1},ingress:{enabled:true,maintenance:true,administratorSourceRanges:[$cidr]},backup:{suspend:true}}}')"
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale deployment/keycloak-controller --replicas=1
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
```

An incompatible source CRD remains on its original cluster.

Return the hostname to the source ingress address if different. Verify trusted TLS, current-generation Ready and useful behavior under restriction before reopening access and schedules. A lost source without independent access is not a fallback.

After that restricted acceptance and authorization to reopen the source, explicitly restore the source's original access and backup settings captured before withdrawal. An unchanged Helm reapplication does not undo these direct CR edits:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p "$SOURCE_STATIC_RETURN"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json |
  jq -e --argjson expected "$SOURCE_STATIC_RETURN" \
    '.spec.ingress == $expected.spec.ingress and .spec.backup == $expected.spec.backup'
```

Runtime intent remains the explicit start selected above. The retained source configuration and the direct temporary edits now have separate, explicit return paths; neither Helm reapplication nor Helm rollback substitutes for them.
