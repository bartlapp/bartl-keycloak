# Keycloak recovery and replacement

Use this runbook to recover after source loss, replace a reachable deployment or upgrade the package. All three use a verified backup and an independent target. For an ordinary restart on retained storage, [resume the existing deployment](README.md#resume-an-existing-deployment). After a lost cutover acknowledgement, start at [Interrupted cutover](#interrupted-cutover-and-a-returning-source); do not register a new target.

## Before starting

Meet the [README prerequisites](README.md#prerequisites). Have the independently retained `installation.yaml`, exact destination artifacts, protected database and repository inputs, backup history and encryption key, and administrator access to the recovered realm. Prepare independent access through the target's approved cluster `.envrc`. If the file needs rebuilding, use [Base's context reconstruction](https://github.com/bartlapp/base-k3s/blob/main/README.md#reconstruct-direnv-context-files).

Use one workstation Bash session. Wait for a new prompt after each directory change so direnv loads the selected context. Use the actual retained directories and keys in place of the ACME example.

```bash
set -euo pipefail
umask 077
```

## Recover or replace a deployment

The package restores the latest matching complete point and runs supported native migration. Use the agreed interruption, data-loss and acceptance limits. For planned replacement, prepare capacity, the target artifacts, protected inputs and usable backup history before interrupting service.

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

Keep the destination chart and its pinned runtime and worker images independently obtainable. [Release records](https://github.com/bartlapp/bartl-keycloak/releases) distinguish the declared profile above from qualification with exact artifacts.

The source and target share `VALUES`, logical instance and hostname, not namespaces, PVCs, database passwords or deployment intent. A separate namespace on the same host does not protect against host or provider loss.

| Starting condition      | What to do with the source                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Reachable               | Select the source, drain Keycloak, capture final writes with PostgreSQL still running, then stop all source execution. |
| Lost or already retired | Use independently retained inputs and a verified point. Do not contact the source; keep any returning source isolated. |

Under [service authority and promotion](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#service-authority-and-promotion), the operator confirms source exclusion before production cutover. DNS and unreachability do not establish exclusion. A reachable source requires Kubernetes administrative control, ordinary users denied workload and CR mutation, and reconcilers, GitOps pipelines and scripts paused where they could undo the stop. Where the source is lost, use independent infrastructure or dependency controls.

For secondary recovery, verify the point in that repository and use its URL, credentials, encryption key and full **destination** snapshot ID, including after `restic copy`. Lookup or integrity errors stop startup.

### Recover onto fresh storage

#### 1. Retain source inputs and choose the target

Choose exactly one source branch below, then continue at **Choose the target**.

**Reachable source.** Enter its actual [deployment directory](README.md#resume-an-existing-deployment). For the ordinary example:

```bash
cd "${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation/clusters/cluster-1/applications/keycloak"
```

For a nested replacement, use `applications/<instance>/deployments/<deployment>`. At the next prompt, direnv selects the source. Use its recorded chart to render connections; do not change the source package version.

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

Keep the source context, live identity and service settings in this shell before changing target inputs. The return procedure needs these values:

```bash
SOURCE_DEPLOYMENT=$DEPLOYMENT
SOURCE_INSTANCE=$INSTANCE
SOURCE_DIR=$INSTALL_DIR
SOURCE_CONTEXT=$KUBE_CONTEXT
SOURCE_KUBECONFIG=$KUBECONFIG
SOURCE_NAMESPACE=$NS
SOURCE_API=$(kubectl --context "$KUBE_CONTEXT" config view --minify -o jsonpath='{.clusters[0].cluster.server}')
SOURCE_CR_UID=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o jsonpath='{.metadata.uid}')
SOURCE_SERVICE_CONFIGURATION=$(SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -o=json \
  '.services[strenv(SOURCE_INSTANCE)]' "$VALUES")
SOURCE_STATIC_RETURN=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json |
  jq -c '{spec:{ingress:.spec.ingress,backup:.spec.backup}}')
```

**Lost or already retired source.** Skip the reachable-source commands. Select the retained installation and source deployment key without contacting the source. Point `SOURCE_DIR` at the recovered database and repository inputs; no source context file or backup receipt is needed for reconstruction. For the ordinary example:

```bash
export WORK_DIR="${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation"
export VALUES="$WORK_DIR/installation.yaml"
SOURCE_DEPLOYMENT=keycloak
SOURCE_DIR="$WORK_DIR/clusters/cluster-1/applications/keycloak"
SOURCE_INSTANCE=$(SOURCE_DEPLOYMENT="$SOURCE_DEPLOYMENT" yq -er '.deployments[strenv(SOURCE_DEPLOYMENT)].instance' "$VALUES")
SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -e '.services[strenv(SOURCE_INSTANCE)] != null' "$VALUES" >/dev/null
```

Keep retained source PVC/PV identities where available. To return to the source you need its approved context and independent cluster access; credentials for reconstruction alone are not enough.

**Choose the target.** Use an unused deployment key and an empty namespace on the prepared cluster. Do not reuse a slot still under retention. Select the latest stable chart once, or set `TARGET_CHART_ARCHIVE` to a verified qualification archive. Keep the recorded target version on resumption and leave the source package entry unchanged.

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

The target context is approved, but leave the current directory unchanged for final source capture and retirement.

Namespaces share the CRD. A shared cluster is suitable only if the CRD is compatible with every remaining controller. Run this comparison only with the reachable source's supplied cluster context loaded. The server-normalized dry run includes Kubernetes defaults without changing the CRD:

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

An identical spec supports these package/controller versions. If it differs, require an explicit compatibility assessment or use a new cluster. Do not change the shared schema in cutover.

Select the administrator's actual source CIDR. The restricted route must preserve that address and deny login and administration to ordinary clients, with no direct-service, NodePort or alternate-ingress bypass.

```bash
export ADMIN_CIDR=203.0.113.10/32  # Replace with the authorized administrator's actual source CIDR.
SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i '.services[strenv(SOURCE_INSTANCE)].ingress.administratorSourceRanges = [strenv(ADMIN_CIDR)]' "$VALUES"
```

Before startup, enforced NetworkPolicy must allow Keycloak to reach only its own PostgreSQL, Keycloak peers and cluster DNS. Additional selecting policies can reopen production effects such as SMTP, LDAP/federation or remote listeners. Do not grant that access during acceptance. Inspect the policies before startup and run the [denial probes](#5-accept-under-restricted-access) after startup. Extensions needing additional network or persistent state require a supported inventory and procedure before you continue.

#### 2. Capture final writes and retire a reachable source

If the source is lost or already retired, skip to [Prepare independent target access](#3-prepare-independent-target-access-storage-and-credentials). Otherwise exclude concurrent Helm and manual backup operations. Keep the source selected, suspend scheduling, withdraw ingress and set only Keycloak to zero replicas:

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

Require graceful drain, current-generation `Quiescent=True`, no Keycloak process or unresolved native Job, and denied public login including established connections. Keep `spec.running: true` and PostgreSQL ready for capture. Resolve uncertain Jobs rather than force-deleting Pods.

```bash
FINAL="keycloak-final-$(date -u +%Y%m%d%H%M%S)"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create job "$FINAL" --from=cronjob/keycloak-backup
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "job/$FINAL" --for=condition=complete --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs "job/$FINAL" -c backup > "$SOURCE_DIR/backup-result.json"
jq -e '.snapshotID | test("^[a-f0-9]{64}$")' "$SOURCE_DIR/backup-result.json"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json > "$SOURCE_DIR/source-pvc.json"
```

After verifying final capture and Job completion, stop the whole source and then its controller:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Stopped --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,ingresses
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale deployment/keycloak-controller --replicas=0
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete pod \
  -l app.kubernetes.io/name=keycloak-controller --timeout=5m
```

Confirm no source component or worker remains. Preserve source PVCs and keep restart automation disabled.

#### 3. Prepare independent target access, storage and credentials

Select the latest verified matching snapshot by its full ID. For final primary capture, read and check the receipt; without it, read the independently retained selection:

```bash
if [ -f "$SOURCE_DIR/backup-result.json" ]; then
  jq -e --arg instance "$SOURCE_INSTANCE" --arg installation "$(yq -er '.installation' "$VALUES")" \
    '.instance == $instance and .installation == $installation' "$SOURCE_DIR/backup-result.json" >/dev/null
  if [ -n "${SOURCE_CR_UID:-}" ]; then
    test "$(jq -er '.applicationUID' "$SOURCE_DIR/backup-result.json")" = "$SOURCE_CR_UID"
  fi
  EXPECTED_SNAPSHOT=$(jq -er '.snapshotID | select(test("^[a-f0-9]{64}$"))' "$SOURCE_DIR/backup-result.json")
else
  EXPECTED_SNAPSHOT=$(SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -er '.operations.recovery.points[strenv(SOURCE_INSTANCE)].selected.snapshot' "$VALUES")
fi
```

For a secondary, set `EXPECTED_SNAPSHOT` to the verified ID in that repository. Update the destination and explicit credential bindings after selecting the target directory, before rendering connections.

Retain the selected snapshot against the target deployment before discarding receipts. This is a reconstruction input that survives source disposal, not evidence of acceptance or retirement:

```bash
SOURCE_INSTANCE="$SOURCE_INSTANCE" TARGET_DEPLOYMENT="$TARGET_DEPLOYMENT" EXPECTED_SNAPSHOT="$EXPECTED_SNAPSHOT" yq -i '
  .operations.recovery.points[strenv(SOURCE_INSTANCE)].selected = {
    "deployment":strenv(TARGET_DEPLOYMENT),"snapshot":strenv(EXPECTED_SNAPSHOT)}
' "$VALUES"
```

If the installation uses the optional service-version assertion, retain its source value and update it for the selected target package:

```bash
SOURCE_SERVICE_RELEASE=$(SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -r '.services[strenv(SOURCE_INSTANCE)].release // ""' "$VALUES")
if [ -n "$SOURCE_SERVICE_RELEASE" ]; then
  SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i '.services[strenv(SOURCE_INSTANCE)].release = strenv(TARGET_PACKAGE_VERSION)' "$VALUES"
fi
```

Enter the prepared target **deployment** directory, keeping the same `VALUES`:

```bash
cd "$TARGET_DIR"
```

At the next prompt, direnv selects target access, placement and the acquired `CHART`. Confirm the target keeps the source's logical instance before changing the repository:

```bash
test "$INSTANCE" = "$SOURCE_INSTANCE"
```

For secondary recovery, update the destination and any explicit reader/writer Secret references in `installation.yaml`. Follow [Select an external repository](README.md#select-an-external-repository) or [Select a composed Restic repository](README.md#select-a-composed-restic-repository), not both. Complete any composed-provider handoff and return to this target shell. Rebind access to the selected repository; a repository change does not clear earlier explicit Secret names.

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

For secondary recovery, verify the request in `connections.yaml` and the effective repository binding in `installation.yaml` before creating Secrets.

Before the target controller runs, inspect all policies selecting Keycloak. NetworkPolicy allows the union of matching grants; only the package's policy may grant Keycloak egress. A supplied cluster must enforce NetworkPolicy, provide CoreDNS with the `kube-system` namespace and `k8s-app=kube-dns` label, and prevent host-network or admission-mutation bypass. Stop if these conditions are absent.

Use a different source/target cluster-namespace tuple and empty target storage. Do not copy PVC annotations, CR status or database-binding metadata. Prepare non-secret database metadata:

```bash
mkdir -p "$INSTALL_DIR/credentials/database" "$INSTALL_DIR/credentials/database-admin"
cp "$SOURCE_DIR/credentials/database/username" "$INSTALL_DIR/credentials/database/username"
cp "$SOURCE_DIR/credentials/database/database" "$INSTALL_DIR/credentials/database/database"
printf postgres > "$INSTALL_DIR/credentials/database-admin/username"
```

Follow [Retain deployment passwords](README.md#retain-deployment-passwords) with the target `DEPLOYMENT` and `INSTALL_DIR`, for `database` and `database-admin` only. Complete independent custody and retrieval before creating Secrets. On resumption reuse those acquired target credentials. For operation without `pass`, use the same section's standalone branch with only those roles. Do not inject a new bootstrap password; recovery preserves the actual administrator credentials and provider-created OIDC client secrets.

Supply the selected repository's inputs in `INSTALL_DIR/repository/` through [Supply repository credentials](README.md#supply-repository-credentials). Reuse retained source repository inputs only if the repository survives unchanged. For a secondary, use its own inputs. The controller does not need realm administrator access; retain it separately for browser acceptance.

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

With the target namespace and connections ready, follow [Prepare TLS](README.md#prepare-tls) using its `KUBE_CONTEXT`, `NS`, `KC_HOST` and `TLS_SECRET`. Return when the Secret exists. The connection declaration supplies the binding even with ingress disabled.

Keep both sets of protected inputs independently available through acceptance and the rollback or retention decision. Recovery neither rotates the repository encryption key nor authorizes deleting old credentials or retained client secrets.

#### 4. Route DNS, install and inspect reconstruction

This sequence verifies production DNS before target installation, moving the hostname if the address changes. Confirm source isolation before using that route. The [application contract](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#service-recovery-and-activation) does not require proof of predecessor exclusion for reconstruction on a genuinely isolated target. This runbook does not provide a separate isolated-install sequence when production DNS or source isolation is unresolved.

Discover the target ingress address:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$INGRESS_NAMESPACE" get service traefik -o wide
INGRESS_IPV4=$(kubectl --context "$KUBE_CONTEXT" -n "$INGRESS_NAMESPACE" get service traefik \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
printf '%s -> %s\n' "$KC_HOST" "$INGRESS_IPV4"
```

Point the production hostname at the target ingress if the address changed. The certificate is already prepared, and application ingress stays disabled until the restricted acceptance step.

For hosting.de, use Base's [Change a service address](https://github.com/bartlapp/base-k3s/blob/main/README.md#change-a-service-address), with the separate operator credential rather than certificate-runtime `HOSTINGDE_API_KEY`. Read the retained source assignment before entering that procedure:

```bash
set -euo pipefail
DNS_HOST="$KC_HOST"
DNS_IPV4="$INGRESS_IPV4"
DNS_SOURCE_IPV4=$(KC_HOST="$KC_HOST" yq -er '.operations.dns[strenv(KC_HOST)].address' "$VALUES")
```

An absent or ambiguous retained source address blocks the change; a live DNS answer does not establish ownership. Complete the linked inspection, exact A-record update and authoritative, public and client-route checks. Preserve the record ID and TTL; multiple records, AAAA or CNAME at the hostname fail the check. For another provider, use its native interface with the same limits. On this production route, do not install while the change or verification is pending or failed. Once verified, update only this hostname's retained address:

```bash
KC_HOST="$KC_HOST" INGRESS_IPV4="$INGRESS_IPV4" yq -i \
  '.operations.dns[strenv(KC_HOST)].address = strenv(INGRESS_IPV4)' "$VALUES"
```

Create the target CR before controller execution using [Select initial runtime intent before controller execution](README.md#select-initial-runtime-intent-before-controller-execution). Set `INITIAL_RUNNING=true INITIAL_REPLICAS=1`; do not copy source intent. Keep target ingress disabled, maintenance enabled and scheduled backups suspended. Run the linked Helm install, then return here without doing the README's bootstrap login.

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

Verify independent PVC UIDs and backing PVs against retained source identities where available. Check both the repository and snapshot in the operation record. Keep the target isolated if it reports another point, even when Ready.

Recovery restores the selected point's authentication and authorization state without forcing logout or advancing revocation cutoffs. Later revocations, password changes, account disablements and permission changes may be lost. In security-incident recovery, reconcile affected identities and access before activation.

#### 5. Accept under restricted access

Confirm source isolation still holds before enabling the administrator-restricted route. Target Ready does not prove it:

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

Require current-generation Ready, trusted TLS and unchanged issuer. The retries allow time for Traefik to apply the route; persistent failure blocks acceptance.

From the allowed address, log in with the retained administrator in a fresh browser session. From an independent ordinary address, verify denied login and administration. Check retained realm/client/user IDs and agreed login behavior, including MFA, OIDC or PKCE where configured. Require ClusterIP-only exposure, no alternate ingress or NodePort path, and denied direct access to Pods and Services from the independent client. Additional bypass checks belong to [maintainer qualification](DESIGN.md#replacement-migration-harness).

Inspect outbound isolation using native resources:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" get networkpolicy -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get service/keycloak -o json | jq -e '.spec.type == "ClusterIP"'
kubectl --context "$KUBE_CONTEXT" get ingress --all-namespaces -o wide
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods -l app.kubernetes.io/name=keycloak -o wide
```

Check Keycloak egress grants: only its PostgreSQL on 5432, peers on 7800/57800 and cluster DNS on TCP/UDP 53. Inspect every selecting policy; any broader grant blocks acceptance until its owner removes it. For the denial probe, select a known reachable production SMTP, LDAP or listener endpoint from the dependency inventory:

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

Verify the failure is timeout or denial, not missing tooling or failed DNS. Check that the independent authorized client can reach the same endpoint. Repeat for each production effect path; use no invented endpoints if the inventory is empty. This profile does not support SMTP, federation or custom outbound integrations. Supporting those requires a separately scoped policy and qualification, not removal of isolation at activation.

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

Verify receipt readback and target application/PVC identities distinct from the source. Keep the selected snapshot, target placement and package bindings, and protected-input references independently available. Acceptance here leaves ordinary access closed and schedules suspended. A composed installation pauses until the coordinator accepts dependent services; preserve outbound isolation and source retirement.

#### 6. Open service

Open ordinary access and schedules after standalone acceptance or the coordinator's activation decision. Keep outbound isolation. Reconfirm source exclusion through the approved infrastructure or dependency controls and, where reachable, actual source stop. If exclusion or service authority is unknown, stop. A local flag, DNS answer or target status is not proof.

```bash
yq -i '
  .operations.deployments[strenv(DEPLOYMENT)].maintenance = false |
  .operations.deployments[strenv(DEPLOYMENT)].backupSuspend = false
' "$VALUES"
helm upgrade "$RELEASE" "$CHART" --kube-context "$KUBE_CONTEXT" -n "$NS" \
  --server-side=false --reset-values -f "$VALUES" --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout 10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
```

Verify current-generation Ready, ordinary client access and the restored schedule. Keep the source stopped until authorized retention or disposal. Live state, not the disposable JSON/API output files, establishes which deployment is active.

#### Interrupted cutover and a returning source

After a lost acknowledgement, keep the old source stopped and its controller at zero. Inspect each reachable deployment through its approved context: live CR UID, running and replica intent, ingress, Pods, native Jobs and PVC/PV bindings. Check authoritative DNS and actual allowed and denied HTTPS paths; neither DNS nor a local receipt identifies the authoritative deployment.

If you lost the shell, select the existing target key and derive its directory from `installation.yaml`. Do not register another placement:

```bash
set -euo pipefail
export WORK_DIR="${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation"
export VALUES="$WORK_DIR/installation.yaml"
export TARGET_DEPLOYMENT=keycloak-recovery
export TARGET_INSTANCE=$(yq -er '.deployments[strenv(TARGET_DEPLOYMENT)].instance' "$VALUES")
TARGET_CLUSTER=$(yq -er '.deployments[strenv(TARGET_DEPLOYMENT)].cluster' "$VALUES")
EXPECTED_SNAPSHOT=$(yq -er '.operations.recovery.points[strenv(TARGET_INSTANCE)].selected.snapshot' "$VALUES")
test "$(yq -er '.operations.recovery.points[strenv(TARGET_INSTANCE)].selected.deployment' "$VALUES")" = "$TARGET_DEPLOYMENT"
TARGET_PACKAGE=$(yq -er '.deployments[strenv(TARGET_DEPLOYMENT)].package' "$VALUES")
TARGET_PACKAGE_VERSION=$(TARGET_PACKAGE="$TARGET_PACKAGE" yq -er '.packages[strenv(TARGET_PACKAGE)].version' "$VALUES")
TARGET_DIR="$WORK_DIR/clusters/$TARGET_CLUSTER/applications/$TARGET_INSTANCE"
if [ "$TARGET_DEPLOYMENT" != "$TARGET_INSTANCE" ]; then
  TARGET_DIR="$TARGET_DIR/deployments/$TARGET_DEPLOYMENT"
fi
cd "$TARGET_DIR"
```

At the next prompt, direnv loads the approved target. Read its package, resource and Secret bindings from the record, then inspect live state before mutation. Source API access and old receipts are not needed for this inspection:

```bash
test "$INSTALL_DIR" = "$TARGET_DIR"
helm status "$RELEASE" --kube-context "$KUBE_CONTEXT" -n "$NS" -o json |
  jq '{revision:.version,status:.info.status}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get deployments,statefulsets,pods,jobs,ingresses -o wide
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json |
  jq '.items[] | {name:.metadata.name,uid:.metadata.uid,volume:.spec.volumeName}'
if [ -f "$INSTALL_DIR/recovery-result.json" ]; then
  test "$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o jsonpath='{.metadata.uid}')" = \
    "$(jq -er '.metadata.uid' "$INSTALL_DIR/recovery-result.json")"
fi
```

If the target may have accepted production writes or produced external effects, treat it as potentially authoritative. Keep the source retired and withdraw only the selected target's ingress while resolving authority:

```bash
test "$INSTALL_DIR" = "$TARGET_DIR"
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"ingress":{"enabled":false}}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete ingress/keycloak --timeout=5m
```

Resolve authority with the responsible operator before reopening either deployment. DNS reversal, automatic fallback and restore replay cannot reconcile ambiguous writes.

Require native evidence of the target identity, owned independent storage, current-generation Ready, the selected recovery point and continued source exclusion. If point or authority remains unclear, keep both deployments isolated. If the authoritative target is still restricted, return to [Open service](#6-open-service) with the recorded package. If already open, verify ordinary HTTPS use and the backup schedule without replaying recovery.

A `pending-*` or failed Helm release does not acknowledge activation. Keep its route withdrawn and retain release, CR and Job diagnostics. If safe completion cannot be established, follow [independent-target retry](#failure-and-bounded-return-to-the-source). Do not edit Helm release Secrets or clear native execution markers.

For a reachable returning source still registered in the installation, set `SOURCE_DEPLOYMENT` to its retained key. Restore approved access in the recorded mode: [public profile](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#optional-pass-backed-public-profiles) or [supplied kubeconfig](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#use-supplied-cluster-access). [Retrieve required protected inputs](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#retrieve-protected-inputs) as specified by that mode. Read the actual kubeconfig from the activated cluster scope, not the authentication payload:

```bash
# Resolve only the registered source's approved bindings, then inspect its API.
SOURCE_CLUSTER=$(yq -er '.deployments[strenv(SOURCE_DEPLOYMENT)].cluster' "$VALUES")
SOURCE_INSTANCE=$(yq -er '.deployments[strenv(SOURCE_DEPLOYMENT)].instance' "$VALUES")
SOURCE_NAMESPACE=$(yq -er '.deployments[strenv(SOURCE_DEPLOYMENT)].namespace' "$VALUES")
SOURCE_CONTEXT=$(SOURCE_CLUSTER="$SOURCE_CLUSTER" yq -er '.clusters[strenv(SOURCE_CLUSTER)].kubeconfig.context' "$VALUES")
SOURCE_API=$(SOURCE_CLUSTER="$SOURCE_CLUSTER" yq -er '.clusters[strenv(SOURCE_CLUSTER)].observed.api.endpoint' "$VALUES")
SOURCE_KUBECONFIG=$(direnv exec "$WORK_DIR/clusters/$SOURCE_CLUSTER" \
  bash -c 'printf "%s\n" "${KUBECONFIG:?Cluster access must be activated}"')
test -n "$SOURCE_KUBECONFIG"
SOURCE_CR_UID=$(kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" -n "$SOURCE_NAMESPACE" \
  get keycloakapplication/keycloak -o json | jq -er \
  --arg instance "$SOURCE_INSTANCE" --arg installation "$(yq -er '.installation' "$VALUES")" \
  'select(.spec.identity == {instance:$instance,installation:$installation}) | .metadata.uid')
```

Use an explicit `SOURCE_CONTEXT` and check the API and CR identity before mutation. Keep the existing public-profile ExecCredential or supplied-kubeconfig binding; do not recreate a plaintext bootstrap kubeconfig. If the binding is absent or native identity is unclear, stop and resolve access and authority rather than inferring them from DNS.

Re-retire a reachable returning source through its recorded context, without starting its controller or database:

```bash
test "$(kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" config view --minify -o jsonpath='{.clusters[0].cluster.server}')" = "$SOURCE_API"
test "$(kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" -n "$SOURCE_NAMESPACE" get keycloakapplication/keycloak -o jsonpath='{.metadata.uid}')" = "$SOURCE_CR_UID"
kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" -n "$SOURCE_NAMESPACE" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":false,"ingress":{"enabled":false},"backup":{"suspend":true}}}'
kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$SOURCE_CONTEXT" -n "$SOURCE_NAMESPACE" get pods,jobs,ingresses
```

Verify persisted stop intent and actual component and worker termination. If source execution or effects are observed, isolate its production dependencies and withhold activation until authority is resolved. Without source access, use independent isolation controls.

#### Failure and bounded return to the source

If native work failed or its outcome is ambiguous, keep the target isolated, [retain diagnostics](README.md#troubleshooting-and-operations), correct inputs and retry on another independent empty target. Do not replay the failed target.

Return to the source only with authorization, untouched source state and no consequential production writes or external effects on the target. Otherwise establish authority and reconcile the state; DNS reversal and Helm rollback cannot merge writes.

For an authorized return, keep the target selected and stop it first:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":false,"ingress":{"enabled":false},"backup":{"suspend":true}}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Stopped --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait --for=delete ingress/keycloak --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs
```

Confirm target stop, no unresolved work and withdrawal of its production effects before starting the source.

Restore the source's retained service configuration, including its version assertion and access settings:

```bash
SOURCE_SERVICE_CONFIGURATION="$SOURCE_SERVICE_CONFIGURATION" SOURCE_INSTANCE="$SOURCE_INSTANCE" yq -i \
  '.services[strenv(SOURCE_INSTANCE)] = env(SOURCE_SERVICE_CONFIGURATION)' "$VALUES"
```

Enter the retained source deployment directory:

```bash
cd "$SOURCE_DIR"
```

Wait for the next shell prompt. Require the retained context file and independent cluster access:

```bash
test "$DEPLOYMENT" = "$SOURCE_DEPLOYMENT"
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale deployment/keycloak-controller --replicas=1
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status deployment/keycloak-controller --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak --type=merge \
  -p "$(jq -nc --arg cidr "$ADMIN_CIDR" '{spec:{running:true,application:{replicas:1},ingress:{enabled:true,maintenance:true,administratorSourceRanges:[$cidr]},backup:{suspend:true}}}')"
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
```

Return the hostname to the source ingress address if different. Verify trusted TLS, current-generation Ready and useful behavior under restriction before reopening access and schedules. A lost source without independent access is not a fallback.

After restricted acceptance and authorization to reopen, restore the original access and backup settings captured before withdrawal. Unchanged Helm values do not undo direct CR edits:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p "$SOURCE_STATIC_RETURN"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json |
  jq -e --argjson expected "$SOURCE_STATIC_RETURN" \
    '.spec.ingress == $expected.spec.ingress and .spec.backup == $expected.spec.backup'
```

Runtime intent remains the explicit start selected above.
