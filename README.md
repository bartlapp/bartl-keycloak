# Bartlized Keycloak

Keycloak over HTTPS with its own PostgreSQL database. The package initializes empty state, reconstructs from a configured backup and performs supported native migrations.

This procedure requires `keycloak.bartl.sh/v1alpha2` and a chart that consumes a supplied TLS Secret. Resolve the latest stable chart once and retain its exact version for operation and resumption. The acquisition checks below reject an incompatible interface. [Release records](https://github.com/bartlapp/bartl-keycloak/releases) identify version-specific qualification and limits.

- [Prerequisites](#prerequisites)
- [Install a new deployment](#install-a-new-deployment)
- [Resume and operate an existing deployment](#resume-an-existing-deployment)
- [Enable backups and trigger one now](#enable-backups-and-trigger-one-now)
- [Recover or replace a deployment](RECOVERY.md)
- [Troubleshooting](#troubleshooting-and-operations)
- [Remove a deployment](#removal)
- [Input reference](#helm-inputs-and-connections)

## Prerequisites

Use workstation Bash with the [operator tools](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#check-the-workstation). Run the commands on the workstation unless a step names another location.

Start with a cluster prepared through the [K3s base installation](https://github.com/bartlapp/base-k3s/blob/main/README.md), or prepare [supplied access to a compatible cluster](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#use-supplied-cluster-access).

The supplied cluster must provide a default persistent StorageClass, Traefik with its Middleware CRD, preserved client source addresses and enforced NetworkPolicy. Prepare the configured Kubernetes TLS Secret before installation, through separate certificate issuance or a supplied certificate and key as described below. Supplied certificates do not require cert-manager. Ensure capacity for the configured database volume, an equally sized capture volume and application/worker resources before installation. Recovery also requires the [target isolation prerequisites](RECOVERY.md#3-prepare-independent-target-access-storage-and-credentials).

For backup, supply a compatible HTTPS Restic repository and its protected inputs.

## Select cluster access

Use the installation and cluster selected during prerequisite preparation:

```bash
cd "${WORK_DIR:?Select the installation first}/clusters/${CLUSTER_ID:?Select the cluster first}"
```

Continue at the next prompt so direnv loads the selected cluster access, then check it:

```bash
kubectl --context "$KUBE_CONTEXT" get nodes
```

## Install a new deployment

For a new instance in a new namespace, [select cluster access](#select-cluster-access), then follow this path. For an existing instance, [resume](#resume-an-existing-deployment) or [recover](#recover-or-replace-a-deployment) instead.

```bash
set -euo pipefail
umask 077
```

### Obtain the release

Acquire the latest stable chart, or supply a verified qualification candidate through `CHART_ARCHIVE`. Keep the resolved version for this installation.

```bash
mkdir -p "$WORK_DIR/packages"
CHART_STAGE=$(mktemp -d "$WORK_DIR/packages/.keycloak.XXXXXX")
if [ -n "${CHART_ARCHIVE:-}" ]; then
  tar -xzf "$CHART_ARCHIVE" -C "$CHART_STAGE"
else
  helm pull oci://ghcr.io/bartlapp/bartl-keycloak --untar --untardir "$CHART_STAGE"
fi
helm show chart "$CHART_STAGE/bartl-keycloak" |
  yq -e '.annotations."keycloak.bartl.sh/supported-api" == "keycloak.bartl.sh/v1alpha2"' >/dev/null
jq -e '.definitions.service.properties |
  type == "object" and (has("tls") | not)' \
  "$CHART_STAGE/bartl-keycloak/interface.schema.json" >/dev/null
export PACKAGE_VERSION
PACKAGE_VERSION=$(helm show chart "$CHART_STAGE/bartl-keycloak" | yq -er '.version')
```

After choosing the package key below, move the chart into its version-specific cache.

### Configure the installation

Choose unused deployment and instance keys and a new namespace. Reuse a package key only when its recorded chart and version match the acquired artifact; otherwise choose an unused package key. `INSTANCE` identifies the logical Keycloak service; `DEPLOYMENT` identifies this placement. The supported Helm release name is `keycloak`, one per namespace.

The block records the choices and enters the deployment directory before direnv reloads. A different deployment key uses a nested replacement directory.

```bash
{
export DEPLOYMENT=keycloak
export INSTANCE=keycloak
export NS=keycloak-blue
export RELEASE=keycloak
export PACKAGE=keycloak

yq -e '.deployments[strenv(DEPLOYMENT)] == null' "$VALUES" >/dev/null
yq -e '.services[strenv(INSTANCE)] == null' "$VALUES" >/dev/null
yq -e '.packages[strenv(PACKAGE)] == null or
  (.packages[strenv(PACKAGE)].version == strenv(PACKAGE_VERSION) and
   .packages[strenv(PACKAGE)].chart == "oci://ghcr.io/bartlapp/bartl-keycloak")' "$VALUES" >/dev/null
yq -i '
  .deployments[strenv(DEPLOYMENT)] = {
    "instance": strenv(INSTANCE), "cluster": strenv(CLUSTER_ID),
    "namespace": strenv(NS), "release": strenv(RELEASE), "package": strenv(PACKAGE)
  } |
  .services[strenv(INSTANCE)] = {} |
  .packages[strenv(PACKAGE)] = (.packages[strenv(PACKAGE)] // {
    "version": strenv(PACKAGE_VERSION), "chart": "oci://ghcr.io/bartlapp/bartl-keycloak"
  })
' "$VALUES"
DEPLOYMENT_DIR="$WORK_DIR/clusters/$CLUSTER_ID/applications/$INSTANCE"
if [ "$DEPLOYMENT" = "$INSTANCE" ]; then
  CLUSTER_ENV=../../.envrc
else
  DEPLOYMENT_DIR="$DEPLOYMENT_DIR/deployments/$DEPLOYMENT"
  CLUSTER_ENV=../../../../.envrc
fi
mkdir -p "$DEPLOYMENT_DIR" "$WORK_DIR/packages/$PACKAGE"
(
  set -o noclobber
  printf 'source_env %s\nload_deployment "%s"\n' "$CLUSTER_ENV" "$DEPLOYMENT" > "$DEPLOYMENT_DIR/.envrc"
)
if [ ! -d "$WORK_DIR/packages/$PACKAGE/$PACKAGE_VERSION" ]; then
  mv "$CHART_STAGE/bartl-keycloak" "$WORK_DIR/packages/$PACKAGE/$PACKAGE_VERSION"
fi
rm -r "$CHART_STAGE"
direnv allow "$DEPLOYMENT_DIR"
cd "$DEPLOYMENT_DIR"
}
```

Wait for the next shell prompt: direnv loads the deployment, including `INSTALL_DIR` and the normalized chart root `CHART`.

Set hostname, storage, ingress TLS Secret or backup schedule/time-zone overrides under the newly created `services.<instance>` entry; see the [input reference](#helm-inputs-and-connections). Select backup later through either [external backup inputs](#external-backup-inputs) branch. The default hostname is `login.<dns.root>`. Derive the hostname and credential names from the selected chart:

```bash
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/connections.yaml"
KC_URL=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.url' "$INSTALL_DIR/connections.yaml")
KC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/connections.yaml")
INGRESS_NAMESPACE=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.controllerNamespace' "$INSTALL_DIR/connections.yaml")
```

Supply credentials under `INSTALL_DIR` at the paths below; `installation.yaml` is the values file. Test certificates using a private or staging CA need isolated trust supplied to every test client; never disable TLS verification or change ordinary workstation trust.

### Prepare DNS

Inspect the selected ingress Service and use its public IPv4. If the environment supplies an address independently, use that authoritative address instead.

```bash
kubectl --context "$KUBE_CONTEXT" -n "$INGRESS_NAMESPACE" get service traefik -o wide
INGRESS_IPV4=$(kubectl --context "$KUBE_CONTEXT" -n "$INGRESS_NAMESPACE" get service traefik \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
printf '%s -> %s\n' "$KC_HOST" "$INGRESS_IPV4"
```

Point `KC_HOST` to `INGRESS_IPV4` at the authorized DNS provider. Reuse a matching record and resolve any conflicting AAAA record. This application route is independent of DNS-01 certificate issuance.

For hosting.de, set `DNS_HOST="$KC_HOST"` and `DNS_IPV4="$INGRESS_IPV4"` in this shell and follow Base's [initial service-DNS procedure](https://github.com/bartlapp/base-k3s/blob/main/README.md#prepare-service-dns), including publication verification. Reuse the authorized zone and separate operator credential; return here to the provider-independent authoritative check and source-binding retention below. The following deSEC blocks apply only when deSEC is selected.

For deSEC, supply `DESEC_TOKEN` and select the zone. Inspect its current records:

```bash
export DNS_ZONE
DNS_ZONE=${DNS_ZONE:-$(yq -er '.providers[.dns.provider].scope.zone // .dns.root' "$VALUES")}
: "${DESEC_TOKEN:?Supply the authorized DNS token in the environment}"
DNS_API="https://desec.io/api/v1/domains/$DNS_ZONE"
DNS_SUBNAME=${KC_HOST%."$DNS_ZONE"}
test "$DNS_SUBNAME.$DNS_ZONE" = "$KC_HOST"
printf 'header = "Authorization: Token %s"\n' "$DESEC_TOKEN" |
  curl --config - --fail --silent --show-error "$DNS_API/"
printf 'header = "Authorization: Token %s"\n' "$DESEC_TOKEN" |
  curl --config - --fail --silent --show-error "$DNS_API/rrsets/" | jq .
```

For an absent, authorized A record only, create it with the zone's minimum TTL:

```bash
DNS_TTL=$(printf 'header = "Authorization: Token %s"\n' "$DESEC_TOKEN" |
  curl --config - --fail --silent --show-error "$DNS_API/" | jq -er '.minimum_ttl')
printf 'header = "Authorization: Token %s"\n' "$DESEC_TOKEN" |
  curl --config - --fail --silent --show-error --request POST "$DNS_API/rrsets/" \
    --json "$(jq -nc --arg subname "$DNS_SUBNAME" --arg ip "$INGRESS_IPV4" \
      --argjson ttl "$DNS_TTL" '{subname: $subname, type: "A", ttl: $ttl, records: [$ip]}')"
for resolver in ns1.desec.io ns2.desec.org; do
  dig @"$resolver" "$KC_HOST" A +norecurse +noall +comments +answer
done
```

Verify the A address and TTL directly at every authority before retaining the source assignment. The block rejects absent, multiple, aliased, wrong-address or non-authoritative answers and disagreement between authorities; it preserves provider and ownership fields.

```bash
dig "$KC_HOST" A +trace
dig @1.1.1.1 +short "$KC_HOST" A
dig @8.8.8.8 +short "$KC_HOST" A
```

```bash
(
  set -euo pipefail
  export KC_HOST INGRESS_IPV4
  DNS_ZONE=${DNS_ZONE:-$(yq -er '.providers[.dns.provider].scope.zone // .dns.root' "$VALUES")}
  AUTHORITIES=$(dig +short "$DNS_ZONE" NS)
  test -n "$AUTHORITIES"
  DNS_TTL=
  for authority in $AUTHORITIES; do
    answer=$(dig @"$authority" "$KC_HOST" A +norecurse +noall +comments +answer)
    observed=$(printf '%s\n' "$answer" | awk -v host="$KC_HOST" -v ip="$INGRESS_IPV4" '
      BEGIN { sub(/\.$/, "", host); host = tolower(host) "." }
      /^;; ->>HEADER<<-/ { if ($0 ~ /status: NOERROR,/) success = 1 }
      /^;; flags:/ { if ($0 ~ /[ ;]aa[ ;]/) authoritative = 1 }
      /^;/ || NF == 0 { next }
      {
        count++
        if (NF != 5 || tolower($1) != host || $3 != "IN" || $4 != "A" ||
            $5 != ip || $2 !~ /^[0-9]+$/ || $2 < 1) invalid = 1
        ttl = $2
      }
      END {
        if (!success || !authoritative || count != 1 || invalid) exit 1
        print ttl
      }')
    if [ -z "$DNS_TTL" ]; then DNS_TTL=$observed
    else test "$DNS_TTL" = "$observed"; fi
  done
  export DNS_TTL
  yq -i '.operations.dns[strenv(KC_HOST)].type = "A" |
    .operations.dns[strenv(KC_HOST)].address = strenv(INGRESS_IPV4) |
    .operations.dns[strenv(KC_HOST)].ttl = env(DNS_TTL)' "$VALUES"
)
```

Recovery uses this verified source binding for its DNS ownership check. On failure, inspect the record and authorities before continuing.

### Prepare the installation files

For a new instance, prepare deterministic names separately from passwords. Do not regenerate credentials after partial creation. Supplied credentials keep their actual values.

```bash
mkdir -p "$INSTALL_DIR/credentials/database" "$INSTALL_DIR/credentials/database-admin" \
  "$INSTALL_DIR/credentials/bootstrap"
(
  set -o noclobber
  printf keycloak > "$INSTALL_DIR/credentials/database/username"
  printf keycloak > "$INSTALL_DIR/credentials/database/database"
  printf postgres > "$INSTALL_DIR/credentials/database-admin/username"
  printf admin > "$INSTALL_DIR/credentials/bootstrap/username"
)
```

#### Retain deployment passwords

The complete new-deployment password set is `database`, `database-admin` and `bootstrap`. Recovery uses only `database` and `database-admin`; the recovered realm retains its administrator and OIDC client secrets. Usernames and database names are deterministic or supplied metadata, not random secrets.

For pass-backed operation, select one role at a time; repeat this block and its handoff for every required role before creating Kubernetes Secrets. Resolve its retained binding by deployment owner and working-file destination. For a new binding, choose an unused short input ID when prompted; input IDs need not contain the deployment name. The initial pass path below is a suggestion, not a resumption lookup:

```bash
set +x
set -euo pipefail
CREDENTIAL_ROLE=database
case "$CREDENTIAL_ROLE" in database|database-admin|bootstrap) ;; *) exit 1 ;; esac
INPUT_OWNER_KIND=deployment
INPUT_OWNER_ID="$DEPLOYMENT"
INPUT_PURPOSE="Keycloak $CREDENTIAL_ROLE password"
INPUT_FILE="$INSTALL_DIR/credentials/$CREDENTIAL_ROLE/password"
INPUT_IDS=$(yq -o=json '.' "$VALUES" | jq -cer \
  --arg owner "$DEPLOYMENT" --arg file "${INPUT_FILE#"$WORK_DIR"/}" '
  [.protectedInputs // {} | to_entries[] |
   select(.value.owner == {kind:"deployment",id:$owner} and
          .value.destination.file == $file) | .key] |
  if length > 1 then error("Ambiguous protected-input binding") else . end')
INPUT_ID=$(printf '%s' "$INPUT_IDS" | jq -r '.[0] // ""')
if [ -z "$INPUT_ID" ]; then
  read -r -p 'New protected-input ID (maximum 63 characters): ' INPUT_ID
fi
[[ "$INPUT_ID" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] && test "${#INPUT_ID}" -le 63 || exit 1
INPUT_ENTRY=$(INPUT="$INPUT_ID" yq -r '.protectedInputs[strenv(INPUT)].credential.passEntry // ""' "$VALUES")
if [ -z "$INPUT_ENTRY" ]; then
  INPUT_ENTRY="deployments/$DEPLOYMENT/keycloak/$CREDENTIAL_ROLE-password"
fi
SECRET_FORMAT=hex
```

With these six `INPUT_*` variables already selected, follow [Retain a protected input](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#retain-a-protected-input), skipping its generic selection prompts. Validate and retain the binding before generating or importing. For a genuinely new password run its [Generate a genuinely new secret](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#generate-a-genuinely-new-secret) block. For an existing supplied password file, use [Import an existing protected file](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#import-an-existing-protected-file) instead. If custody already exists, never regenerate: retrieve the retained value.

After exact encrypted readback, [retrieve the selected protected input](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#retrieve-protected-inputs) with `REQUIRED_INPUTS=("$INPUT_ID")` and `INPUT="$INPUT_ID"`. This creates or verifies `INPUT_FILE` as a runtime copy. Return here, select the next required role, and repeat. Keep every encrypted entry and binding independently available before continuing.

For standalone operation without `pass`, supply independently retained passwords at the same paths, or generate genuinely new ones with native tools below. Set the roles to only `database database-admin` for recovery. Existing password files are never overwritten; retain and verify independently retrievable copies before use:

```bash
set +x
set -euo pipefail
umask 077
for CREDENTIAL_ROLE in database database-admin bootstrap; do
  FILE="$INSTALL_DIR/credentials/$CREDENTIAL_ROLE/password"
  test ! -e "$FILE" && test ! -L "$FILE" || exit 1
  (
    set -o noclobber
    openssl rand -hex 32 | tr -d '\n' > "$FILE"
  )
  test "$(wc -c < "$FILE")" -eq 64
  LC_ALL=C grep -Eq '^[0-9a-f]{64}$' "$FILE"
done
```

Kubernetes Secrets and these protected working files are runtime copies, not independent custody. On interruption, retrieve retained passwords rather than generating replacements. Keep bootstrap administrator access independently until a working replacement administrator is retained and verified. For password rotation, retain a separately bound new credential first, use the native PostgreSQL or Keycloak rotation procedure, verify access, then deliberately update runtime copies and bindings; do not overwrite or delete the acquired previous credential before the rollback and retention decision.

#### External backup inputs

Without a repository or resolved binding, backup is disabled. If none is selected, continue at [Install and inspect](#install-and-inspect).

For backup, supply a per-instance initialized HTTPS Restic repository meeting the [backup boundary](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#portable-recovery-artifact-and-storage-boundary). For a fresh instance it must contain no Keycloak history matching this installation and instance. An untagged synthetic endpoint-verification point does not match. Existing matching application history belongs in recovery, with independently retained operator access.

Choose one repository source below. Backup-service provisioning is separate; never combine a direct URL with a composed endpoint binding.

##### Select an external repository

Supply the repository URL:

```bash
export REPOSITORY='rest:https://backup.example.net/keycloak/'
yq -i '.services[strenv(INSTANCE)].backup.repository = strenv(REPOSITORY)' "$VALUES"
```

##### Select a composed Restic repository

Instead of the direct URL block, select an existing Restic deployment with an admitted dedicated repository. Operate the provider through the version-bound README matching its recorded package version; its [release records](https://github.com/bartlapp/bartl-restic/releases) identify the artifacts. Choose the deployment and repository once; derive the current declaration path from the retained placement, including nested replacement deployments:

```bash
export RESTIC_DEPLOYMENT="${RESTIC_DEPLOYMENT:-restic}"
export REPOSITORY_NAME="${REPOSITORY_NAME:-keycloak}"
RESTIC_INSTANCE=$(yq -er '.deployments[strenv(RESTIC_DEPLOYMENT)].instance' "$VALUES")
RESTIC_CLUSTER=$(yq -er '.deployments[strenv(RESTIC_DEPLOYMENT)].cluster' "$VALUES")
RESTIC_DIR="$WORK_DIR/clusters/$RESTIC_CLUSTER/applications/$RESTIC_INSTANCE"
if [ "$RESTIC_DEPLOYMENT" != "$RESTIC_INSTANCE" ]; then
  RESTIC_DIR="$RESTIC_DIR/deployments/$RESTIC_DEPLOYMENT"
fi
export RESTIC_INSTANCE
RESTIC_CONNECTIONS="$RESTIC_DIR/restic-connections.yaml"
printf 'cd %q\n' "$RESTIC_DIR"
```

Keep this consumer shell open. In a separate direnv-hooked Bash terminal, run the printed `cd` command and wait for the next prompt to load the selected Restic deployment. Follow its [Prepare chart-backed operations](https://github.com/bartlapp/bartl-restic/blob/main/README.md#prepare-chart-backed-operations) procedure in the matching version-bound README. This refreshes the declaration at `RESTIC_CONNECTIONS` without reinstalling Restic. Return to this unchanged consumer shell only after preparation succeeds:

```bash
BACKUP_REPOSITORY=$(yq -er '.backup.providers[strenv(RESTIC_INSTANCE)].repositories[strenv(REPOSITORY_NAME)].repository' "$RESTIC_CONNECTIONS")
export BACKUP_REPOSITORY
yq -i '.services[strenv(INSTANCE)].backup.endpoint = strenv(RESTIC_INSTANCE) |
  .resolved.backup.bindings[strenv(INSTANCE)].endpoint = strenv(RESTIC_INSTANCE) |
  .resolved.backup.bindings[strenv(INSTANCE)].repository = strenv(BACKUP_REPOSITORY)' "$VALUES"
```

Declarations select the destination; they do not create a repository or prove protection. Refresh the matching resolved destination when provider choices change. This preserves existing binding enablement and explicit `readerSecret`/`writerSecret` selections; when changing repositories, deliberately rebind their access and supply the matching scoped credentials.

##### Supply repository credentials

For Bartlized Restic, keep this consumer terminal at this checkpoint. In a separate terminal [resume the selected Restic deployment](https://github.com/bartlapp/bartl-restic/blob/main/README.md#resume-an-existing-deployment), then follow [Connect an application](https://github.com/bartlapp/bartl-restic/blob/main/README.md#connect-an-application) in its matching version-bound README. Select this consumer's `DEPLOYMENT` as `CONSUMER_DEPLOYMENT` and the selected repository as `REPOSITORY`. Return here after its scoped handoff; do not generate replacement credentials or run `restic init`. Compatible external credentials can be supplied directly.

Supply one `repository/` directory under `INSTALL_DIR`, containing:

| File           | Content                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `password`     | The independently retained Restic encryption password                                                                               |
| `username`     | The repository-scoped transport username; with native `rest-server --private-repos`, exactly the repository name (`keycloak` above) |
| `restPassword` | That user's transport password, independent of the encryption password                                                              |
| `ca.crt`       | The repository's private CA certificate, only when needed                                                                           |

Use the same append-only transport credential for backup and recovery. The `backup.readerSecret` and `backup.writerSecret` fields bind operations, not different permission roles; both default to `keycloak-backup`. Explicit Secret bindings remain supported; the procedure creates each distinct named Secret from the same input directory. Compatible external append-only endpoints are supported. Keep destructive maintenance access separate from application credentials. Use native locking, never `--no-lock` or automatic unlock.

Retain history, keys and access outside the covered failure domain. Provider-loss recovery requires independently usable secondary history. Allocate space for a complete native dump plus Restic working data.

When local application state is absent, the package consults the configured repository. Lookup or integrity errors stop startup; they do not authorize fresh initialization. Existing state starts without backup access.

### Install and inspect

Refresh declarations after selecting inputs, then create the namespace and runtime Secrets:

```bash
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/connections.yaml"
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/connections.yaml")
kubectl --context "$KUBE_CONTEXT" create namespace "$NS"
for pair in database:database database-admin:databaseAdmin bootstrap:bootstrapAdmin; do
  directory=${pair%%:*}; role=${pair#*:}
  name=$(ROLE="$role" yq -er '.credentials.bindings[strenv(INSTANCE)][strenv(ROLE)].secretName' "$INSTALL_DIR/connections.yaml")
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$name" \
    --from-file="$INSTALL_DIR/credentials/$directory/"
done
```

With backup configured, create its runtime Secret (one by default):

```bash
for name in $(yq -er '.credentials.bindings[strenv(INSTANCE)] | [.backupReader.secretName, .backupWriter.secretName] | unique | .[]' "$INSTALL_DIR/connections.yaml"); do
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$name" \
    --from-file="$INSTALL_DIR/repository/"
done
```

### Prepare TLS

The namespace now exists. Keep `KUBE_CONTEXT`, `NS` and the rendered `TLS_SECRET` in the workstation shell and set the certificate hostname:

```bash
TLS_HOST="$KC_HOST"
```

For automated issuance, follow [Prepare DNS-01 issuance](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-dns-01-issuance) once per cluster, then [Prepare an application certificate](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-an-application-certificate) with these inputs. It creates a Certificate named `TLS_SECRET` in `NS`, uses ClusterIssuer `letsencrypt-dns01`, and waits for the Secret to be ready before continuing here. Application ingress may remain disabled; no A-record cutover is required for issuance.

Alternatively, supply a certificate chain covering `TLS_HOST` and its private key, without cert-manager:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret tls "$TLS_SECRET" \
  --cert="$INSTALL_DIR/tls/tls.crt" --key="$INSTALL_DIR/tls/tls.key"
```

Both paths supply the same Secret; there is no chart issuance setting. Continue only after it exists. Traefik adopts subsequent Secret updates.

### Select initial runtime intent before controller execution

Fresh installations default to running with one Keycloak replica. Select those choices explicitly here; for an initially stopped installation choose `INITIAL_RUNNING=false`. Install only the candidate CRD before creating the application. If an existing CRD does not serve the candidate's API/storage semantics, use a new target cluster; do not replace a predecessor's CRD or convert its objects.

```bash
export INITIAL_RUNNING=true INITIAL_REPLICAS=1
if kubectl --context "$KUBE_CONTEXT" get crd keycloakapplications.keycloak.bartl.sh -o json > "$INSTALL_DIR/installed-crd.json"; then
  jq -e 'any(.spec.versions[]; .name == "v1alpha2" and .served and .storage)' "$INSTALL_DIR/installed-crd.json"
else
  kubectl --context "$KUBE_CONTEXT" create -f "$CHART/crds/keycloakapplications.yaml"
fi
kubectl --context "$KUBE_CONTEXT" wait crd/keycloakapplications.keycloak.bartl.sh \
  --for=condition=Established --timeout=60s
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --show-only templates/application.yaml |
  yq '.metadata.namespace = strenv(NS) |
    .metadata.annotations."meta.helm.sh/release-name" = strenv(RELEASE) |
    .metadata.annotations."meta.helm.sh/release-namespace" = strenv(NS) |
    .spec.running = (strenv(INITIAL_RUNNING) == "true") |
    .spec.application.replicas = (strenv(INITIAL_REPLICAS) | tonumber)' |
  kubectl --context "$KUBE_CONTEXT" create -f -
```

`kubectl create` rejects an occupied target; never replace it with apply. The static Helm manifest omits both runtime fields, and Helm's ownership metadata permits installing the static release without resetting the selected intent. Check the installed CRD against the target chart and every remaining controller, not merely the version name. A failed API lookup is not evidence of CRD absence: if the `create` fails, resolve that error before proceeding.

Install the chart without rewriting the precreated runtime intent:

```bash
helm install "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" \
  -f "$VALUES" --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout 10m
if [ "$INITIAL_RUNNING" = false ]; then
  kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Stopped --timeout=10m
elif [ "$INITIAL_REPLICAS" = 0 ]; then
  kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Quiescent --timeout=10m
  kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status statefulset/keycloak-db --timeout=10m
else
  kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
fi
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get deployments,statefulsets,pods
```

The package performs initialization, reconstruction and native migration internally. Do not run restore, realm import or migration commands by hand. Helm waits for controller infrastructure. A deliberately stopped initial installation executes no application work; confirm no component/worker Pods, retain inputs and continue at native start when authorized. HTTPS acceptance below applies after enabled positive-replica intent reaches current-generation Ready. For a failed readiness check, inspect:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs deployment/keycloak -c keycloak --tail=80
kubectl --context "$KUBE_CONTEXT" -n "$NS" get events --sort-by=.lastTimestamp
```

### Verify Keycloak

```bash
curl --fail --silent --show-error "$KC_URL/realms/master/.well-known/openid-configuration" \
  -o "$INSTALL_DIR/master-discovery.json"
printf 'Administration: %s/admin/\n' "$KC_URL"
cat "$INSTALL_DIR/credentials/bootstrap/username"; printf '\n'
cat "$INSTALL_DIR/credentials/bootstrap/password"; printf '\n'
```

Sign in through the HTTPS hostname in a fresh browser session with the bootstrap account and verify the administration console. This completes acceptance of an empty instance. For realms, MFA or clients you have configured, verify their agreed login and redirect/token behavior too; the advertised realm and issuer do not create a realm or client.

### Retain operating and recovery inputs

Retain the installation record and protected credentials independently, together with backup history and its encryption key when backup is selected. The record identifies the package used; charts and images remain available from the registry.

Retain administrator access to the backed-up realm, including required MFA recovery material, for browser acceptance and subsequent administration. Initially this may be the bootstrap account; update the retained access when accounts or credentials change. Fresh bootstrap credentials cannot administer restored state.

Administrator access is for browser acceptance, not a controller restore input.

## Resume an existing deployment

Enter the actual deployment directory. For the ordinary example:

```bash
cd "${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation/clusters/cluster-1/applications/keycloak"
```

For a nested replacement, enter its `applications/<instance>/deployments/<deployment>` directory instead. Wait for the next shell prompt: direnv loads cluster access and the recorded deployment/package through its approved deployment context file (`.envrc`). Do not select a deployment by exporting its key.

Continue at the next prompt:

```bash
set -euo pipefail
umask 077
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
```

Context selection is complete. Status inspection, native restart and capture through an installed backup CronJob need no chart download or connection rendering. Continue directly with the selected operation.

### Prepare the recorded chart for Helm operations

Starting condition: the deployment is selected through [Resume an existing deployment](#resume-an-existing-deployment). Use this preparation for deliberate static configuration changes and backup setup, never ordinary stop/start/scale/status, component restart or uninstall.

Acquire the recorded chart only if its cache is absent, then render connections. For a supplied candidate, set `CHART_ARCHIVE` to its checksum-verified retained archive; its version must match the recorded selection. Otherwise pull that recorded version from the registry. The cache becomes visible only after complete extraction:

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
```

Continue with the selected operation.

### Apply changes to a running deployment

This is same-release static configuration, not a package upgrade. [Resume the deployment](#resume-an-existing-deployment), edit only static fields, then [prepare its recorded chart](#prepare-the-recorded-chart-for-helm-operations). The chart omits runtime intent; an intentional stop and selected replica count remain owned by the CR.

```bash
helm upgrade "$RELEASE" "$CHART" --kube-context "$KUBE_CONTEXT" -n "$NS" \
  --server-side=false --reset-values -f "$VALUES" --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout 10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
```

For enabled serving intent, require current-generation Ready and useful behavior. For intentional whole-application stop, require current-generation Stopped instead. Do not wait for Ready on a stopped application. Package changes use [replacement](RECOVERY.md), never in-place upgrade.

Helm patches static changes and removals against its previous manifest; unchanged values do not undo direct CR edits. Restore temporary recovery edits through their explicit return path and exclude concurrent configuration changes during recovery.

### Restart Keycloak

[Resume the deployment](#resume-an-existing-deployment) to select its context, then restart the existing workload without downloading a chart:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout restart deployment/keycloak
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status deployment/keycloak --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
```

Verify a fresh login and existing realms, clients and users. Normal restart uses existing database state without backup access or session reset.

### Restart PostgreSQL independently

With the application enabled and PostgreSQL running:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout restart statefulset/keycloak-db
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status statefulset/keycloak-db --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json > "$INSTALL_DIR/restart-intent.json"
jq -e '.spec.running == true' "$INSTALL_DIR/restart-intent.json"
if jq -e '.spec.application.replicas > 0' "$INSTALL_DIR/restart-intent.json" >/dev/null; then
  kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
else
  kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Quiescent --timeout=10m
  kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods -l app.kubernetes.io/name=keycloak
fi
```

Do not restart Keycloak or the controller as part of this operation. Verify login and retained state after native database reconnection. A rollout restart while stopped only changes the template; it must not create Pods or change `spec.running`.

### Persistently stop and start Keycloak

[Resume the deployment](#resume-an-existing-deployment); no chart or local values changes are needed. Stop the **whole application**, preserving its selected replica count:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Stopped --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get deployments,statefulsets,pods,jobs,cronjobs,ingresses
```

Require current-generation Stopped, no dedicated Keycloak or PostgreSQL Pods, no executing owned Jobs and withdrawn application ingress. The controller stays available. Unconfirmed termination, unavailable observations or unresolved work do not establish stop; do not force-delete Pods to claim it.

Start again without resetting replicas:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":true}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
```

For a positive replica count, wait for current-generation Ready and verify login/retained data. With zero replicas, PostgreSQL starts but Keycloak stays at zero. Running intent does not clear a failed or ambiguous transition.

### Scale only Keycloak

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale keycloakapplication/keycloak --replicas=0
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status deployment/keycloak --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs
```

When `spec.running` remains true, verify zero Keycloak processes and ready PostgreSQL. This is not whole-application Stopped; it permits database capture after native work has drained. Restore a selected count with `kubectl scale keycloakapplication/keycloak --replicas=1`, then wait for Ready and verify login. Scaling while whole-application stopped changes the retained count but cannot start any component. Scaling the generated Deployment is not durable intent.

## Enable backups and trigger one now

[Resume the deployment](#resume-an-existing-deployment) to select its context. PostgreSQL must be running; Keycloak need not be running for capture. With backup already configured, go directly to [Capture a backup](#capture-a-backup); routine capture needs neither chart acquisition nor a Helm update.

### Prepare or reuse backup access

[Prepare the recorded chart](#prepare-the-recorded-chart-for-helm-operations). If no repository is configured, supply [external backup inputs](#external-backup-inputs). Reuse existing repository credentials and Secret references.

Enable backup; this overrides `backup.enabled: false` without changing its schedule or suspension:

```bash
yq -i '.services[strenv(INSTANCE)].backup.enabled = true' "$VALUES"
```

If the runtime backup Secrets do not already exist, create them:

```bash
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/connections.yaml"
for name in $(yq -er '.credentials.bindings[strenv(INSTANCE)] | [.backupReader.secretName, .backupWriter.secretName] | unique | .[]' "$INSTALL_DIR/connections.yaml"); do
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$name" \
    --from-file="$INSTALL_DIR/repository/"
done
```

Retain operator access to the backed-up realm independently for post-recovery acceptance. It is not required by the automatic restore/start procedure. Apply the new backup configuration without changing run or routing intent:

```bash
helm upgrade "$RELEASE" "$CHART" --kube-context "$KUBE_CONTEXT" -n "$NS" \
  --server-side=false --reset-values -f "$VALUES" --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout 10m
```

### Capture a backup

[Resume the deployment](#resume-an-existing-deployment) if it is not already selected. With its backup CronJob installed, run these native commands; do not perform chart preparation:

```bash
JOB="keycloak-backup-$(date -u +%Y%m%d%H%M%S)"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create job "$JOB" --from=cronjob/keycloak-backup
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "job/$JOB" --for=condition=complete --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs "job/$JOB" -c backup \
  | tee "$INSTALL_DIR/backup-result.json"
jq -e '.snapshotID | test("^[a-f0-9]{64}$")' "$INSTALL_DIR/backup-result.json"
```

Check Job success and the final JSON receipt for the installation, application/PVC/execution, database, repository, full snapshot and package/images. Success includes dump validation and readback of that published point.

Defaults are daily `0 2 * * *` in `UTC`. `services.<instance>.backup.suspend: true` stops schedules, not admitted Jobs. `backup.enabled: false` removes the schedule, not admitted work. Whole-application stopped intent prevents capture admission and never wakes the database for backup. Capture with Keycloak at zero requires `spec.running: true`.

Each worker phase has a 25-minute deadline. A Job permits at most one retained publication followed by one fresh capture/publication, with a 55-minute deadline covering both phases and termination. Whole-stop drains already admitted work, so its wait allows 60 minutes; unavailable termination remains unconfirmed. A client timeout does not cancel execution. Inspect failed Jobs and logs before another operation; interrupted publication is not a completed backup. Never unlock until its execution is known to have ended.

Backup failure does not stop a healthy application. A complete capture whose publication failed remains on the dedicated `keycloak-capture` PVC. The next admitted backup first publishes retained complete work, then captures current database state; its successful receipt confirms current capture, not merely an old retry. Capacity derives from `database.size`; include database storage plus temporary capture/Restic workspace in planning. Stop/uninstall preserves both claims. Monitoring, independent replication, retention and destructive maintenance belong to the backup operator.

## Recover or replace a deployment

Follow the [recovery and replacement runbook](RECOVERY.md) for reconstruction on independent storage, replacement and supported replacement upgrades. It includes source retirement, restored-state acceptance, a new backup and bounded return to the source.

Recovery preserves native Keycloak session behavior; it does not force logout or advance realm revocation cutoffs. Authentication and authorization state comes from the selected backup, so later session revocations, password changes, account disablements and permission changes may be lost. For security-incident recovery, reconcile affected identities and access before opening service. Private startup, verified reconstruction and source retirement remain required.

On a shared cluster, every remaining controller must support the installed CRD; otherwise use a new target cluster.

## Troubleshooting and operations

[Resume the deployment](#resume-an-existing-deployment), then inspect the selected target and its current operation:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get deployments,statefulsets,pods,jobs
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs deployment/keycloak-controller --tail=80
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs statefulset/keycloak-db --tail=80
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs deployment/keycloak -c keycloak --tail=80
```

Check `status.operation`, current-generation conditions and Job logs (`-c recovery` or `-c backup`). `status.observedGeneration` means examined, not achieved; the condition must be true for the current `metadata.generation`. `Ready` covers intended running/access, `Stopped` confirms the complete owned application has stopped, and `Quiescent` describes the native-work boundary. Keycloak-only zero replicas must not be reported as whole-application Stopped.

`ObservationUnavailable` reports a management API authorization, transport or availability failure. Already admitted execution retains its running authority; dependent reconciliation waits for access to recover. `Ready=False` means current reconciliation is unconfirmed, not that the running service was withdrawn. Restore that access and check useful service behavior. A confirmed invalid configuration or failed native transition is a different failure boundary, and an unobserved stop remains unconfirmed.

`BackupConfigurationRefused` means backup resources could not be created, updated or removed. `Ready=False` and `Degraded=True` report the unapplied configuration without stopping an otherwise healthy application. Inspect the reported cause and `kubectl --context "$KUBE_CONTEXT" -n "$NS" get cronjob/keycloak-backup -o yaml`; a failed update or removal can leave the previous schedule active. Correct the cause, then verify the actual schedule and current-generation readiness. This is not a backup publication failure: publication status belongs to the backup Job and its receipt. A simultaneous native failure retains its own refusal reason and stop boundary.

A client timeout does not cancel work. Failed transitions remain isolated across restarts; do not clear failed-state markers or roll software back to force progress. Keep diagnostics and verified inputs, then recover on independent empty storage.

For TLS failures check the configured Secret and its certificate hostname, chain and validity; for DNS-01 issuance check the separate cert-manager Certificate and DNS solver events. For maintenance denying an administrator, check the ingress client address, not a wider allowlist. For an unwritable Helm cache, set `HELM_CACHE_HOME="$INSTALL_DIR/helm-cache"`. For image acquisition failures, check the pinned digest and registry access.

## Removal

[Resume the deployment](#resume-an-existing-deployment) and establish the retention decision before removal. Native uninstall needs no chart acquisition or connection rendering.

For permanent retirement, capture the installed placement's cleanup inputs **before** uninstall, even when no local `connections.yaml` exists. Do not render current shared service settings: they may already describe a replacement.

```bash
REMOVAL_APPLICATION=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json)
KC_HOST=$(printf '%s' "$REMOVAL_APPLICATION" | jq -er '.spec.configuration.hostname | strings |
  capture("^https://(?<host>[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)$").host | select(length <= 245)')
TLS_SECRET=$(printf '%s' "$REMOVAL_APPLICATION" | jq -er '.spec.ingress.tlsSecretName | strings | select(length > 0)')
export TLS_HOST="$KC_HOST"
export DNS_HOST="$KC_HOST"
export KUBE_CONTEXT NS TLS_SECRET
```

Keep these shell inputs through finalization and [DNS and infrastructure cleanup](#dns-and-infrastructure-cleanup). If the source is already absent or unavailable, do not restart it or use replacement settings to reconstruct these bindings. Use independently retained verified hostname/TLS bindings and inspect the exact provider assignments through Base's cleanup owners instead; stop if their identity or ownership cannot be established. Unavailable source access does not authorize the live uninstall commands below.

### Stop application work

Set whole-application stop intent and keep the controller available until drainage completes:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch keycloakapplication/keycloak \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Stopped --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs
```

Require current-generation Stopped, no dedicated component Pods and no executing or unresolved native work. Keep finalization machinery available until this is established.

### Uninstall the deployment

After the stop checks and removal authorization:

```bash
helm uninstall "$RELEASE" --kube-context "$KUBE_CONTEXT" -n "$NS" --wait --timeout 10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc,secrets
```

Uninstall retains `keycloak-db`, `keycloak-capture` and the shared CRD. A new CR cannot adopt their prior binding; uninstall is not reinstall. Delete identified data/PVCs or Secrets only under the retention decision, including complete captures awaiting publication. Namespace deletion destroys retained PVCs and Secrets. Do not delete the shared CRD as application cleanup.

### Release a retired slot for reuse

Retaining its data leaves the slot occupied: choose another empty slot or target cluster. Release it only after verified retirement, independent retention of required history/keys/inputs and an explicit decision to destroy that placement's remaining data and remove its installation bindings. Retain the pre-removal installation record with the encrypted custody so old input references remain recoverable. Inspect deployment-owned protected inputs and their consumers; rebind any continuing consumer before release. The block refuses to remove owned inputs with remaining consumers. It removes inventory bindings, not encrypted entries or retained history. Complete [DNS and certificate cleanup](#dns-and-infrastructure-cleanup) while its retained deployment context and namespace still exist, before the deletion block below. Inspect every namespace resource; do not delete a namespace containing unrelated work.

For the documented `local-path`/Delete storage profile, after uninstall:

```bash
{
yq -o=json '.' "$VALUES" | jq -e --arg deployment "$DEPLOYMENT" '
  [.protectedInputs // {} | .[] |
   select(.owner == {kind:"deployment",id:$deployment}) |
   select((.consumers // [] | length) > 0)] | length == 0' >/dev/null
kubectl --context "$KUBE_CONTEXT" -n "$NS" get all,ingress,networkpolicy,pvc,secrets
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json > "$INSTALL_DIR/retired-pvc.json"
kubectl --context "$KUBE_CONTEXT" delete namespace "$NS" --wait=true --timeout=10m
for pv in $(jq -r '.items[].spec.volumeName' "$INSTALL_DIR/retired-pvc.json"); do
  kubectl --context "$KUBE_CONTEXT" wait "pv/$pv" --for=delete --timeout=10m
done
rm "$INSTALL_DIR/.envrc"
yq -i '
  del(.protectedInputs[] | select(.owner.kind == "deployment" and .owner.id == strenv(DEPLOYMENT))) |
  del(.protectedInputs[].consumers[] | select(.kind == "deployment" and .id == strenv(DEPLOYMENT))) |
  del(.protectedInputs[].consumers | select(length == 0)) |
  del(.operations.recovery.points[][] | select(.deployment == strenv(DEPLOYMENT))) |
  del(.operations.deployments[strenv(DEPLOYMENT)], .deployments[strenv(DEPLOYMENT)])
' "$VALUES"
cd "$WORK_DIR/clusters/$CLUSTER_ID"
}
```

The next prompt clears retired deployment context. Keep encrypted inputs, the pre-removal installation record and receipts according to retention; package entries and the logical service remain unchanged for other placements. Other storage reclaim policies require their storage owner's disposition before reuse. Creation still uses native `create` and rejects any occupied namespace or CR; this procedure never overwrites a slot merely because its color is next.

### DNS and infrastructure cleanup

For permanent retirement, use the installed-placement inputs captured before uninstall above, or independently retained verified bindings for an already absent source. Missing inputs block cleanup; do not reconstruct them from current shared service settings or live DNS that may now point to a replacement.

Before namespace deletion, follow Base's [application certificate removal](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#remove-application-certificate). Keep cert-manager, issuer, webhook and keys available until its challenge-cleanup checks pass. Retain a certificate/Secret still used by a replacement. For the selected `KC_HOST`, follow [Remove unused service DNS assignments](https://github.com/bartlapp/base-k3s/blob/main/README.md#remove-unused-service-dns-assignments); keep a name moved to a replacement, and remove only inspected exclusively owned provider values with provider and authoritative/public absence verified.

Application removal leaves the cluster and its charges intact. For authorized cluster disposal, follow [Base's removal procedure](https://github.com/bartlapp/base-k3s/blob/main/README.md#remove-the-selected-cluster). Keep shared infrastructure and external backup repositories.

## Helm inputs and connections

The complete static package interface is [interface.schema.json](chart/interface.schema.json), with static defaults in [the chart helpers](chart/templates/_helpers.tpl). Omission restores static defaults/derivation, maps merge by key, lists replace, and explicit false remains effective. Unknown fields under the selected service fail; unrelated services and resource metadata remain untouched. Runtime `spec.running` (creation default true) and `spec.application.replicas` (creation default 1) belong only to the v1alpha2 CR, never Helm values.

| Input under `services.<instance>`                               | Default or purpose                                                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `hostname`, `realm`                                             | `login.<dns.root>`; installation ID for advertised realm/issuer, not automatic realm creation                |
| `release`                                                       | Optional assertion that the service uses the selected chart version                                          |
| `database.size`                                                 | `5Gi` on default storage class                                                                               |
| `database.secretName`, `database.adminSecretName`               | `keycloak-database`, `keycloak-database-admin`                                                               |
| `bootstrapAdminSecret`                                          | `keycloak-bootstrap`; fresh initialization only                                                              |
| `ingress.enabled`, `ingress.className`, `ingress.tlsSecretName` | `true`, `traefik`, `keycloak-tls`; Secret supplied before installation                                       |
| `ingress.maintenance`, `ingress.administratorSourceRanges`      | `false`, `[]`; restriction needs a nonempty trustworthy allowlist                                            |
| `ingress.controllerNamespace`, `ingress.controllerPodLabels`    | `kube-system`, `{app.kubernetes.io/name: traefik}` for NetworkPolicy                                         |
| `backup.repository`                                             | Direct credential-free HTTPS Restic URL                                                                      |
| `backup.enabled`                                                | Omitted enables a supplied repository/binding; false disables even with a stale binding                      |
| `backup.readerSecret`, `backup.writerSecret`                    | Both `keycloak-backup`; recovery/capture operation bindings to the same repository-scoped append-only Secret |
| `backup.schedule`, `backup.timeZone`, `backup.suspend`          | `0 2 * * *`, `UTC`, `false`                                                                                  |

`deployment` selects placement, instance and package from the installation record and checks the Helm namespace/release and chart version. Deployment-specific static overrides may select `ingressEnabled`, `maintenance` and `backupSuspend`; neither service values nor `operations.deployments.<deployment>` may set running or replicas.

Independent chart consumers may omit `deployment` and select `instance` (default `keycloak`) directly, without deployment/package maps; an explicit instance must not conflict with a selected deployment. The supported Helm release remains `keycloak`, one per namespace. IDs are alphanumeric followed by alphanumerics, `.`, `_` or `-`, at most 128 characters.

Offline connection declarations use the same helpers as deployment:

```bash
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml
```

They expose `services.<instance>.endpoints.https` (URL, hostname, ingress class/controller namespace and enabled flag), `services.<instance>.oidc.issuer`, `backup.requests.<instance>` and `credentials.requirements/bindings.<instance>.<role>`. Requirements name keys, credential sources and required operations; bindings name actual namespace-local Secrets. Roles are database, databaseAdmin, bootstrapAdmin, backupReader, backupWriter and tls. Database requires username/password/database; administrator roles require username/password; backup roles require password/username/restPassword and optional ca.crt; TLS uses standard TLS keys from external or recovered material. The hostname and TLS Secret binding remain available when ingress is disabled.

For composed backup, `backup.endpoint` selects a matching `resolved.backup.bindings.<instance>` with enabled/endpoint/repository/readerSecret/writerSecret. Explicit service Secret references win; contradictory destinations fail and explicit disablement wins. Refresh calculated bindings when choices change. Connection rendering ignores `resolved`, emits no deployment resources and creates no credentials, realm, client or repository. Native Keycloak administration must create/select the advertised realm and each consumer's actual client/callback configuration without resetting retained permissions.

Original code and configuration are licensed under Apache-2.0; original documentation under CC-BY-4.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Upstream components retain their own licenses.
