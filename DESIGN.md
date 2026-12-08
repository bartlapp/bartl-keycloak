# Keycloak package design and maintenance

The [README](README.md) and linked [recovery runbook](RECOVERY.md) own operation. The [application contract](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md) defines required behavior; [How to bartlize](https://github.com/bartlapp/bartl-app/blob/main/docs/how-to-bartlize.md) defines the development method. This document records Keycloak-specific design decisions and maintainer procedures.

## Supported profile

The package uses Keycloak 26.6.2, PostgreSQL 17.6 and Restic 0.19.1 with `keycloak.bartl.sh/v1alpha2`. Supported source data are Keycloak 26.6.1 and 26.6.2 on PostgreSQL 17.6; native startup performs the direct transition without an intermediate runtime. Downgrades and PostgreSQL major upgrades are unsupported. The [recovery input contract](RECOVERY.md#recover-or-replace-a-deployment) identifies accepted format and immutable native images.

The [README](README.md) selects the executable release. [Release records](https://github.com/bartlapp/bartl-keycloak/releases) own exact delivery identities, observed qualification and consequential limits; they are not architecture requirements or blanket production qualification.

### Operating context

The README uses Base's shared `load_deployment` context: each deployment directory sources its cluster `.envrc` and selects one recorded deployment. The loader checks cluster and directory identity and exports placement plus the normalized `$WORK_DIR/packages/<package>/<version>` chart root without network access. Current creation procedures generate the selectors; resumption uses retained selectors rather than a context-migration procedure.

Chart acquisition remains explicit. Static configuration changes reuse the recorded cache or reacquire that exact version; routine runtime control does not require either. Fresh/replacement operations resolve the latest stable destination artifact once, check its required API, retain a new immutable package entry and promote the extracted chart from disposable staging into its package/version cache only after successful acquisition. An incompatible latest stable API blocks the walkthrough pending a compatible stable release, not a fallback to a prerelease. Resumption never re-resolves latest. Target preparation does not select the target before source retirement; bounded return explicitly re-enters the retained source directory.


## Lifecycle and state boundary

Keycloak's durable state lives in PostgreSQL. A Deployment suffices for Keycloak because native distributed caches and `jdbc-ping` need no stable Pod ordinals; PostgreSQL uses a single-replica StatefulSet for its data directory. Neither provides database HA. Extensions with persistent files change the backup inventory.

Capture uses PostgreSQL dumps rather than realm export to preserve identities, credentials/MFA, roles, client relationships and signing material.

One namespace-local controller coordinates provisioning, recovery Jobs, startup and access. Helm renders static configuration and controller infrastructure, never runtime running/replica intent. Native `kc.sh start` owns initialization and migration. The controller drains predecessor processes before migration and admits traffic after verified native startup.

Normal restart disables native empty initialization: otherwise state loss could silently create a new instance. Established-target PVC metadata avoids recurring database/schema observation; a local guard checks target binding and supported native model version. Existing state needs no backup access. Only confirmed absence permits backup lookup and, if no matching point exists, initialization.

Unavailable Kubernetes observations or reconciliation (authorization, transport, timeout or server availability errors) block dependent management work and report degradation without withdrawing already admitted execution. Confirmed invalid configuration and native-state failures retain their separate refusal behavior. Stop still wins before credential observation; unavailable stop observations never establish termination.

Observation loss cannot certify an unapplied current-generation configuration. It reports `Ready=False` and `Degraded=True` without stopping admitted execution or withdrawing its existing ingress. Routing preserves the underlying Traefik Middleware read error so it follows this boundary rather than masquerading as invalid maintenance configuration.

Backup-resource creation/update/removal errors also prevent current-generation Ready: status persistence reports `BackupConfigurationRefused` without short-circuiting native refusal, runtime intent or routing reconciliation. A simultaneous native failure keeps its stronger degradation. This management failure is distinct from publication failure of an otherwise complete capture.

The package enables native Agroal validation on borrow through `-Dquarkus.datasource.jdbc.validate-on-borrow=true` to discard stale pooled connections after an independent PostgreSQL restart. This avoids a tandem Keycloak restart or retrying failed application assertions. Validation adds a database round trip per connection borrow. This is a version-bound raw Quarkus property, not a first-class Keycloak option; [Keycloak documents that upstream support boundary](https://www.keycloak.org/server/configuration#_format_for_raw_quarkus_properties). The maintained package owns qualification of this setting with its pinned runtime.


### Runtime interface

The API is `keycloak.bartl.sh/v1alpha2`, retaining group and Kind `KeycloakApplication`. Its changed whole-application `Stopped` contract is explicit; there is no v1alpha1 conversion/adoption. Helm supplies package selection and retained static configuration, never run/stop or replica intent. The CR owns that intent durably. API defaults initialize a new CR once; static configuration and controller restarts must preserve it. The README precreates the complete CR with chosen intent through native `kubectl create` before installing the controller, then uses client-side Helm installation and updates. Release membership metadata permits adoption, not field-manager transfer. Runtime fields stay absent from stored release manifests. Static changes/removals use the previous and desired manifests; unchanged reapplication does not repair direct edits. Recovery retains direct withdrawal/activation and explicit restoration, not a single-writer restriction. The shared [SSA transition procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/how-to-bartlize.md#change-an-existing-ssa-release-to-client-side-updates) handles previously omitted static fields without changing CR identity or runtime intent.

`spec.running` controls the complete logical application. `spec.application.replicas` controls the desired number of Keycloak replicas while the application is enabled. With `spec.running: false`, whole-application stop dominates any positive replica count without erasing that count. With `spec.running: true` and `spec.application.replicas: 0`, only Keycloak is scaled to zero: the dedicated PostgreSQL database remains available, including for capture and diagnosis. That state must not be reported as whole-application `Stopped`.

The CR scale subresource targets `spec.application.replicas` for `kubectl scale keycloakapplication/keycloak`. Scaling the generated Deployment is not durable intent. Scaling or restarting a component must not change `spec.running` or awaken a stopped application.

Fresh installations default to `spec.running: true` and one Keycloak replica; those defaults apply only at creation. Routine stop, start, scaling, status and component restart require no chart acquisition, connection rendering or local installation-value edits. A replacement procedure must select its initial runtime intent before application execution; a stopped target must not briefly start through an unconditional creation default.

Whole-application `Stopped` means Keycloak, its dedicated PostgreSQL database and owned background execution have stopped, with ordinary access withdrawn and admission of new transition and backup work prevented. The controller remains available to observe intent and coordinate a later start; persistent state and diagnostic evidence are retained. Shared or external databases are outside this stop authority. A requested stop is not confirmation: status must not claim `Stopped` while owned work is still executing or its termination is unconfirmed.

Stop must safely drain or cancel already admitted initialization, migration, restore and backup work before stopping the database. Suspending a schedule alone does not stop an existing Job. A completion racing with stop must recheck current authority and cannot restart Keycloak, reopen access or re-admit background work. An interrupted or uncertain transition retains its failure boundary rather than becoming eligible for automatic replay when the application is enabled again.

Individual Keycloak and PostgreSQL restarts remain native workload operations, not a package-specific tandem restart. A Keycloak restart does not require restarting PostgreSQL; a PostgreSQL restart does not require a controller-ordered Keycloak restart. Native dependency reconnection and readiness still apply. Neither operation authorizes initialization, reconstruction or a change to durable running intent.

This target is installed on fresh target state, including replacement from a supported backup. There is no migration or adoption of the predecessor's CRs, generated Kubernetes resources, controller operation records or runtime overrides, and no compatibility shim. A replacement target receives explicitly selected new runtime intent; it must not blindly inherit a stopped source's intent. Sharing logical identity, static configuration or a recovery point does not share live runtime authority. Supported backup/data migration is required and is distinct from Kubernetes-state adoption.


### Replacement and update path

Replacement on independent target storage is the required package-update path. It uses source-independent reconstruction and native migration; there is no in-place package update, coordinator-state adoption or compatibility shim. The operator selects the destination package, not migration hops. For declared 26.6.1 → 26.6.2 and same-version transitions, native startup performs the work without intermediate artifacts. A changed package/image selection on existing bound storage is refused. Failed/uncertain work stays isolated; unsupported backup/data versions and downgrades are refused without initialization fallback.

Owned existing 26.6.1 data and verified restored 26.6.1/26.6.2 data enter the same [exclusive native startup boundary](internal/controller/recovery.go). Older supported state is classified `Transition`, never ordinary `Valid`. The [native admission guard](internal/native/transition.go) applies one supported-version rule, records one attempt under database exclusion and refuses replay even when an interrupted process has already advanced `migration_model` to the target version. The controller drains predecessor Pods, starts exactly one process, withholds ingress, and requires exclusive native readiness plus current running intent before recording completion. This admits native data, not predecessor CRs, Kubernetes resources or controller state.

Existing-data transition claims extend the owned database comment with a target-bound started/completed marker; completed recovery metadata remains intact beneath that marker. Restored-data admission retains its bound recovery record and startup claim. A PVC execution binding and sticky startup failure apply to both paths. Established same-version restarts remain ordinary native startup without backup access. The [focused qualification procedure](#native-transition-parity) exercises the implementation; native success, useful login, interruption and refusal results must be recorded against the exact candidate before claiming qualification. Existing operator instructions continue to require replacement for package updates.

Blue/green denotes sequential replacement placements, not concurrent active writers or automatic failover. Source and target may use separate namespaces such as `keycloak-blue` and `keycloak-green`, each with `KeycloakApplication/keycloak`, independent volumes and a namespace-local controller. They retain the same logical application identity and production hostname. Coexistence in one cluster requires a shared CRD compatible with every needed package/controller; namespace separation does not isolate CRD semantics. An incompatible API transition may require a new target cluster rather than conversion of old Kubernetes state.

For planned replacement, the operator withdraws source write authority, confirms drain, produces and verifies the final backup while PostgreSQL is still available, installs the target, checks useful application behavior, activates production access and finally retires remaining source resources. Retire the source earlier wherever necessary to prevent concurrent writers or external effects; a final backup cannot be taken after a full-stack stop has shut down its database. The target package neither discovers nor contacts nor retires its predecessor. It must reconstruct with independently retained artifacts, target configuration, protected inputs and backup access when the source is unavailable.

Internal restore completion and native readiness are not the operator's production-routing decision. Successful reconstruction needs no second technical restore-release command. The operator owns source isolation, production activation and handling a returning source or interrupted cutover, including disaster recovery, under the contract's [responsibility boundaries](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#responsibility-boundaries) and [service authority and promotion](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#service-authority-and-promotion). The package reports its own state and supplies ordinary stop and reconstruction; it neither proves predecessor exclusion nor makes system-wide returning-source or interrupted-production-activation exercises a prerequisite for package qualification.

The [maintainer procedures](#maintainer-procedures) qualify the standalone path and supplement the [contract evidence cases](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#supported-configuration-and-catalogue-evidence) with Keycloak-specific harnesses. Readiness alone is not application acceptance.

## Recovery and exclusion

Restic retrieves a recovery point; it does not restore PostgreSQL. The recovery Job verifies one selected archive and runs `pg_restore --exit-on-error --no-owner --no-acl`, then executes the generated SQL, target binding checks and completion record through one `psql --single-transaction --set=ON_ERROR_STOP=1` connection.

Advisory lock `748920164` protects capture and startup/transition admission in the owned database. Exclusion must live on the executing SQL connection: a separate monitoring connection cannot fence a surviving restore. CronJob concurrency policy, Job names and controller leader Leases cannot exclude manual/duplicate workers or already executing SQL.

The capture manifest's repository ID identifies its origin, not necessarily the destination repository after `restic copy`. Recovery binds the destination repository and selected destination snapshot while checking original capture identity and integrity. Requiring both repository IDs to match would break secondary recovery. Historical secondary-recovery results remain in private artifact custody; they are not a prerequisite for operating the package.

Recovery retains native Keycloak session semantics. The package neither invokes realm logout nor advances revocation cutoffs; completing reconstruction does not depend on privileged realm administration or an administration HTTP request. Authentication and authorization state is restored to the selected recovery point, including its session and credential state. Later security changes may be lost. Security-incident reconciliation belongs to the authorized operating procedure before activation, not a partial automatic session-reset guarantee. Operator administrator access remains necessary for acceptance and ongoing administration, not as a controller startup credential.

## Capture and publication

Online `pg_dump` needs PostgreSQL, not running Keycloak. The backup worker validates the dump, publishes `/keycloak.dump` and `/manifest.json`, then reads back the complete snapshot before issuing its JSON receipt. Streaming avoids loading a database dump into memory. Lost database exclusion or termination cancels native children.

A dedicated `keycloak-capture` PVC, sized from database storage rather than another operator choice, retains complete captures across publication failures. The next admitted backup publishes retained complete work before capturing current database state, so a final receipt never represents only an earlier failed publication. Include temporary capture capacity in planning. Both database and capture PVCs survive stop/uninstall until an explicit retention decision. Changes to these worker semantics require renewed exact-image qualification.

At most two 25-minute worker phases execute: retained publication, then fresh capture/publication. The backup Job's 55-minute deadline includes both and termination margin; a 30-minute Job could otherwise repeatedly kill the fresh phase after a valid retained publication. Concurrent work inserting another pending capture between phases is reported as a conflict, not an unbounded retry chain. Recovery Jobs retain their separate 30-minute deadline.

Native file locking excludes concurrent capture-volume mutation, including a canceled worker whose child has not exited yet. Completed capture becomes eligible by atomic rename to `pending`; verified publication retires that name atomically before file deletion. A later worker reclaims only abandoned temporary capture and retired directories under the same lock, never the pending point.

The controller-owned CronJob admits scheduled/manual capture. Already admitted Jobs retain their configuration when scheduling is suspended or the CronJob is removed. Backup failure must not stop a healthy application, override stop/routing intent or introduce repository access into normal restart.

Backup admission obeys running authority. Keycloak-only zero replicas permits capture; whole-application stop removes the CronJob without deleting admitted Jobs, drains work and never wakes PostgreSQL for backup. `Stopped` requires confirmed component/work termination. Failed or uncertain capture cannot authorize restart; publication failure alone neither stops a healthy enabled application nor overrides stop.

## Failure and re-entry

One-shot execution claims prevent replay after failed initialization, migration or recovery. A lost post-commit acknowledgement is not proof of completion: failed/missing recovery Jobs persist startup failure on the PVC even if SQL committed. Controller restart may observe an unambiguous result, but does not reconstruct uncertain success.

New running intent cannot clear that failure. Keep the target isolated with diagnostics and recover on independent empty storage. Same-target repair and Helm rollback cannot safely infer or reverse native data changes. In the target interface, transition failure is not an instruction to rewrite `spec.running` or the desired replica count: failure continues to block unsafe startup, and whole-application `Stopped` is reported only after its owned-component and work-drain requirements are met.

`RecoveryStartupInterrupted` means startup verification observed container termination or a nonzero restart count. It persists the PVC failure marker, reports failure, scales Keycloak to zero and withdraws ingress; a standalone record of `Restored` with `startupStarted: true` does not establish successful native startup. Preserve native process diagnostics before Pod removal, as required below.

## Ownership and isolation

The [CRD](chart/crds/keycloakapplications.yaml) records the API schema; the [input reference](README.md#helm-inputs-and-connections) owns static configuration and Secret bindings. Helm renders the static CR and controller/RBAC. The controller owns database/application workloads, Jobs, schedules and routing. The operator supplies the configured TLS Secret before installation, through separate certificate issuance or independently supplied certificate material. Traefik adopts Secret updates; native workers have no Kubernetes mutation authority.

Deployment selection resolves placement/package/static settings only. Runtime fields in service settings and operational overrides are rejected. Connection rendering uses static helpers, not previously calculated `resolved` output. Neither rendering nor a declared issuer creates realms or clients.

Secrets are read by explicit name, not through a namespace-wide informer. Backup and recovery workers receive the same repository-scoped append-only transport credential and independent Restic encryption password, plus the required database credentials; they never receive destructive repository authority. `readerSecret` and `writerSecret` remain operation bindings for the published workers, not permission roles, and both default to `keycloak-backup`. Native `rest-server --private-repos --append-only` supplies repository isolation and append-only protection with a username exactly matching the repository name; compatible external append-only endpoints may supply the same boundary. Maintenance uses separate filesystem access, not an application HTTP administrator credential. Restic locks coordinate cooperating clients, not malicious deletion.

Owner UID checks prevent foreign-resource adoption; labels are not authorization. Database/capture PVCs survive uninstall, but a new CR cannot adopt their binding. Restored database metadata receives a fresh target binding; source coordinator state is never adopted. Ingress maintenance requires preserved client addresses and no backend bypass. NetworkPolicy restricts Keycloak egress to its database, peers and DNS; SMTP/federation/custom remote effects are outside this stock isolated profile. The runbook checks additive policies and actual denial rather than claiming ingress restriction suppresses effects.

## Shared CRD and package compatibility

The namespace-local controllers share one cluster-scoped CRD. [Helm installs missing CRDs but does not upgrade or delete existing ones](https://helm.sh/docs/chart_best_practices/custom_resource_definitions/). The controller does not manage the CRD.

Each release declares compatible CRD/API revisions and native transitions. A pre-v1alpha2 source requires a new target cluster: no old served API, conversion, stored-object migration or adoption. Already-v1alpha2 coexistence still requires review of every installed controller against the shared definition; namespaces/colors do not isolate CRD semantics.

Leader election does not fence existing SQL. Restarting a controller within an installation must understand that installation's operation records or refuse before transition work; this does not require a replacement target to inherit predecessor controller state. CRD deletion removes CRs across namespaces and loses intent/evidence even when PVCs survive; it is not application cleanup.

## Maintainer procedures

Run from a source checkout. Live builds and application/database workloads use an authorized Hetzner worker and disposable synthetic data, not local Docker or Colima. Qualify the [README path](README.md), including its linked [recovery runbook](RECOVERY.md), with company-specific tooling unavailable and an operator-supplied backup repository; the harnesses below supplement that exercise.

Before startup qualification, arrange continuous private retention of native container logs and Pod/container state from before startup admission. Failure handling can scale Keycloak to zero and delete its Pod before a readiness wait expires; a post-timeout `kubectl logs deployment/keycloak` is insufficient. Preserve current and previous container logs, termination reason/exit code/restart count, CR and PVC operation state, recovery Job logs, events and relevant node/runtime logs, bound to CR/Pod UIDs, recovery point and exact artifacts. Verify collection before the exercise and independent retention before cleanup. Do not clear failure markers or replay failed targets to obtain a passing result.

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

Use an authorized disposable Linux worker and the selected exact candidate artifacts. This is qualification setup, not a new operator data-loading or package-update procedure. First run the database regressions above: they exercise supported/unsupported admission, foreign binding, sticky attempts after the model version advances, bound completion and preservation of earlier recovery evidence. They do not prove Keycloak migration or useful login.

Create one genuine 26.6.1 dataset using the immutable upstream source image in [RECOVERY](RECOVERY.md#recover-or-replace-a-deployment), PostgreSQL 17.6 and an unprivileged database-owning login. Create a realm, OIDC client and password-bearing user through native administration, complete a token login and retain realm/client/user IDs and signing key identity. Stop source Keycloak, leaving PostgreSQL available; capture one native dump and a complete format-1 recovery point from this same state. A truthfully identified native-dump fixture published through Restic can qualify transition admission when no compatible source package is available; it does not qualify package capture. Preserve that distinction from independently retained package-capture evidence. Keep the source stopped throughout the probe.

Prepare independent current-API candidate targets with explicit new intent, restricted access and no predecessor-resource adoption:

1. **Existing:** install a fresh target with `running: true` and application replicas zero, without backup configuration. Let the package provision and bind its empty owned database. Load the genuine native dump as qualification fixture data without changing its database comment, CR/PVC identity or package binding. Restore positive replica intent through `kubectl scale keycloakapplication/keycloak --replicas=1`. The controller must select `Transition`, drain predecessor execution and complete exclusive native startup without any repository access.
2. **Restored:** install another fresh target from the same complete recovery point using [RECOVERY](RECOVERY.md). Its ordinary startup must reconstruct and enter the same exclusive transition boundary, without a technical release command.
3. **Interrupted:** repeat each path on another independent target. Before native startup, hold `LOCK TABLE migration_model IN SHARE MODE` in a PostgreSQL transaction: this permits admission's version read but blocks native migration writes. For restored data, hold a `SHARE` lock on `pg_catalog.pg_class` while the recovery Job is admitted, stop its controller, release that lock and wait for the Job to finish; then acquire the model lock and restart the controller. This pauses actual execution without manufacturing recovery progress. Wait for the retained native started claim and a blocked native write, then intentionally stop the application; release the blocker only after the admitted process terminates. Restart the controller and explicitly start the application. Both paths must remain stopped/degraded with retained failure and no replay or ingress. A target-version value alone must not clear the attempt.
4. **Refusal and normal restart:** use disposable copies only to exercise unsupported older and newer model versions; require refusal with unchanged data and execution evidence. Synthetic model edits establish the package guard, not native version compatibility. On each successful genuine transition, restart Keycloak with backup access unavailable and require retained identity and useful login without restore or initialization.

For every successful path, compare the retained realm/client/user IDs and signing identity, complete a fresh native token or browser/OIDC login and verify its subject, then create and read back new application data. Exercise package capture and an independent subsequent restore preserving that new work. Keep the original older point latest until parity, interruption and refusal probes finish; publish subsequent work separately or afterward without requiring a change to an installed repository selection. Observe database target version, exclusive attempt/completion, Pod identities and ingress withholding separately; readiness alone is not application acceptance. Keep exact commands, artifacts and selected outcomes in the release evidence. Pending runtime results do not qualify the declared transition.


### Recovery harness

`tests/kc-a4.mjs` uses explicit `kc-a4-*` namespaces and verifies the API address. Select its protected fixture directory with `KC_A4_STATE` (default `.lab/kc-a4`):

| File | Required fixture inputs |
| --- | --- |
| `runtime.json` | `kubeconfig`, `server`, exact candidate `chart`, fixture `backupImage`, explicit `candidateRelease` matching that chart, and `repository` naming the supplied HTTPS ingress URL. Optional `source` selects a retained candidate source namespace; `fixturePath` identifies its native mounted repository; `namespacePrefix` selects fresh `kc-a4-*` target placements without deleting prior runs. Never inherit a historical release default. |
| `credentials.json` | `admin`, `user`, `restic` encryption password, and `transport`, a map from each repository name to its repository-scoped transport password. Backup and recovery share that credential. |
| `repository.crt` | Trusted repository CA certificate. |
| `source-values.json` | Candidate fixture's HTTPS `configuration.hostname`, database settings, bootstrap Secret name and ingress settings; not an old Helm runtime interface. |

Prepare ready **v1alpha2 candidate** source `kc-a4-source` with the same exact chart and trusted TLS Secret `kc-a4-tls`; retain its normalized static values as `<state>/kc-a4-source/installation.yaml`. Install the candidate CRD once before scenarios. Supply an initialized repository at `runtime.json.repository`, through its HTTPS ingress, with native private-repository append-only access for both backup and recovery. Each refusal fixture uses a separate repository named for its `kc-a4-*` namespace; provision matching bcrypt htpasswd users and retain their passwords in `credentials.json.transport` before those scenarios. The harness writes synthetic fixture contents through separate filesystem access, never through an HTTP administrator endpoint. Import images before running; retain private fixture setup/diagnostics outside Git. Old-API migration belongs in A5 on a separate source cluster.

For a controller OCI archive already transferred to a qualification node, set `CONTROLLER_ARCHIVE` to its verified absolute path and use a fully qualified import base:

```bash
k3s ctr images import --base-name ghcr.io/bartlapp/bartl-keycloak-controller \
  --digests --skip-digest-for-named "$CONTROLLER_ARCHIVE"
```

Use the corresponding repository base for other operating images. Verify actual container admission before starting stateful qualification; an image listing alone is insufficient. Unqualified auto-generated import names can leave an unusable CRI reference. This is local fixture preparation, not a reason to alter the qualified manifest or bypass registry/TLS checks.

Helm installation can attempt cluster-wide CRD replacement. That is not permission to overwrite an incompatible predecessor schema: old-API migration uses a separate target cluster and retains schema refusal plus unchanged active data/routing checks.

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

`ordinary` covers native scale, independent component restarts, whole-application stop including PostgreSQL, runtime ownership across static apply/controller restart, stopped-component restart non-awakening, Keycloak-zero capture, unreadable credentials and invalid replicas. `conflict` requires scheduled/manual native-lock refusal; `vanilla` checks trusted-HTTPS administration in both fresh branches. `interruption` retains catalog, duplicate-worker, interrupted restore, lost acknowledgement and independent retry checks. `stale` covers unchanged reconciliation/foreign binding; `unsupported` requires refusal without replay/data loss. Exact-artifact qualification also requires observation loss, retained capture/publication failure, stop during admitted backup/restore/migration, stale completion, fresh stopped creation and occupied-slot cases; these harnesses alone do not qualify every obligation.

Source-independent restore leaves the predecessor whole-stopped/controller-unavailable. `fallback` may reactivate it only for explicitly consequence-free synthetic tests; normal restore has no automatic source restart.

### Replacement migration harness

`tests/kc-a5.mjs` uses `kc-a5-*` namespaces. `KC_A5_STATE` holds `runtime.json`, `credentials.json` and `repository.crt` (default `.lab/kc-a5`). Credentials match A4. Runtime supplies target `kubeconfig`/`apiServer`, `baselineChart`, `candidateChart`, `candidateController`, `candidateKeycloak`, `candidateBackup`, `hostname`, allowed `adminIPv4` and explicit `candidateRelease` matching the selected candidate chart. Source preparation additionally requires independent old-API `sourceKubeconfig`/`sourceAPIServer`; target reconstruction uses retained source inputs and never contacts that API. Install the target CRD before the harness. `repository` is required and names the HTTPS ingress URL reachable independently from both clusters. Both harnesses check selected chart versions; A5 retains each historical source's Helm interface instead of treating it as the candidate API. Its source and target bind recovery and capture to the same repository-scoped Secret. Optional `namespacePrefix` selects fresh `kc-a5-*` target placements; the retained source and probe namespaces do not change.

Select `baselineRelease`/`sourceVersion` explicitly. Public released `0.8.0` with native `26.6.2` supplies old-API source → v1alpha2 same-version reconstruction. Historical `0.3.0`/26.6.1 source was located at archived commit `c2d6add24cfe016f286e0a7087d0faa6fe4cd495`; its old chart and operating images are absent from the current public registry. Rebuilding that exact source is a qualification fixture, not a reissued release or an operator dependency. Record the rebuilt image identities and retain a genuine recovery point for later transition qualification; never relabel 26.6.2 data or synthesize version metadata. Prepare source `kc-a5-tls` and the supplied HTTPS repository. Source preparation retains TLS/PVC comparison inputs and observed retirement before shutdown. Target `kc-a5-probe` supplies denied/backend checks. Hostname routing and source-host exclusion remain explicit operator actions, not assumptions inferred from a retained retirement receipt. Optional `sshConfig` selects external checks through host `k3s`; optional `base` overrides the URL.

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

`source` captures 26.6.1 with zero Keycloak/running PostgreSQL, then retires controller/database. `interruption` reconstructs independent candidate storage, blocks migration and checks controller restart, stop and persistent refusal. `replacement-upgrade` provides independent successful retry, preserving IDs, native sessions, configuration and exact images. `downgrade` refuses an old incompatible package on another empty target, checking active data/routing unchanged; it is not an in-place native downgrade test. `open` checks ordinary access, new work, another backup and reconstruction of that work. No scenario performs an in-place Helm package upgrade.

Run scenarios individually against their declared state; run interruption before independent successful replacement. The source/target access-routing switch uses the fixture's approved native infrastructure/DNS procedure. Never infer that installing the target changes public routing.

Record exact artifacts and exercised failure boundaries in the release evidence. Acceptance includes real login/use, new work and a subsequent usable backup; namespace separation alone does not prove host/provider-loss recovery.

During maintainer qualification of administrator-restricted recovery access, also probe forged forwarding headers from a denied address and direct-service, NodePort and alternate-ingress bypasses. They must not admit login or administration. These adversarial probes qualify the ingress enforcement; ordinary recovery still requires observed allowed-administrator access and denied ordinary access, preserved identities, useful behavior, new work and another usable backup through the runbook.

### Build, qualification and publication

1. Select the exact unused package version intended for publication before packaging; Helm's default latest selection excludes prereleases. A qualified prerelease remains that version: changing it to a stable version changes the chart bytes and requires a new candidate and qualification. Prefer promotion of retained artifacts: verify checksums and manifest digests; do not rebuild or repackage merely to publish. For new implementation, build the controller from `Dockerfile` and/or worker from `Backup.Dockerfile` for `linux/amd64` on an authorized Hetzner worker and update [manifest pins](chart/templates/_helpers.tpl). Never overwrite a released chart or image tag.
   Changes in shared `internal/native` affect both binaries: rebuild and pin both controller and backup images, including capture/recovery readers of native transition metadata. Exercise capture and subsequent reconstruction after transitions; controller-only success does not qualify the shared data interface.
2. Package `chart/crds/keycloakapplications.yaml`, bundled `examples/auth-playground` under `files/`, `LICENSE` and `NOTICE`. Retain committed source revision, source archive and chart checksum. Qualify these exact immutable artifacts through the README and its linked recovery runbook: first installation, routine operation on its recorded version, replacement restoring and migrating the latest matching backup, and refusal of unsupported transitions. Verify source/target CRD compatibility, preserved identities/data, new work and another usable backup. Source tests or registry transfer alone are not qualification.
3. Follow the shared [candidate custody, qualification and publication procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/how-to-bartlize.md#qualify-the-delivered-path), including its authorization and independent-retrieval requirements. The chart destination is `oci://ghcr.io/bartlapp/bartl-keycloak`; operating images remain in the `bartl-keycloak-controller` and `bartl-keycloak-backup` GHCR repositories. Preserve manifests without conversion. Verify public acquisition and installation through the package procedure matching that exact release. For a stable release, additionally check unversioned Helm selection; prereleases must be selected explicitly and must not displace latest stable.

See [GitHub registry instructions](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

Native references: [Keycloak database migration](https://www.keycloak.org/docs/latest/upgrading/index.html#_upgrade_db), [cache persistence and discovery](https://www.keycloak.org/server/caching), [CRD evolution](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/).
