# Bartlized Keycloak

Run Keycloak over HTTPS with a dedicated PostgreSQL database.

| What you need to do                                             | Start here                                                                                           |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Create a new instance                                           | [Prerequisites](#prerequisites), then [Install a new deployment](#install-a-new-deployment)          |
| Operate an installed instance with its existing data            | [Resume an existing deployment](#resume-an-existing-deployment)                                      |
| Configure or run a backup                                       | [Enable backups and trigger one now](#enable-backups-and-trigger-one-now)                            |
| Recover after loss, replace a deployment or upgrade the package | [Recovery and replacement](RECOVERY.md)                                                              |
| Investigate a failure or remove a deployment                    | [Troubleshooting](#troubleshooting-and-operations) or [Removal](#removal)                            |
| Look up settings or understand the implementation               | [Helm inputs and connections](#helm-inputs-and-connections) or [Design and qualification](DESIGN.md) |

Use the procedure matching your exact chart version. [Release records](https://github.com/bartlapp/bartl-keycloak/releases) identify qualified versions and their limits.

## Prerequisites

Use direnv-hooked Bash on the workstation. Run the [operator tool checks](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#check-the-workstation) before continuing. Commands run on the workstation unless stated otherwise.

Prepare cluster access through [K3s Base](https://github.com/bartlapp/base-k3s/blob/main/README.md) or [Use supplied cluster access](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#use-supplied-cluster-access). A supplied cluster needs a default persistent StorageClass, Traefik and its Middleware CRD, preserved client source addresses and enforced NetworkPolicy.

Allow capacity for the database volume, an equally sized backup capture volume and the application and workers. Installation needs a [TLS Secret](#prepare-tls) in the deployment namespace before the controller starts. Backup needs an [initialized HTTPS Restic repository and its protected inputs](#external-backup-inputs). Recovery has additional [target prerequisites](RECOVERY.md#3-prepare-independent-target-access-storage-and-credentials).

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

Follow this path for a new logical instance in an empty namespace. [Select cluster access](#select-cluster-access) first. If the deployment already exists, [resume it](#resume-an-existing-deployment). If you need its data on a fresh target, [recover it](#recover-or-replace-a-deployment).

```bash
set -euo pipefail
umask 077
```

### Obtain the release

Acquire the latest stable chart once, or set `CHART_ARCHIVE` to a verified qualification candidate. The checks require `keycloak.bartl.sh/v1alpha2` and a chart that uses a supplied TLS Secret. Record the exact version in the next step.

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

### Configure the installation

Choose unused keys for the logical service (`INSTANCE`) and its placement (`DEPLOYMENT`), and an unused namespace. Reuse a package key only if its recorded chart and version match. Use Helm release `keycloak`, once per namespace.

The block records the choices, caches the chart and enters the deployment directory. When `DEPLOYMENT` differs from `INSTANCE`, the directory is nested under the instance.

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

Wait for the next prompt so direnv loads `INSTALL_DIR` and the cached chart path `CHART`.

Set any hostname, storage, TLS Secret or backup schedule/time-zone overrides under `services.<instance>` using the [input reference](#helm-inputs-and-connections). The default hostname is `login.<dns.root>`. Render the connection details from the chart:

```bash
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/connections.yaml"
KC_URL=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.url' "$INSTALL_DIR/connections.yaml")
KC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/connections.yaml")
INGRESS_NAMESPACE=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.controllerNamespace' "$INSTALL_DIR/connections.yaml")
```

The steps below use `INSTALL_DIR` for credential files. Test certificates signed by a private or staging CA need isolated trust on every test client. Do not disable TLS verification or change ordinary workstation trust.

### Prepare DNS

Inspect the selected ingress Service and use its public IPv4. If the environment supplies an address independently, use that authoritative address instead.

```bash
kubectl --context "$KUBE_CONTEXT" -n "$INGRESS_NAMESPACE" get service traefik -o wide
INGRESS_IPV4=$(kubectl --context "$KUBE_CONTEXT" -n "$INGRESS_NAMESPACE" get service traefik \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
printf '%s -> %s\n' "$KC_HOST" "$INGRESS_IPV4"
```

Point `KC_HOST` to `INGRESS_IPV4` at the authorized DNS provider. Reuse a matching record and resolve any conflicting AAAA record. This application route is independent of DNS-01 certificate issuance.

For hosting.de, set `DNS_HOST="$KC_HOST"` and `DNS_IPV4="$INGRESS_IPV4"` in this shell. Use the existing authorized zone and separate operator credential in Base's [initial service-DNS procedure](https://github.com/bartlapp/base-k3s/blob/main/README.md#prepare-service-dns). After its publication check, skip the deSEC blocks and continue with the authoritative check below.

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

Before retaining the source assignment, require every authority to return exactly one direct A record with the intended address and the same positive TTL. The block preserves provider and ownership fields.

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

Recovery uses this retained assignment to check DNS ownership. If verification fails, resolve the discrepancy before continuing.

### Prepare the installation files

Create the non-secret metadata first. Keep supplied values where applicable; after an interruption, reuse retained credentials.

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

First installation needs `database`, `database-admin` and `bootstrap` passwords. [Recovery](RECOVERY.md#3-prepare-independent-target-access-storage-and-credentials) needs only the two database passwords.

For pass-backed operation, select one role at a time and complete its handoff before creating Secrets. Look up the retained binding by deployment owner and file destination. For a new binding, choose an unused short ID; it need not contain the deployment key. The pass path in the block is a suggestion for new bindings only.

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

With the six `INPUT_*` variables set, follow [Retain a protected input](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#retain-a-protected-input), skipping its generic selection prompts. Validate and retain the binding before using [Generate a genuinely new secret](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#generate-a-genuinely-new-secret) or, for a supplied file, [Import an existing protected file](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#import-an-existing-protected-file). If custody already exists, never regenerate: retrieve the retained value.

After exact encrypted readback, [retrieve the selected protected input](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#retrieve-protected-inputs) with `REQUIRED_INPUTS=("$INPUT_ID")` and `INPUT="$INPUT_ID"`. This creates or verifies `INPUT_FILE`. Return here and repeat for each required role. Keep the encrypted entries and their bindings independently available.

Without `pass`, supply independently retained passwords at the same paths or use this block for genuinely new passwords only. Set the loop to `database database-admin` for recovery. The block refuses existing files; retain and verify independently retrievable copies before use.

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

Secrets in Kubernetes and local working files are runtime copies, not independent custody. Keep bootstrap access until you have retained and verified a working replacement administrator. To rotate a password, retain a separately bound new credential first, use native PostgreSQL or Keycloak rotation, verify access, then update working copies and bindings. Keep the previous credential until the rollback and retention decision.

#### External backup inputs

If you do not want backups, leave the repository unconfigured and continue at [Install and inspect](#install-and-inspect).

Use an initialized, per-instance HTTPS Restic repository that meets the [backup boundary](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#portable-recovery-artifact-and-storage-boundary). For first installation it must contain no backup matching this installation and instance. An untagged synthetic verification point does not match; matching Keycloak history belongs in [recovery](RECOVERY.md).

Choose a direct URL or a composed endpoint, never both. This step does not provision the backup service.

##### Select an external repository

Supply the repository URL:

```bash
export REPOSITORY='rest:https://backup.example.net/keycloak/'
yq -i '.services[strenv(INSTANCE)].backup.repository = strenv(REPOSITORY)' "$VALUES"
```

##### Select a composed Restic repository

Select an existing Restic deployment with an admitted repository for this instance. Use the README matching the provider's recorded version; its [release records](https://github.com/bartlapp/bartl-restic/releases) identify the artifacts. Choose the deployment and repository, then derive the declaration path from the retained placement:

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

Keep this Keycloak shell open. In a separate direnv-hooked Bash terminal, run the printed `cd` command and wait for the next prompt. Follow [Prepare chart-backed operations](https://github.com/bartlapp/bartl-restic/blob/main/README.md#prepare-chart-backed-operations) in the matching Restic README to refresh `RESTIC_CONNECTIONS` without reinstalling Restic. Return to this shell when that succeeds:

```bash
BACKUP_REPOSITORY=$(yq -er '.backup.providers[strenv(RESTIC_INSTANCE)].repositories[strenv(REPOSITORY_NAME)].repository' "$RESTIC_CONNECTIONS")
export BACKUP_REPOSITORY
yq -i '.services[strenv(INSTANCE)].backup.endpoint = strenv(RESTIC_INSTANCE) |
  .resolved.backup.bindings[strenv(INSTANCE)].endpoint = strenv(RESTIC_INSTANCE) |
  .resolved.backup.bindings[strenv(INSTANCE)].repository = strenv(BACKUP_REPOSITORY)' "$VALUES"
```

Refresh this binding when the provider selection changes. The block preserves enablement and explicit Secret references; for a different repository, rebind access and supply its credentials. A declaration does not create or protect a repository.

##### Supply repository credentials

For Bartlized Restic, keep this shell open. In a separate terminal follow [Connect an application](https://github.com/bartlapp/bartl-restic/blob/main/README.md#connect-an-application) in the matching Restic README, starting with its linked resume and chart steps. Set `CONSUMER_DEPLOYMENT` to this `DEPLOYMENT` and `REPOSITORY` to the selected repository name. Return here after the files are in place. Do not generate replacement credentials or run `restic init`. For a compatible external repository, supply the files directly.

Supply one `repository/` directory under `INSTALL_DIR`, containing:

| File           | Content                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `password`     | The independently retained Restic encryption password                                                                               |
| `username`     | The repository-scoped transport username; with native `rest-server --private-repos`, exactly the repository name (`keycloak` above) |
| `restPassword` | That user's transport password, independent of the encryption password                                                              |
| `ca.crt`       | The repository's private CA certificate, only when needed                                                                           |

Use one append-only transport credential for capture and recovery. The [backup Secret references](#helm-inputs-and-connections) bind operations, not permission roles. Create each distinct referenced Secret from the same directory. Keep destructive maintenance access separate. Use native locking, never `--no-lock` or automatic unlock.

Retain history, keys and access outside the covered failure domain. Provider loss needs an independently usable secondary. Allow space for a complete native dump plus Restic workspace.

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

With the namespace created, keep `KUBE_CONTEXT`, `NS` and the rendered `TLS_SECRET` in this shell. Set the certificate hostname:

```bash
TLS_HOST="$KC_HOST"
```

For automated issuance, follow [Prepare DNS-01 issuance](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-dns-01-issuance) once per cluster, then [Prepare an application certificate](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-an-application-certificate) with these inputs. Return here once the Secret is ready. DNS-01 needs neither application ingress nor an A-record cutover.

Alternatively, supply a certificate chain covering `TLS_HOST` and its private key, without cert-manager:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret tls "$TLS_SECRET" \
  --cert="$INSTALL_DIR/tls/tls.crt" --key="$INSTALL_DIR/tls/tls.key"
```

Continue only when the configured Secret exists. The chart does not issue certificates; Traefik adopts updates to the Secret.

### Select initial runtime intent before controller execution

Select initial running state and Keycloak replicas explicitly. The example uses the defaults; for an initially stopped installation set `INITIAL_RUNNING=false`. Prepare the candidate CRD before creating the application. If a shared CRD is incompatible, use a new cluster rather than replacing it or converting predecessor objects.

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

Check shared CRD compatibility with the target chart and every remaining controller, not just the version name. A failed lookup does not prove absence; resolve any failed `create` before continuing. Use `kubectl create`, not apply, to refuse an occupied target.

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

The package initializes empty state, restores when applicable and performs supported native migration. Do not run restore, realm import or migration commands by hand. With no existing state, failed backup lookup or integrity verification stops startup rather than allowing initialization. For an initially stopped deployment, confirm that no component or worker Pods run, [retain its inputs](#retain-operating-and-recovery-inputs), and [start it](#persistently-stop-and-start-keycloak) when authorized. Verify HTTPS only with positive replicas and current-generation Ready. If readiness fails, inspect:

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

In a fresh browser session, sign in at the HTTPS hostname with the bootstrap account and verify the administration console. For configured realms, MFA or clients, also verify the agreed login and redirect or token behavior.

### Retain operating and recovery inputs

Keep the installation record, exact package artifacts and protected inputs independently obtainable. If you use backup, retain its history and encryption key outside the covered failure domain.

Keep working administrator access to the backed-up realm, including any required MFA recovery material, for post-recovery login and administration. Update it when accounts or credentials change. New bootstrap passwords cannot administer restored state.

## Resume an existing deployment

Enter the actual deployment directory. For the ordinary example:

```bash
cd "${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation/clusters/cluster-1/applications/keycloak"
```

For a nested replacement, use `applications/<instance>/deployments/<deployment>`. At the next prompt, direnv loads cluster access and the recorded deployment and package from the approved `.envrc`. Select by directory, not by exporting the deployment key. Inspect the live application:

```bash
set -euo pipefail
umask 077
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
```

Routine operations need no chart download or connection rendering. Existing state starts without backup access. If the deployment is missing, do not treat that as permission to initialize; use [recovery](RECOVERY.md) for a lost deployment.

### Prepare the recorded chart for Helm operations

After [resuming the deployment](#resume-an-existing-deployment), use this step for static changes and backup setup. Fetch only the recorded version and only if the cache is absent. If using a retained candidate archive, verify its checksum and set `CHART_ARCHIVE`; its version must match the record. Then render connections.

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

### Apply changes to a running deployment

[Resume the deployment](#resume-an-existing-deployment), edit only static fields, then [prepare its recorded chart](#prepare-the-recorded-chart-for-helm-operations). This applies same-release settings without changing live running or replica intent. For a package upgrade, use [replacement](RECOVERY.md), not this command.

```bash
helm upgrade "$RELEASE" "$CHART" --kube-context "$KUBE_CONTEXT" -n "$NS" \
  --server-side=false --reset-values -f "$VALUES" --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout 10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
```

For serving intent, verify current-generation Ready and useful behavior. For whole-application stop, verify current-generation Stopped, not Ready.

An unchanged Helm configuration does not undo direct CR edits. Use the [explicit return procedure](RECOVERY.md#failure-and-bounded-return-to-the-source) to restore temporary source edits after an authorized return. Exclude concurrent configuration changes during recovery.

### Restart Keycloak

[Resume the deployment](#resume-an-existing-deployment) and restart the existing Keycloak workload:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout restart deployment/keycloak
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status deployment/keycloak --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait keycloakapplication/keycloak --for=condition=Ready --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
```

Verify a fresh login and retained realms, clients and users. Restart does not reset sessions.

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

Do not also restart Keycloak or its controller. If Keycloak has replicas, verify login and retained data after reconnection; at zero replicas verify that no Keycloak Pods start. A rollout restart while whole-stopped changes only the template and must not start Pods or change `spec.running`.

### Persistently stop and start Keycloak

[Resume the deployment](#resume-an-existing-deployment). Stop Keycloak, its database and owned background work without changing the replica count:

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

With positive replicas, wait for current-generation Ready and verify login and retained data. At zero replicas, PostgreSQL starts but Keycloak stays at zero. Starting does not clear a failed or ambiguous transition.

### Scale only Keycloak

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" scale keycloakapplication/keycloak --replicas=0
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status deployment/keycloak --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs
```

With `spec.running: true`, verify zero Keycloak processes and ready PostgreSQL. This is not whole-application Stopped; after work drains, it permits capture. Set the desired count on the CR, for example `kubectl scale keycloakapplication/keycloak --replicas=1`, not on the generated Deployment. For a positive count on an enabled application, wait for Ready and verify login. While stopped, scaling changes the retained count without starting any component.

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

[Retain operating and recovery inputs](#retain-operating-and-recovery-inputs), then apply the backup configuration without changing runtime or routing intent:

```bash
helm upgrade "$RELEASE" "$CHART" --kube-context "$KUBE_CONTEXT" -n "$NS" \
  --server-side=false --reset-values -f "$VALUES" --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout 10m
```

### Capture a backup

[Resume the deployment](#resume-an-existing-deployment) if needed. With PostgreSQL running and the backup CronJob installed, create a Job:

```bash
JOB="keycloak-backup-$(date -u +%Y%m%d%H%M%S)"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create job "$JOB" --from=cronjob/keycloak-backup
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "job/$JOB" --for=condition=complete --timeout=60m
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs "job/$JOB" -c backup \
  | tee "$INSTALL_DIR/backup-result.json"
jq -e '.snapshotID | test("^[a-f0-9]{64}$")' "$INSTALL_DIR/backup-result.json"
```

Check Job success and the final JSON receipt for the installation, application/PVC/execution, database, repository, full snapshot and package/images. Success includes dump validation and readback.

Suspending backups stops scheduling; disabling them removes the schedule. Neither cancels Jobs already admitted. Whole-application stop prevents new capture and never starts PostgreSQL for backup.

A capture Job allows 55 minutes for retained publication, fresh capture/publication and termination. The [worker design](DESIGN.md#capture-and-publication) explains the deadlines. A client timeout does not cancel the Job. Inspect failures and logs before retrying; an interrupted publication is not a usable point. Never unlock while that execution may still be running.

Backup failure does not stop a healthy application. If publication fails after a complete capture, the `keycloak-capture` PVC retains it. The next backup publishes it before capturing current state; its final receipt is for the new capture. Stop and uninstall preserve both database and capture claims. The backup operator owns monitoring, independent replication, retention and destructive maintenance.

## Recover or replace a deployment

Use the [recovery and replacement runbook](RECOVERY.md) to reconstruct on independent storage after source loss, for planned replacement or for a supported package upgrade. Do not change the package on the existing storage.

## Troubleshooting and operations

[Resume the deployment](#resume-an-existing-deployment), then inspect the selected target and its current operation:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" get keycloakapplication/keycloak -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get deployments,statefulsets,pods,jobs
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs deployment/keycloak-controller --tail=80
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs statefulset/keycloak-db --tail=80
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs deployment/keycloak -c keycloak --tail=80
```

Check `status.operation`, Job logs (`-c recovery` or `-c backup`) and conditions. A true condition must match the current `metadata.generation`; `status.observedGeneration` alone only means the controller examined it. `Ready` covers intended running and access; `Stopped` confirms the whole owned application stopped; `Quiescent` reports that native work drained. Zero Keycloak replicas alone are not Stopped.

`ObservationUnavailable` reports a Kubernetes API authorization, transport or availability failure. Already admitted execution and access remain in place; `Ready=False` means reconciliation is unconfirmed. Restore observation and check useful service behavior. An unobserved stop is not confirmed, and confirmed invalid configuration or native failure is a separate case.

`BackupConfigurationRefused` reports a failed backup resource change. `Ready=False` and `Degraded=True` do not mean a healthy application was stopped. Inspect the cause and `kubectl --context "$KUBE_CONTEXT" -n "$NS" get cronjob/keycloak-backup -o yaml`; the previous schedule may still be active. After correction, verify the live schedule and current-generation readiness. Publication failures belong to the backup Job and its receipt; a simultaneous native failure retains its own refusal reason.

A timeout does not cancel work. Failed transitions remain isolated across restarts. Keep diagnostics and verified inputs, then [recover on independent empty storage](RECOVERY.md#failure-and-bounded-return-to-the-source); do not clear failure markers or roll back software to force startup.

- TLS: check the configured Secret, certificate hostname, chain and validity. For DNS-01 issuance, inspect the cert-manager Certificate and solver events.
- Restricted access: check the ingress client address rather than widening the allowlist.
- Helm cache: if unwritable, set `HELM_CACHE_HOME="$INSTALL_DIR/helm-cache"`.
- Image acquisition: check the pinned digest and registry access.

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

Keep these inputs through finalization and [DNS and infrastructure cleanup](#dns-and-infrastructure-cleanup). If the source is absent or unavailable, skip live uninstall commands. Do not restart it for cleanup. Use independently retained hostname and TLS bindings and Base's provider checks; stop if identity or ownership is uncertain.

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

Uninstall retains `keycloak-db`, `keycloak-capture` and the shared CRD. A new CR cannot adopt the old volume bindings. Delete Secrets or data, including captures awaiting publication, only under the retention decision. Deleting the namespace destroys its retained PVCs and Secrets. Never delete the shared CRD as application cleanup.

### Release a retired slot for reuse

Retained data keeps the slot occupied; use another empty slot or cluster. Release the slot only after verified retirement, independent retention of required history, keys and inputs, and explicit authorization to destroy its remaining data and remove its installation bindings.

Keep the pre-removal installation record with the encrypted inputs. Rebind continuing consumers of deployment-owned inputs before release; the block refuses remaining consumers and removes only inventory bindings, not encrypted entries or retained history. Complete [DNS and certificate cleanup](#dns-and-infrastructure-cleanup) before deleting the namespace. Inspect all its resources; do not delete a namespace containing unrelated work.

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

The next prompt clears the retired deployment context. Keep encrypted inputs, the pre-removal record and receipts as required by retention. The logical service and package entries remain for other placements. For other storage reclaim policies, follow the storage owner's disposition before reuse. A new installation still refuses an occupied namespace or CR.

### DNS and infrastructure cleanup

Use the installed placement's retained hostname and TLS binding, not current shared service settings or DNS. Missing verified bindings block cleanup.

Before namespace deletion, follow Base's [application certificate removal](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#remove-application-certificate), preserving renewal for any continuing consumer. Then follow [Remove unused service DNS assignments](https://github.com/bartlapp/base-k3s/blob/main/README.md#remove-unused-service-dns-assignments). Keep the hostname moved to a replacement. Remove only inspected, exclusively owned assignments and verify absence with the provider and authoritative and public DNS.

Uninstall does not remove the cluster or stop its charges. For authorized disposal, follow [Base's removal procedure](https://github.com/bartlapp/base-k3s/blob/main/README.md#remove-the-selected-cluster). Keep shared infrastructure and external backup repositories.

## Helm inputs and connections

See [the static schema](chart/interface.schema.json) and [chart defaults](chart/templates/_helpers.tpl). Omission restores defaults or derived values. Maps merge by key, lists replace and explicit `false` remains effective. Unknown selected service fields fail validation; unrelated services and resource metadata are untouched. Runtime `spec.running` and `spec.application.replicas` belong only to the `v1alpha2` CR.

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

The output declares HTTPS and OIDC endpoints, `backup.requests.<instance>` and `credentials.requirements/bindings.<instance>.<role>`. Requirements name the keys, source and operation; bindings name the actual namespace-local Secret. The hostname and TLS binding remain available when ingress is disabled.

| Credential role                   | Required keys                                                     |
| --------------------------------- | ----------------------------------------------------------------- |
| `database`                        | `username`, `password`, `database`                                |
| `databaseAdmin`, `bootstrapAdmin` | `username`, `password`                                            |
| `backupReader`, `backupWriter`    | `password`, `username`, `restPassword`; optional `ca.crt`         |
| `tls`                             | Standard TLS keys from supplied or recovered certificate material |

For composed backup, `backup.endpoint` selects `resolved.backup.bindings.<instance>` (`enabled`, `endpoint`, `repository`, `readerSecret`, `writerSecret`). Explicit service Secret names take precedence. Contradictory destinations fail; explicit disablement wins. Refresh the binding when provider choices change.

Connection rendering ignores `resolved` and creates no resources, credentials, repository, realm or client. Use native Keycloak administration to configure the actual realm, clients and callbacks without resetting retained permissions.

Original code and configuration are licensed under Apache-2.0; original documentation under CC-BY-4.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Upstream components retain their own licenses.
