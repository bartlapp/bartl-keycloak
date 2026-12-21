# Keycloak package design and maintenance

Read this to understand why the package uses these mechanisms or to qualify a release. For commands to operate an installed instance, start at the [README](README.md); for reconstruction or upgrade, use the [recovery runbook](RECOVERY.md). The [application contract](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md) owns the required behavior.

## Supported profile

The implementation pins Keycloak 26.6.2, PostgreSQL 17.6 and Restic 0.19.1, with API `keycloak.bartl.sh/v1alpha2`. See [recovery inputs](RECOVERY.md#recover-or-replace-a-deployment) for source data versions, compatible transitions, point format and image identities. [Release records](https://github.com/bartlapp/bartl-keycloak/releases) distinguish the supported profile from outcomes observed with exact artifacts.

### Operating context

Base's `load_deployment` checks the cluster and directory identity, then exports the recorded access and `$WORK_DIR/packages/<package>/<version>` chart path without network access. [Chart acquisition](README.md#prepare-the-recorded-chart-for-helm-operations) is separate from runtime control.

## Lifecycle and state boundary

PostgreSQL holds Keycloak's durable state. The database uses a single-replica StatefulSet for its data directory; Keycloak can use a Deployment because its distributed caches and `jdbc-ping` need no stable Pod ordinals. There is no database HA. Extensions with persistent files change the backup inventory.

Native PostgreSQL dumps preserve identity, credentials and MFA, roles, client relationships and signing material without a separate realm export.

A namespace-local controller coordinates provisioning, recovery Jobs, startup and ingress. Native `kc.sh start` initializes or migrates data. The controller drains predecessor processes before migration and withholds traffic until it verifies native startup.

An established PVC records its target binding. A local guard checks that binding and the native model version without a recovery lookup or an ongoing schema scan. Established startup disables empty initialization so lost or inaccessible state cannot silently become a new instance. Only confirmed absence permits backup lookup. Initialization requires either no configured store or a successful lookup with no matching point.

Kubernetes authorization, transport, timeout and server errors block dependent reconciliation without revoking admitted work or its ingress. The controller reports `Ready=False` and `Degraded=True` rather than claiming the new generation applied; the routing path preserves Traefik Middleware read failures rather than treating them as invalid configuration. Stop takes precedence over credential reads and is not confirmed without observations. Invalid configuration and native failure have separate refusal paths.

Backup resource write or deletion errors report `BackupConfigurationRefused` without bypassing runtime intent, routing or native refusal. If native work also failed, its stronger degradation remains visible. This differs from failure to publish a completed capture.

`-Dquarkus.datasource.jdbc.validate-on-borrow=true` makes Agroal discard stale pooled connections after independent PostgreSQL restart. The tradeoff is one database round trip per borrow instead of a tandem restart or retrying failed application assertions. This is a version-bound raw Quarkus property, not a first-class Keycloak option; see [Keycloak's support boundary](https://www.keycloak.org/server/configuration#_format_for_raw_quarkus_properties). Qualify it with the pinned runtime.

### Runtime interface

The `KeycloakApplication` CR owns live running and replica intent. The [creation procedure](README.md#select-initial-runtime-intent-before-controller-execution) sets both fields before starting the controller. Client-side Helm applies only static fields, using the previous and desired manifests; unchanged values do not undo direct CR edits.

Whole-application stop takes precedence over the stored replica count. The scale subresource writes `spec.application.replicas`; scaling the generated Deployment does not persist intent. An enabled application with zero Keycloak replicas keeps PostgreSQL available for capture and diagnosis, so it cannot report whole-application Stopped.

Whole-application stop withdraws ordinary access and prevents new work. It drains or cancels already admitted initialization, migration, restore and capture before stopping the dedicated database. `Stopped` requires confirmed termination of every owned component and worker. The controller remains available for explicit start, and state and diagnostics remain. Shared or external databases are outside its stop authority.

Work completing during stop rechecks current authority before opening ingress or admitting new work. Starting again does not clear an interrupted or uncertain attempt. Component restart stays native: neither restarting Keycloak nor restarting PostgreSQL changes running intent, starts a stopped application or authorizes initialization or restore.

### Replacement and update path

Package updates use [replacement on independent storage](RECOVERY.md). A changed package or image selection on bound storage is refused. Unsupported data or backup versions, including downgrades, fail without falling back to initialization. Reconstruct the native data, not predecessor CRs, resources, controller records or runtime overrides. The new placement gets explicit runtime intent; shared identity or data does not grant shared write authority.

Owned older data and verified restored data use the same [exclusive native startup boundary](internal/controller/recovery.go). The [admission guard](internal/native/transition.go) classifies supported older state as `Transition`, records one attempt under database exclusion and refuses replay even if an interrupted process already advanced `migration_model`. The controller drains predecessors, starts one Keycloak process without ingress and records completion only after exclusive native readiness with current running intent.

Existing-data claims add a target-bound start/completion marker to the database comment without erasing prior recovery metadata. Restored-data admission keeps its bound recovery and startup claims. Both have a PVC execution binding and sticky failure. Ordinary same-version restart needs no backup access. Use [Native transition parity](#native-transition-parity) to test admission; existing-data transition admission does not authorize an in-place package update.

Blue/green means sequential independent placements, not concurrent writers or automatic failover. Each placement has its own `KeycloakApplication/keycloak`, storage and namespace-local controller. They keep the same logical identity and production hostname and share a CRD if in the same cluster.

The package neither discovers, contacts nor retires its predecessor. Native startup completes without a second technical restore-release command. The runbook applies the contract's [responsibility boundaries](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#responsibility-boundaries) and [service authority rules](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#service-authority-and-promotion). Package qualification covers native readiness and application acceptance, not a general guarantee for a returning source or interrupted production cutover.

## Recovery and exclusion

Restic retrieves a recovery point; it does not restore PostgreSQL. The recovery Job verifies one selected archive and runs `pg_restore --exit-on-error --no-owner --no-acl`, then executes the generated SQL, target binding checks and completion record through one `psql --single-transaction --set=ON_ERROR_STOP=1` connection.

Advisory lock `748920164` protects capture and state-changing startup/transition admission in the owned database. Established current-version startup validates ownership, target binding, recovery state and native model version in one read-only repeatable-read snapshot without this lock, so an online backup does not block ordinary restart. Other startup paths acquire exclusion and repeat observation before admitting initialization or transition. Exclusion must live on the executing SQL connection: a separate monitoring connection cannot fence a surviving restore. CronJob concurrency policy, Job names and controller leader Leases cannot exclude manual/duplicate workers or already executing SQL.

The manifest records the origin repository ID. After `restic copy`, verify origin capture identity and integrity but bind recovery to the destination repository and snapshot; requiring the IDs to match would break secondary recovery.

Recovery does not call realm logout or an administration endpoint, or change revocation cutoffs. The [runbook](RECOVERY.md#4-route-dns-install-and-inspect-reconstruction) explains the consequences for incident recovery and the administrator input for acceptance.

## Capture and publication

Online `pg_dump` needs PostgreSQL, not running Keycloak. The backup worker validates the dump, publishes `/keycloak.dump` and `/manifest.json`, then reads back the complete snapshot before issuing its JSON receipt. Streaming avoids loading a database dump into memory. Lost database exclusion or termination cancels native children.

The `keycloak-capture` PVC is sized from the database, not a second operator setting. It preserves complete unpublished captures across stop, uninstall and worker failure. The next backup publishes retained work before capturing current state so a successful receipt never represents only the older capture. Qualify changes to these semantics against the exact worker image.

There are at most two 25-minute phases: retained publication and fresh capture/publication. The 55-minute Job deadline includes both phases and termination; a 30-minute deadline could repeatedly kill fresh capture after successful retained publication. New pending work inserted between phases causes a conflict, not an unbounded retry. Recovery Jobs have a separate 30-minute deadline.

Native file locks exclude concurrent capture-volume changes, including by surviving children of canceled workers. Atomic rename to `pending` marks a complete capture eligible. Verified publication atomically retires it before deletion. Another worker may reclaim abandoned temporary and retired directories under the lock, never the pending point.

Suspending or removing the controller-owned CronJob does not cancel already admitted Jobs or change their configuration. An enabled application can capture at zero Keycloak replicas. Whole-application stop prevents new capture, drains active work and never wakes PostgreSQL for backup. Failed publication neither revokes healthy service nor overrides stop.

## Failure and re-entry

One-shot claims prevent replay of failed initialization, migration or recovery. A failed or missing Job persists a PVC startup failure even if restore SQL committed. A controller restart may recognize unambiguous completion, but not infer it from a lost acknowledgement.

Failure blocks unsafe startup without rewriting `spec.running` or replica intent. Changing intent or rolling Helm back cannot clear the failure or undo native changes. Keep diagnostics and [retry on independent empty storage](RECOVERY.md#failure-and-bounded-return-to-the-source).

`RecoveryStartupInterrupted` means verification saw container termination or a restart count above zero. The controller marks the PVC, reports failure, scales Keycloak to zero and withdraws ingress. `Restored` with `startupStarted: true` does not prove successful native startup. Arrange diagnostic retention before that Pod can disappear.

## Ownership and isolation

The [CRD](chart/crds/keycloakapplications.yaml) defines the schema and the [README](README.md#helm-inputs-and-connections) owns the operator-facing settings and Secret bindings. Helm renders the static CR, controller and RBAC. The controller owns workloads, Jobs, schedules and ingress. It uses the externally supplied TLS Secret; native workers cannot mutate Kubernetes resources.

Deployment selection resolves placement, package and static settings. It rejects runtime fields in either service settings or deployment overrides. Rendering uses static helpers, not previously calculated `resolved` output.

The controller reads explicitly named Secrets rather than watching every Secret in the namespace. Capture and recovery get the same repository-scoped append-only transport credential, separate encryption password and required database credentials. Native private repositories scope access by username matching the repository name; compatible external endpoints may supply the same boundary. Workers have no destructive repository authority. Restic locks coordinate cooperating clients, not malicious deletion.

Owner UID checks prevent foreign-resource adoption; labels are not authorization. Retained PVCs do not transfer their binding to a new CR, and restored database metadata gets a new binding. Ingress restrictions depend on preserved client addresses and no backend bypass. Enforced egress policy prevents external effects even while restricted login works. The [runbook](RECOVERY.md#5-accept-under-restricted-access) verifies both.

## Shared CRD and package compatibility

Namespace-local controllers share a cluster-scoped CRD. [Helm installs missing CRDs but does not upgrade or delete them](https://helm.sh/docs/chart_best_practices/custom_resource_definitions/); the controller does not manage the CRD either. For compatibility checks, use [target selection](RECOVERY.md#1-retain-source-inputs-and-choose-the-target). Deleting the CRD removes CRs across namespaces and loses runtime intent and evidence even if volumes survive.

On restart within an installation, a controller must understand existing operation records or refuse transition work. A replacement has no such predecessor records to adopt. Leader election cannot fence already executing SQL.

## Maintainer procedures

Run from source. Use an authorized Hetzner worker and disposable synthetic data for live builds and workloads, not local Docker or Colima. Qualify the exact candidate through the [README](README.md) and [recovery runbook](RECOVERY.md) with company-specific tooling unavailable and an operator-supplied repository. Harnesses supplement that walkthrough and the [contract evidence cases](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#supported-configuration-and-catalogue-evidence).

Before startup, verify continuous private collection of native logs and Pod/container state. Failure can remove the Keycloak Pod before a readiness wait expires. Capture current and previous logs, termination reason, exit code and restart count, CR and PVC operation state, recovery Job logs, events and relevant node/runtime logs. Bind them to CR/Pod UIDs, the recovery point and exact artifacts. Verify independent retention before cleanup. Do not clear failure markers or replay a failed target to pass.

### Offline and database checks

With Node.js, Helm and Mike Farah yq v4 on `PATH`:

```bash
node tests/chart.mjs
```

`HELM` and `YQ` select executable paths; `KC_CHART` selects an exact packaged archive instead of the source chart. This checks rendering, selection, validation, backup precedence and declarations, not live lifecycle behavior.

For PostgreSQL integration, supply `KC_TEST_POSTGRES_DSN` as a disposable PostgreSQL 17 administrator connection, then run on the authorized worker:

```bash
go test ./... -count=1 -v
```

The regression creates/removes its own database and role; without the variable it is skipped. Exercise the built package afterwards.

### Native transition parity

Use exact candidate artifacts on an authorized disposable Linux worker. This is qualification, not an operator data-loading or update path. Run the database regressions first. They exercise version admission and refusal, foreign binding, sticky attempts after model version advancement, bound completion and preserved earlier recovery evidence. They do not prove native migration or useful login.

Use the [pinned 26.6.1 source image](RECOVERY.md#recover-or-replace-a-deployment), PostgreSQL 17.6 and an unprivileged database-owning login to create one genuine dataset. Use native administration to create a realm, OIDC client and password-bearing user. Complete a token login and retain the realm, client and user IDs and signing key identity.

Stop source Keycloak for the rest of the probe, leaving PostgreSQL available. Capture a native dump and a complete format-1 point from that state. Where no compatible source package is available, a native-dump fixture published through Restic can qualify transition admission only. Label it accurately and keep package-capture evidence separate.

Prepare independent current-API candidate targets with explicit new intent, restricted access and no predecessor-resource adoption:

1. **Existing:** install a fresh target with `running: true`, zero application replicas and no backup configuration. After it provisions and binds its empty database, load the genuine dump without changing the database comment or CR/PVC and package bindings. Run `kubectl scale keycloakapplication/keycloak --replicas=1`. Require `Transition`, drained predecessors and exclusive native startup without repository access.
2. **Restored:** install a different fresh target from the same point through the [recovery runbook](RECOVERY.md). Require ordinary startup to reconstruct and enter the same transition without a release command.
3. **Interrupted:** repeat each path on another independent target. Before native startup, hold `LOCK TABLE migration_model IN SHARE MODE` in a PostgreSQL transaction: this permits admission's version read but blocks native migration writes. For restored data, hold a `SHARE` lock on `pg_catalog.pg_class` while the recovery Job is admitted, stop its controller, release that lock and wait for the Job to finish; then acquire the model lock and restart the controller. This pauses actual execution without manufacturing recovery progress. Wait for the retained native started claim and a blocked native write, then intentionally stop the application; release the blocker only after the admitted process terminates. Restart the controller and explicitly start the application. Both paths must remain stopped/degraded with retained failure and no replay or ingress. A target-version value alone must not clear the attempt.
4. **Refusal and normal restart:** use disposable copies only to exercise unsupported older and newer model versions; require refusal with unchanged data and execution evidence. Synthetic model edits establish the package guard, not native version compatibility. On each successful genuine transition, restart Keycloak with backup access unavailable and require retained identity and useful login without restore or initialization.

On each successful path, compare realm, client and user IDs and signing identity. Complete a fresh token or browser/OIDC login and verify its subject. Write and read new data, then capture and independently restore it. Keep the older point latest until parity, interruption and refusal probes finish; publish new work separately or afterward without changing the installed repository selection.

Observe database version, exclusive attempt and completion, Pod identities and withheld ingress separately from useful behavior. Retain the exact commands, artifacts and selected outcomes in release evidence. Pending runtime results do not qualify the transition.

### Recovery harness

`tests/kc-a4.mjs` uses explicit `kc-a4-*` namespaces and verifies the API address. Select its protected fixture directory with `KC_A4_STATE` (default `.lab/kc-a4`):

| File                 | Required fixture inputs                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime.json`       | `kubeconfig`, `server`, exact candidate `chart`, fixture `backupImage`, explicit `candidateRelease` matching that chart, and `repository` naming the supplied HTTPS ingress URL. Optional `source` selects a retained candidate source namespace; `fixturePath` identifies its native mounted repository; `namespacePrefix` selects fresh `kc-a4-*` target placements without deleting prior runs. Never inherit a historical release default. |
| `credentials.json`   | `admin`, `user`, `restic` encryption password, and `transport`, a map from each repository name to its repository-scoped transport password. Backup and recovery share that credential.                                                                                                                                                                                                                                                        |
| `repository.crt`     | Trusted repository CA certificate.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `source-values.json` | Candidate fixture's HTTPS `configuration.hostname`, database settings, bootstrap Secret name and ingress settings; not an old Helm runtime interface.                                                                                                                                                                                                                                                                                          |

Prepare `kc-a4-source` with the exact ready v1alpha2 candidate, trusted Secret `kc-a4-tls` and normalized values at `<state>/kc-a4-source/installation.yaml`. Install the candidate CRD once. Supply an initialized native private repository through the HTTPS ingress at `runtime.json.repository`, with shared append-only access for capture and recovery.

Each refusal fixture needs a separate repository named for its `kc-a4-*` namespace, a matching bcrypt htpasswd user and its password in `credentials.json.transport`. The harness writes synthetic contents through separate filesystem access, not an HTTP administrator endpoint. Import images first and keep private fixture setup and diagnostics outside Git.

For a controller OCI archive already transferred to a qualification node, set `CONTROLLER_ARCHIVE` to its verified absolute path and use a fully qualified import base:

```bash
k3s ctr images import --base-name ghcr.io/bartlapp/bartl-keycloak-controller \
  --digests --skip-digest-for-named "$CONTROLLER_ARCHIVE"
```

Use the corresponding fully qualified base for other images. Verify actual container admission, not just an image listing; an auto-generated import name may not resolve in CRI. Do not change the qualified manifest or bypass registry/TLS checks.

Keep incompatible source and target CRDs on separate fixture clusters; retain schema refusal and unchanged active data/routing checks.

Invoke scenarios individually against their prepared fixture state; this list is not a replay/repair script:

```bash
node tests/kc-a4.mjs source
node tests/kc-a4.mjs ordinary
node tests/kc-a4.mjs conflict
node tests/kc-a4.mjs fresh
node tests/kc-a4.mjs initial-stopped
node tests/kc-a4.mjs vanilla
node tests/kc-a4.mjs restore
node tests/kc-a4.mjs fallback
node tests/kc-a4.mjs initializer
node tests/kc-a4.mjs stop-during-restore
node tests/kc-a4.mjs interruption
node tests/kc-a4.mjs refusal
node tests/kc-a4.mjs subsequent
node tests/kc-a4.mjs bypass
node tests/kc-a4.mjs stale
node tests/kc-a4.mjs unsupported
```

- `ordinary`: native scale, independent restarts, whole-application stop, retained intent across static apply and controller restart, stopped component non-awakening, zero-replica capture, unreadable credentials and invalid replicas.
- `conflict`: refusal of overlapping scheduled and manual work under the native lock. `vanilla`: trusted HTTPS administration in both fresh branches.
- `interruption`: catalog, duplicate-worker, interrupted restore, lost acknowledgement and independent retry. `stale`: unchanged reconciliation and foreign binding. `unsupported`: refusal without replay or data loss.

Exact-artifact qualification also checks observation loss, retained capture after failed publication, stop during admitted backup/restore/migration, stale completion, stopped creation and occupied slots. The harness does not cover every obligation.

For source-independent restore, leave the predecessor whole-stopped with its controller unavailable. `fallback` may reopen it only in an explicitly consequence-free synthetic exercise.

### Replacement migration harness

`tests/kc-a5.mjs` uses `kc-a5-*` namespaces. `KC_A5_STATE` (default `.lab/kc-a5`) holds `runtime.json`, `credentials.json` and `repository.crt`; credential fields match A4.

In `runtime.json` supply target `kubeconfig`/`apiServer`, `baselineChart`, `candidateChart`, `candidateController`, `candidateKeycloak`, `candidateBackup`, `hostname`, allowed `adminIPv4` and explicit `candidateRelease` matching the chart. Set `repository` to the HTTPS ingress URL independently reachable from both clusters. Source preparation uses separate old-API `sourceKubeconfig`/`sourceAPIServer`; target reconstruction does not contact that API. Both harnesses check chart versions. A5 retains the historical source Helm interface, while both placements use one repository-scoped Secret for capture and recovery.

Install the target CRD. Select `baselineRelease` and `sourceVersion` explicitly, record genuine fixture images and use their actual data; do not relabel data or synthesize version metadata. A historical chart supplies a fixture, not a current installation or migration path. See [Native transition parity](#native-transition-parity) for the 26.6.1 to 26.6.2 transition.

Prepare source `kc-a5-tls` and the HTTPS repository. Retain TLS and PVC comparison inputs and observed source retirement before shutdown. The target namespace `kc-a5-probe` hosts denied-access and backend checks. Use approved infrastructure controls for hostname routing and source isolation. Optional `namespacePrefix` selects fresh targets without changing source or probe namespaces; `sshConfig` selects external checks through host `k3s`, and `base` overrides the URL.

```bash
node tests/kc-a5.mjs source
# For an actual 26.6.1 source only:
node tests/kc-a5.mjs interruption
# Switch approved fixture routing to target before HTTPS acceptance:
node tests/kc-a5.mjs replacement-upgrade
node tests/kc-a5.mjs bypass
node tests/kc-a5.mjs downgrade
node tests/kc-a5.mjs open
# Optional consequence-free fallback uses its own declared fixture state.
```

- `source`: captures 26.6.1 after Keycloak drains, with PostgreSQL still running; then retires the controller and database.
- `interruption`: blocks migration on independent storage and checks restart, stop and persistent refusal. `replacement-upgrade`: succeeds on a separate target and preserves IDs, sessions, configuration and exact images.
- `downgrade`: refuses an incompatible old package on another empty target without changing active data or routing. It does not test native downgrade in place.
- `open`: verifies ordinary access, new work, another backup and reconstruction of that work. No scenario upgrades an existing Helm package in place.

Run scenarios separately against their declared state, with interruption before independent successful replacement. Switch routing through the fixture's approved infrastructure/DNS procedure; target installation does not change public routing.

Record exact artifacts and observed failure boundaries. Qualify preserved identity, useful login, new work and a new usable backup. Namespace separation alone does not establish host/provider-loss recovery.

For administrator-restricted qualification, also test forged forwarding headers from a denied address and direct-service, NodePort and alternate-ingress bypasses. Require login and administration denial. The [ordinary runbook](RECOVERY.md#5-accept-under-restricted-access) owns the operator's acceptance checks.

### Build, qualification and publication

1. Select the exact unused version before packaging. A prerelease does not become stable by renaming it; new chart bytes need qualification. Promote retained artifacts where possible: verify checksums and manifest digests, without rebuilding or repackaging to publish. For changed code, build the needed `linux/amd64` images on an authorized Hetzner worker from `Dockerfile` or `Backup.Dockerfile` and update [manifest pins](chart/templates/_helpers.tpl). Never overwrite a released chart or image tag. Changes in `internal/native` require rebuilding and pinning both images and exercising capture and later reconstruction, including their transition-metadata readers.
2. Package the CRD, `examples/auth-playground` under `files/`, `LICENSE` and `NOTICE`. Retain the committed source revision, source archive and chart checksum. Qualify those exact artifacts through the README and runbook: first use, routine operation at the recorded release, replacement restoring and migrating the latest matching point, and unsupported transition refusal. Verify shared CRD compatibility where applicable, preserved identity and data, new work and another usable backup. Source tests and registry transfer alone do not qualify delivery.
3. Use the shared [candidate custody, qualification and publication procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#package-delivery-and-qualification-method) for authorization and independent retrieval. Publish charts to `oci://ghcr.io/bartlapp/bartl-keycloak` and preserve manifests without conversion in the `bartl-keycloak-controller` and `bartl-keycloak-backup` GHCR image repositories. Verify public acquisition and installation using the exact release procedure. Verify unversioned Helm selection for a stable release; require explicit selection of prereleases without displacing latest stable.

See [GitHub registry instructions](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

Native references: [Keycloak database migration](https://www.keycloak.org/docs/latest/upgrading/index.html#_migrate_db), [cache persistence and discovery](https://www.keycloak.org/server/caching), [CRD evolution](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/).
