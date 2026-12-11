#!/usr/bin/env node
// Offline chart behavior: no cluster, registry, credentials or company tooling.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const chart = process.env.KC_CHART || fileURLToPath(new URL('../chart', import.meta.url));
const playgroundChart = process.env.KC_PLAYGROUND_CHART || fileURLToPath(new URL('../examples/auth-playground', import.meta.url));
const helm = process.env.HELM || 'helm';
const yq = process.env.YQ || 'yq';
const metadata = spawnSync(helm, ['show', 'chart', chart], {encoding: 'utf8'});
assert.equal(metadata.status, 0, metadata.stderr);
const chartVersion = metadata.stdout.match(/^version:\s*(\S+)/m)[1];
function render(values, {connections = false, release = 'keycloak', namespace = 'default', chartPath = chart, showOnly} = {}) {
  return spawnSync(helm, ['template', release, chartPath, '--namespace', namespace, '-f', '-', ...(connections ? ['--set-string', 'renderMode=connections'] : []), ...(showOnly ? ['--show-only', showOnly] : [])], {
    input: JSON.stringify(values), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
}
function documents(result) {
  assert.equal(result.status, 0, result.stderr);
  const parsed = spawnSync(yq, ['-o=json', '-I=0', '.'], {input: result.stdout, encoding: 'utf8'});
  assert.equal(parsed.status, 0, parsed.stderr);
  return parsed.stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
}
function application(values, options) {
  const docs = documents(render(values, options));
  const app = docs.find(d => d?.kind === 'KeycloakApplication');
  assert.ok(app, 'application must be rendered');
  return {spec: app.spec, docs};
}
function rejects(values, message, options) {
  const result = render(values, options);
  assert.notEqual(result.status, 0, 'invalid input rendered successfully');
  assert.match(result.stderr, message);
}
const base = () => ({installation: 'acme', dns: {root: 'acme.example'}, services: {keycloak: {}}});
let checks = 0;
function check(name, fn) { fn(); checks++; console.log('PASS ' + name); }

check('standalone input derives hostname and stable identity without backup', () => {
  const {spec} = application(base());
  assert.deepEqual(spec.identity, {installation: 'acme', instance: 'keycloak'});
  assert.equal(spec.configuration.hostname, 'https://login.acme.example');
  assert.equal(spec.backup, undefined);
});
check('v1alpha2 defaults runtime intent at creation and exposes native scale', () => {
  const crds = documents(spawnSync(helm, ['show', 'crds', chart], {encoding: 'utf8'}));
  const crd = crds.find(doc => doc?.kind === 'CustomResourceDefinition' && doc.spec.names.kind === 'KeycloakApplication');
  assert.ok(crd);
  assert.deepEqual(crd.spec.versions.map(version => [version.name, version.served, version.storage]), [['v1alpha2', true, true]]);
  const version = crd.spec.versions[0];
  const schema = version.schema.openAPIV3Schema.properties;
  assert.equal(schema.spec.properties.running.default, true);
  assert.deepEqual(schema.spec.properties.application.default, {});
  assert.equal(schema.spec.properties.application.properties.replicas.default, 1);
  assert.equal(schema.spec.properties.application.properties.replicas.minimum, 0);
  assert.equal(schema.status.properties.replicas.format, 'int32');
  assert.equal(schema.status.properties.selector.type, 'string');
  assert.deepEqual(version.subresources.scale, {
    specReplicasPath: '.spec.application.replicas',
    statusReplicasPath: '.status.replicas',
    labelSelectorPath: '.status.selector',
  });
});
check('static manifests support explicit creation before controller execution without owning runtime fields', () => {
  const values = base();
  const {spec, docs} = application(values, {namespace: 'green', showOnly: 'templates/application.yaml'});
  assert.equal(docs.length, 1);
  const app = docs[0];
  assert.equal(app.apiVersion, 'keycloak.bartl.sh/v1alpha2');
  assert.equal(app.metadata.labels['app.kubernetes.io/managed-by'], 'Helm');
  assert.equal(app.metadata.annotations['meta.helm.sh/release-name'], 'keycloak');
  assert.equal(app.metadata.annotations['meta.helm.sh/release-namespace'], 'green');
  assert.equal(Object.hasOwn(spec, 'running'), false);
  assert.equal(Object.hasOwn(spec.application ?? {}, 'replicas'), false);
  values.services.keycloak.hostname = 'changed.example';
  const next = application(values, {namespace: 'green'}).spec;
  assert.equal(Object.hasOwn(next, 'running'), false);
  assert.equal(Object.hasOwn(next.application ?? {}, 'replicas'), false);
  assert.equal(next.configuration.hostname, 'https://changed.example');
});
check('obsolete runtime Helm authorities are rejected instead of silently ignored', () => {
  for (const connections of [false, true]) {
    for (const service of [{running: false}, {replicas: 0}, {application: {replicas: 2}}]) {
      const values = base(); values.services.keycloak = service;
      rejects(values, /unknown/, {connections});
    }
    for (const field of ['running', 'replicas']) {
      const values = base(); values[field] = false;
      rejects(values, /schema|allowed|false/i, {connections});
      const selected = selection(); selected.operations.deployments.source[field] = field === 'running' ? false : 0;
      rejects(selected, /runtime intent/, {connections, namespace: 'source'});
    }
  }
});
check('release inventory accepts the selected artifact and rejects a different package', () => {
  const v = base(); v.services.keycloak.release = chartVersion;
  assert.equal(application(v).spec.packageRelease, chartVersion);
  documents(render(v, {connections: true}));
  v.services.keycloak.release = '0.5.1';
  for (const connections of [false, true]) assert.notEqual(render(v, {connections}).status, 0);
  v.services.keycloak.release = 0.6;
  rejects(v, /release must be string/);
});
check('HTTPS consumes supplied TLS Secrets even while application routing is withheld', () => {
  for (const enabled of [true, false]) {
    const v = base();
    v.services.keycloak = {hostname: 'accounts.example', ingress: {enabled, className: 'edge', tlsSecretName: 'accounts-tls'}};
    const {spec, docs} = application(v);
    assert.equal(docs.some(d => ['Issuer', 'ClusterIssuer', 'Certificate'].includes(d?.kind)), false);
    assert.equal(spec.configuration.hostname, 'https://accounts.example');
    assert.equal(spec.ingress.tlsSecretName, 'accounts-tls');
    const d = documents(render(v, {connections: true}))[0];
    assert.equal(d.services.keycloak.endpoints.https.hostname, 'accounts.example');
    assert.equal(d.services.keycloak.endpoints.https.url, 'https://accounts.example');
    assert.equal(d.services.keycloak.endpoints.https.ingressEnabled, enabled);
    assert.equal(Object.hasOwn(d.services.keycloak.endpoints.https, 'tlsManaged'), false);
    assert.deepEqual(d.credentials.bindings.keycloak.tls, {secretName: 'accounts-tls'});
    assert.deepEqual(d.credentials.requirements.keycloak.tls.sources, ['external', 'recovered']);
    v.services.keycloak.ingress.tlsSecretName = '';
    for (const connections of [false, true]) rejects(v, /tlsSecretName is required/, {connections});
  }
});
check('obsolete certificate settings are rejected in deployment and connection rendering', () => {
  for (const tls of [{}, {managed: false}, {managed: true}, {acmeServer: 'https://acme.example/directory'}]) {
    const v = base(); v.services.keycloak.tls = tls;
    for (const connections of [false, true]) rejects(v, /services.keycloak.tls is unknown/, {connections});
  }
});
check('explicit hostname wins; removing it restores current-domain derivation', () => {
  const v = base(); v.services.keycloak.hostname = 'accounts.example'; v.dns.root = 'changed.example';
  assert.equal(application(v).spec.configuration.hostname, 'https://accounts.example');
  delete v.services.keycloak.hostname;
  assert.equal(application(v).spec.configuration.hostname, 'https://login.changed.example');
  delete v.dns; v.services.keycloak.hostname = 'accounts.example';
  assert.equal(application(v).spec.configuration.hostname, 'https://accounts.example');
});
check('instance selection is independent of Helm release and ignores unrelated services', () => {
  const v = base(); v.instance = 'accounts'; v.services = {accounts: {hostname: 'accounts.example'}, keycloak: 'not selected', paperless: {foreign: true}};
  v.observed = {server: '192.0.2.1'}; v.infrastructure = {provider: 'external'};
  const {spec} = application(v);
  assert.equal(spec.identity.instance, 'accounts');
  assert.equal(spec.configuration.hostname, 'https://accounts.example');
  assert.equal(spec.observed, undefined);
});
check('false, map siblings and replacement lists survive static defaulting', () => {
  const v = base(); v.services.keycloak = {database: {size: '8Gi'}, ingress: {enabled: false, administratorSourceRanges: ['192.0.2.1/32'], controllerPodLabels: {custom: 'edge'}}};
  const {spec} = application(v);
  assert.equal(spec.application, undefined); assert.equal(spec.ingress.enabled, false);
  assert.equal(spec.database.size, '8Gi'); assert.equal(spec.database.secretName, 'keycloak-database');
  assert.deepEqual(spec.ingress.administratorSourceRanges, ['192.0.2.1/32']);
  assert.deepEqual(spec.ingress.controllerPodLabels, {'app.kubernetes.io/name': 'traefik', custom: 'edge'});
});
check('standalone repository maps to native backup without intermediate data', () => {
  const v = base(); v.services.keycloak.backup = {repository: 'rest:https://backup.example/acme/', suspend: false};
  const {spec} = application(v);
  assert.equal(spec.backup.repository, v.services.keycloak.backup.repository);
  assert.equal(spec.backup.readerSecret, 'keycloak-backup');
  assert.equal(spec.backup.writerSecret, spec.backup.readerSecret);
  assert.equal(spec.backup.suspend, false); assert.equal(spec.backup.enabled, undefined);
});
check('matching endpoint binding supplies repository and scoped secrets', () => {
  const v = base(); v.services.keycloak.backup = {endpoint: 'archive', readerSecret: 'override-reader'};
  v.resolved = {backup: {bindings: {keycloak: {enabled: true, endpoint: 'archive', repository: 'rest:https://backup.example/acme/', readerSecret: 'bound-reader', writerSecret: 'bound-writer'}, paperless: 'unrelated'}}};
  const {spec} = application(v);
  assert.equal(spec.backup.repository, v.resolved.backup.bindings.keycloak.repository);
  assert.equal(spec.backup.readerSecret, 'override-reader'); assert.equal(spec.backup.writerSecret, 'bound-writer');
});
check('documented cluster entry preserves the selected supplied cluster', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const entry = readme.split('## Select cluster access')[1]?.match(/```bash\n([\s\S]*?)\n```/)?.[1];
  assert(entry);
  const directory = mkdtempSync(join(tmpdir(), 'keycloak-cluster-entry-'));
  try {
    mkdirSync(join(directory, 'clusters/supplied-west'), {recursive: true});
    const entered = spawnSync('bash', ['-euc', `${entry}
test "$PWD" = "$WORK_DIR/clusters/$CLUSTER_ID"
test "$VALUES" = "$WORK_DIR/installation.yaml"
test "$KUBE_CONTEXT" = supplied-context
`], {encoding: 'utf8', env: {...process.env, WORK_DIR: directory,
      VALUES: join(directory, 'installation.yaml'), CLUSTER_ID: 'supplied-west', KUBE_CONTEXT: 'supplied-context'}});
    assert.equal(entered.status, 0, entered.stderr);
  } finally { rmSync(directory, {recursive: true, force: true}); }
});
check('documented composed selection resolves retained placement without a direct URL', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const section = readme.split('##### Select a composed Restic repository')[1]?.split('##### Supply repository credentials')[0];
  assert(section, 'normal backup inputs must offer an executable composed branch');
  const blocks = [...section.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(match => match[1]);
  assert.equal(blocks.length, 2, 'select provider, prepare it, then consume its declarations');
  const script = blocks.join('\n');
  const refresh = section.indexOf('#prepare-chart-backed-operations');
  assert(refresh > section.indexOf('RESTIC_CONNECTIONS='));
  assert(refresh < section.indexOf('BACKUP_REPOSITORY=$(yq'));
  const recovery = readFileSync(new URL('../RECOVERY.md', import.meta.url), 'utf8');
  const targetCheck = recovery.match(/^test "\$INSTANCE" = "\$SOURCE_INSTANCE"$/m)?.[0];
  assert(targetCheck, 'secondary selection must validate the normal target instance');
  const targetActivation = recovery.indexOf('cd "$TARGET_DIR"');
  const targetSelection = recovery.indexOf(targetCheck, targetActivation);
  const targetRender = recovery.indexOf('helm template', targetActivation);
  assert(targetSelection > targetActivation && targetSelection < targetRender);
  const directory = mkdtempSync(join(tmpdir(), 'keycloak-composed-inputs-'));
  try {
    for (const [placement, provider, repositoryName] of [
      ['restic', 'restic', 'keycloak'], ['restic', 'archive', 'keycloak'],
      ['backup-west', 'archive', 'identity-history'],
    ]) {
      const v = base();
      v.services.keycloak.backup = {schedule: '*/5 * * * *', timeZone: 'Europe/Berlin'};
      v.resolved = {backup: {bindings: {keycloak: {enabled: true, endpoint: 'previous',
        repository: 'rest:https://previous.example/keycloak/', readerSecret: 'retained-reader', writerSecret: 'retained-writer'}}}};
      v.deployments = {[placement]: {instance: provider, cluster: 'provider-cluster'},
        'keycloak-green': {instance: 'keycloak', cluster: 'target-cluster'}};
      const providerDir = join(directory, 'clusters/provider-cluster/applications', provider,
        ...(provider === placement ? [] : ['deployments', placement]));
      mkdirSync(providerDir, {recursive: true});
      const repository = 'rest:https://backup.example/declared-keycloak/';
      writeFileSync(join(providerDir, 'restic-connections.yaml'), JSON.stringify({
        backup: {providers: {[provider]: {repositories: {[repositoryName]: {repository}}}}},
      }));
      const values = join(directory, 'installation.yaml');
      writeFileSync(values, JSON.stringify(v));
      const result = spawnSync('bash', ['-euc', script], {
        encoding: 'utf8', env: {...process.env, WORK_DIR: directory, VALUES: values, INSTANCE: 'keycloak',
          RESTIC_DEPLOYMENT: placement, REPOSITORY_NAME: repositoryName},
      });
      assert.equal(result.status, 0, result.stderr);
      const parsed = spawnSync(yq, ['-o=json', '.', values], {encoding: 'utf8'});
      assert.equal(parsed.status, 0, parsed.stderr);
      const selected = JSON.parse(parsed.stdout);
      assert.equal(selected.services.keycloak.backup.repository, undefined);
      assert.equal(selected.services.keycloak.backup.endpoint, provider);
      assert.equal(selected.services.keycloak.backup.schedule, '*/5 * * * *');
      assert.equal(application(selected).spec.backup.repository, repository);
      assert.equal(selected.resolved.backup.bindings.keycloak.enabled, true);
      assert.equal(application(selected).spec.backup.readerSecret, 'retained-reader');
      assert.equal(application(selected).spec.backup.writerSecret, 'retained-writer');
      for (const callerInstance of [undefined, 'unrelated']) {
        writeFileSync(values, JSON.stringify(v));
        const env = {...process.env, WORK_DIR: directory, VALUES: values, SOURCE_INSTANCE: 'keycloak',
          RESTIC_DEPLOYMENT: placement, REPOSITORY_NAME: repositoryName};
        if (callerInstance === undefined) delete env.INSTANCE;
        else env.INSTANCE = callerInstance;
        // Model the ordinary target selector after cd/wait, not a recovery-specific alias.
        const target = v.deployments['keycloak-green'];
        const recoveryResult = spawnSync('bash', ['-euc', `
export INSTANCE="$TARGET_INSTANCE"
${targetCheck}
${script}
printf 'TARGET:%s' "$INSTANCE"
`], {encoding: 'utf8', env: {...env, TARGET_INSTANCE: target.instance}});
        assert.equal(recoveryResult.status, 0, recoveryResult.stderr);
        assert(recoveryResult.stdout.endsWith('TARGET:keycloak'), 'normal target activation must replace absent/stale caller context');
        const recovered = spawnSync(yq, ['-o=json', '.', values], {encoding: 'utf8'});
        assert.equal(recovered.status, 0, recovered.stderr);
        const updated = JSON.parse(recovered.stdout);
        assert.equal(updated.services.keycloak.backup.endpoint, provider);
        assert.equal(updated.resolved.backup.bindings.keycloak.repository, repository);
        assert.equal(updated.services[''], undefined);
        assert.equal(updated.services.unrelated, undefined);
      }
    }
  } finally { rmSync(directory, {recursive: true, force: true}); }
});
check('permanent cleanup captures installed bindings before uninstall without local declarations', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const capture = readme.match(/```bash\n(REMOVAL_APPLICATION=[\s\S]*?)\n```/)?.[1];
  const uninstall = readme.split('### Uninstall the deployment')[1]?.match(/```bash\n([\s\S]*?)\n```/)?.[1];
  assert(capture && uninstall);
  assert(readme.indexOf(capture) < readme.indexOf(uninstall));
  const directory = mkdtempSync(join(tmpdir(), 'keycloak-cleanup-inputs-'));
  try {
    const values = join(directory, 'installation.yaml');
    writeFileSync(values, JSON.stringify({services: {keycloak: {hostname: 'replacement.example', ingress: {tlsSecretName: 'replacement-tls'}}}}));
    const installedValues = base();
    installedValues.services.keycloak = {hostname: 'retired.example', ingress: {tlsSecretName: 'retired-tls'}};
    const installed = application(installedValues).docs.find(doc => doc.kind === 'KeycloakApplication');
    assert.equal(installed.spec.configuration.hostname, 'https://retired.example');
    const malformedOrigins = {
      bare: 'retired.example', http: 'http://retired.example', path: 'https://retired.example/realm',
      userinfo: 'https://user@retired.example', port: 'https://retired.example:443',
      invalidDNS: 'https://bad_label.example', empty: 'https://',
    };
    for (const scenario of ['installed', 'missing-host', 'missing-tls', 'unavailable', ...Object.keys(malformedOrigins)]) {
      const native = JSON.parse(JSON.stringify(installed));
      if (scenario in malformedOrigins) native.spec.configuration.hostname = malformedOrigins[scenario];
      if (scenario === 'missing-host') delete native.spec.configuration.hostname;
      if (scenario === 'missing-tls') delete native.spec.ingress.tlsSecretName;
      const result = spawnSync('bash', ['-euc', `
kubectl() {
  case " $* " in
    *" get keycloakapplication/keycloak -o json "*)
      [ "$SCENARIO" != unavailable ] || return 42
      printf '%s' "$NATIVE";;
    *" delete "*) printf 'DESTRUCTIVE\\n' >&2;;
  esac
}
helm() { printf 'DESTRUCTIVE\\n' >&2; }
${capture}
printf 'CAPTURE:%s|%s|%s\\n' "$DNS_HOST" "$TLS_HOST" "$TLS_SECRET"
${uninstall}
`], {encoding: 'utf8', env: {...process.env, KUBE_CONTEXT: 'retired-context', NS: 'retired-namespace',
        RELEASE: 'keycloak', INSTANCE: 'keycloak', INSTALL_DIR: directory, VALUES: values,
        NATIVE: JSON.stringify(native), SCENARIO: scenario, DNS_HOST: 'replacement.example', TLS_SECRET: 'replacement-tls'}});
      if (scenario === 'installed') {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /CAPTURE:retired\.example\|retired\.example\|retired-tls/);
        assert.match(result.stderr, /DESTRUCTIVE/);
      } else {
        assert.notEqual(result.status, 0);
        assert.doesNotMatch(result.stderr, /DESTRUCTIVE/);
      }
    }
  } finally { rmSync(directory, {recursive: true, force: true}); }
});
check('explicit distinct operation bindings survive deployment and declarations', () => {
  const v = base(); v.services.keycloak.backup = {repository: 'rest:https://backup.example/acme/', readerSecret: 'retained-recovery', writerSecret: 'retained-capture'};
  const {spec} = application(v);
  const d = documents(render(v, {connections: true}))[0];
  assert.equal(spec.backup.readerSecret, 'retained-recovery');
  assert.equal(spec.backup.writerSecret, 'retained-capture');
  assert.equal(d.credentials.bindings.keycloak.backupReader.secretName, spec.backup.readerSecret);
  assert.equal(d.credentials.bindings.keycloak.backupWriter.secretName, spec.backup.writerSecret);
});
check('operator recipes extract only unique declared backup Secret names', () => {
  const expressions = ['../README.md', '../RECOVERY.md'].flatMap(file =>
    [...readFileSync(new URL(file, import.meta.url), 'utf8').matchAll(/for name in \$\(yq -er '([^']+)' "\$INSTALL_DIR\/connections.yaml"\); do/g)].map(match => match[1]));
  assert.equal(expressions.length, 3, 'exercise every backup Secret creation recipe');
  for (const [bindings, expected] of [
    [{}, ['keycloak-backup']],
    [{readerSecret: 'retained-recovery', writerSecret: 'retained-capture'}, ['retained-recovery', 'retained-capture']],
  ]) {
    const v = base(); v.services.keycloak.backup = {repository: 'rest:https://backup.example/acme/', ...bindings};
    const declaration = render(v, {connections: true});
    assert.equal(declaration.status, 0, declaration.stderr);
    for (const expression of expressions) {
      const names = spawnSync(yq, ['-er', expression, '-'], {
        input: declaration.stdout, encoding: 'utf8', env: {...process.env, INSTANCE: 'keycloak'},
      });
      assert.equal(names.status, 0, names.stderr);
      const actual = names.stdout.trim().split('\n');
      assert(!actual.includes('null'), 'a missing binding must not become a Secret name');
      assert.deepEqual(actual, expected);
    }
  }
});
check('explicit disablement ignores malformed stale resolved data', () => {
  const v = base(); v.services.keycloak.backup = {enabled: false}; v.resolved = 'obsolete';
  assert.equal(application(v).spec.backup, undefined);
});
check('deployment rejects unresolved or contradictory backup choices', () => {
  for (const backup of [{enabled: true}, {endpoint: 'missing'}]) {
    const v = base(); v.services.keycloak.backup = backup; rejects(v, /requires|must supply/);
  }
  const v = base(); v.services.keycloak.backup = {repository: 'rest:https://one.example/app/'};
  v.resolved = {backup: {bindings: {keycloak: {repository: 'rest:https://two.example/app/'}}}};
  rejects(v, /conflicts/);
  v.services.keycloak.backup.endpoint = 'archive'; rejects(v, /either endpoint or repository/);
  v.services.keycloak.backup = {};
  v.resolved.backup.bindings.keycloak = {enabled: true}; rejects(v, /requires/);
});
check('selected owned typos, invalid types and unknown binding fields fail', () => {
  for (const service of [{hostnme: 'wrong.example'}, {database: {secreName: 'typo'}}, {application: {replicas: -1}}, {application: {replicas: 1.5}}, {backup: {enabled: 'false'}}, {ingress: {maintenance: true}}, {hostname: 'https://wrong.example'}]) {
    const v = base(); v.services.keycloak = service; rejects(v, /unknown|minimum|integer|boolean|required|format/);
  }
  const v = base(); v.resolved = {backup: {bindings: {keycloak: {repository: 'rest:https://backup.example/acme/', readerSecrt: 'typo'}}}}; rejects(v, /unknown/);
});
check('legacy service roots fail but shared backup policy is permitted', () => {
  const v = base(); v.backup = {defaultEndpoint: 'archive'}; application(v);
  v.backup.repository = 'rest:https://backup.example/acme/'; rejects(v, /schema|allowed|false/i);
  delete v.backup; v.identity = {installation: 'old', instance: 'old'}; rejects(v, /schema|allowed|false/i);
});
check('declarations work before resolution and emit no deployable resources', () => {
  const v = base(); v.services.keycloak.backup = {endpoint: 'archive'}; v.resolved = 'ignored';
  const docs = documents(render(v, {connections: true, release: 'inspection'}));
  assert.equal(docs.length, 1);
  const d = docs[0]; assert.equal(d.kind, undefined); assert.equal(d.apiVersion, undefined);
  assert.equal(d.services.keycloak.oidc.issuer, 'https://login.acme.example/realms/acme');
  assert.equal(d.backup.requests.keycloak.endpoint, 'archive');
  assert.deepEqual(d.credentials.requirements.keycloak.backupReader.keys, ['password', 'username', 'restPassword']);
  for (const role of ['backupReader', 'backupWriter']) {
    assert.equal(d.credentials.requirements.keycloak[role].access, 'append-only');
    assert.equal(d.credentials.requirements.keycloak[role].scope, 'repository');
  }
  assert.equal(d.credentials.bindings.keycloak.backupReader.secretName, 'keycloak-backup');
  assert.equal(d.credentials.bindings.keycloak.backupWriter.secretName, d.credentials.bindings.keycloak.backupReader.secretName);
  assert.equal(d.backup.requests.keycloak.readerSecret, d.backup.requests.keycloak.writerSecret);
  rejects(v, /resolved/);
});
check('declarations preserve implicit backup eligibility and explicit disablement', () => {
  const v = base();
  assert.equal(documents(render(v, {connections: true}))[0].backup.requests.keycloak.enabled, true);
  v.services.keycloak.backup = {enabled: false};
  const d = documents(render(v, {connections: true}))[0];
  assert.equal(d.backup.requests.keycloak.enabled, false);
  assert.equal(d.credentials.requirements.keycloak.backupReader, undefined);
});
check('empty optional bootstrap reference omits permissions and declaration bindings', () => {
  const v = base(); v.services.keycloak.bootstrapAdminSecret = '';
  const {spec, docs} = application(v);
  assert.equal(spec.bootstrapAdminSecret, undefined);
  const secretRule = docs.find(d => d?.kind === 'Role').rules.find(r => r.resources.includes('secrets'));
  assert.deepEqual(secretRule.resourceNames.sort(), ['keycloak-database', 'keycloak-database-admin']);
  const d = documents(render(v, {connections: true}))[0];
  assert.equal(d.credentials.bindings.keycloak.bootstrapAdmin, undefined);
});
check('native recovery declares no privileged administrator startup dependency', () => {
  const v = base();
  v.services.keycloak.backup = {repository: 'rest:https://backup.example/acme/'};
  const {spec, docs} = application(v);
  assert.equal(spec.recoveryAdminSecret, undefined);
  const secretRule = docs.find(d => d?.kind === 'Role').rules.find(r => r.resources.includes('secrets'));
  assert.deepEqual(secretRule.resourceNames.sort(), ['keycloak-bootstrap', 'keycloak-database', 'keycloak-database-admin']);
  const d = documents(render(v, {connections: true}))[0];
  assert.deepEqual(Object.keys(d.credentials.requirements.keycloak).sort(), ['backupReader', 'backupWriter', 'bootstrapAdmin', 'database', 'databaseAdmin', 'tls']);
  assert.equal(d.credentials.bindings.keycloak.recoveryAdmin, undefined);
});
check('removed recovery administrator input is rejected in both render modes', () => {
  const v = base(); v.services.keycloak.recoveryAdminSecret = 'obsolete-admin';
  for (const connections of [false, true]) rejects(v, /unknown/, {connections});
});
function selection() { return {
  ...base(), deployment: 'source',
  services: {
    'identity.provider': {
      ingress: {enabled: true, maintenance: true, administratorSourceRanges: ['192.0.2.1/32']},
      backup: {repository: 'rest:https://backup.example/acme/', suspend: true},
    },
    keycloak: 'unrelated', foreign: {unknown: true},
  },
  deployments: {
    source: {instance: 'identity.provider', namespace: 'source', release: 'keycloak', package: 'candidate'},
    target: {instance: 'identity.provider', namespace: 'target', release: 'keycloak', package: 'candidate'},
    foreign: 'unrelated',
  },
  packages: {candidate: {version: chartVersion, chart: 'local-candidate'}, foreign: null},
  operations: {deployments: {
    source: {ingressEnabled: false, maintenance: false, backupSuspend: false, recordedBy: 'operator'},
    target: {ingressEnabled: true, maintenance: true, backupSuspend: true},
    foreign: 'unrelated',
  }},
}; }
check('deployment static overrides select the stable dotted instance without consuming unrelated inputs', () => {
  const v = selection();
  const {spec} = application(v, {namespace: 'source'});
  assert.deepEqual(spec.identity, {installation: 'acme', instance: 'identity.provider'});
  assert.equal(spec.application, undefined);
  assert.equal(spec.ingress.enabled, false);
  assert.equal(spec.ingress.maintenance, false);
  assert.equal(spec.backup.suspend, false);
  const d = documents(render(v, {namespace: 'source', connections: true}))[0];
  assert.deepEqual(Object.keys(d.services), ['identity.provider']);
  assert.equal(d.services['identity.provider'].endpoints.https.ingressEnabled, false);
  assert.equal(d.backup.requests['identity.provider'].repository, spec.backup.repository);
  assert.ok(d.credentials.bindings['identity.provider']);
  v.instance = 'identity.provider';
  application(v, {namespace: 'source'});
});
check('absent deployment overrides inherit static service choices and then chart defaults', () => {
  const v = selection();
  for (const intent of [undefined, {}]) {
    if (intent === undefined) delete v.operations; else v.operations = {deployments: {source: intent}};
    const {spec} = application(v, {namespace: 'source'});
    assert.equal(spec.application, undefined);
    assert.equal(spec.ingress.enabled, true);
    assert.equal(spec.ingress.maintenance, true);
    assert.equal(spec.backup.suspend, true);
  }
  v.services['identity.provider'] = {};
  const {spec} = application(v, {namespace: 'source'});
  assert.equal(spec.application, undefined);
  assert.equal(spec.ingress.maintenance, false);
  assert.equal(spec.backup, undefined);
  delete v.deployment;
  v.instance = 'identity.provider';
  v.operations = 'not consumed without a deployment';
  assert.equal(application(v).spec.identity.instance, 'identity.provider');
  v.deployment = '';
  assert.equal(application(v).spec.identity.instance, 'identity.provider');
});
check('selected stable instance owns backup binding lookup and connection keys', () => {
  const v = selection();
  v.services['identity.provider'].backup = {endpoint: 'archive'};
  v.resolved = {backup: {bindings: {
    'identity.provider': {endpoint: 'archive', repository: 'rest:https://backup.example/stable/', readerSecret: 'stable-reader'},
    source: 'wrong deployment key', target: 'wrong deployment key', keycloak: 'wrong default key',
  }}};
  const {spec} = application(v, {namespace: 'source'});
  assert.equal(spec.backup.repository, 'rest:https://backup.example/stable/');
  assert.equal(spec.backup.readerSecret, 'stable-reader');
  assert.equal(spec.backup.suspend, false);
  const d = documents(render(v, {namespace: 'source', connections: true}))[0];
  assert.equal(d.backup.requests['identity.provider'].endpoint, 'archive');
  delete v.resolved.backup.bindings['identity.provider'];
  rejects(v, /matching resolved.backup.bindings/, {namespace: 'source'});
});
check('source and target resolution in one render cannot mutate shared values or leak intent', () => {
  const temp = mkdtempSync(join(tmpdir(), 'keycloak-chart-'));
  try {
    if (statSync(chart).isDirectory()) cpSync(chart, temp, {recursive: true});
    else {
      const unpack = spawnSync('tar', ['-xzf', chart, '--strip-components=1', '-C', temp], {encoding: 'utf8'});
      assert.equal(unpack.status, 0, unpack.stderr);
    }
    writeFileSync(join(temp, 'templates', 'isolation.yaml'), `
{{- $before := mustToJson .Values -}}
{{- $source := include "keycloak.service" . | fromYaml -}}
{{- $targetRoot := deepCopy . -}}
{{- $_ := set $targetRoot.Values "deployment" "target" -}}
{{- $_ := set $targetRoot.Release "Namespace" "target" -}}
{{- $target := include "keycloak.service" $targetRoot | fromYaml -}}
{{- $again := include "keycloak.service" . | fromYaml -}}
before: {{ $before | quote }}
after: {{ mustToJson .Values | quote }}
source: {{ mustToJson $source | quote }}
target: {{ mustToJson $target | quote }}
again: {{ mustToJson $again | quote }}
`);
    const d = documents(render(selection(), {namespace: 'source', chartPath: temp, showOnly: 'templates/isolation.yaml'}))[0];
    assert.equal(d.before, d.after);
    assert.equal(d.source, d.again);
    const source = JSON.parse(d.source), target = JSON.parse(d.target);
    assert.deepEqual([source.ingress.enabled, source.ingress.maintenance, source.backup.suspend], [false, false, false]);
    assert.deepEqual([target.ingress.enabled, target.ingress.maintenance, target.backup.suspend], [true, true, true]);
  } finally { rmSync(temp, {recursive: true, force: true}); }
});
check('every rendering mode rejects missing selected references and invocation mismatches', () => {
  const cases = [
    [v => { delete v.deployments; }, /deployments must be an object/],
    [v => { delete v.deployments.source; }, /deployments.source is required/],
    [v => { v.deployments.source = null; }, /deployments.source must be object/],
    ...['instance', 'namespace', 'release', 'package'].map(field => [v => { delete v.deployments.source[field]; }, new RegExp(`deployments.source.${field} is required`)]),
    [v => { delete v.services['identity.provider']; }, /services.identity.provider is required/],
    [v => { v.instance = 'keycloak'; }, /instance.*conflicts/],
    [v => { delete v.packages; }, /packages must be an object/],
    [v => { delete v.packages.candidate; }, /packages.candidate is required/],
    [v => { v.packages.candidate = null; }, /packages.candidate must be object/],
    [v => { delete v.packages.candidate.version; }, /packages.candidate.version is required/],
    [v => { v.packages.candidate.version = '0.6.1'; }, /packages.candidate.version selects/],
    [v => { v.deployments.source.namespace = 'other'; }, /does not match Helm namespace/],
    [v => { v.deployments.source.release = 'other'; }, /does not match Helm release/],
  ];
  for (const connections of [false, true]) for (const [change, message] of cases) {
    const v = selection(); change(v); rejects(v, message, {namespace: 'source', connections});
  }
});
check('selected consumed mapping and intent fields reject malformed values in every mode', () => {
  const changes = [
    v => { v.deployment = 3; },
    v => { v.deployments = []; },
    ...['instance', 'namespace', 'release', 'package'].flatMap(field => [null, '', 1].map(value => v => { v.deployments.source[field] = value; })),
    v => { v.packages.candidate.version = 7; },
    v => { v.operations = []; },
    v => { v.operations.deployments = []; },
    v => { v.operations.deployments.source = null; },
    ...['ingressEnabled', 'maintenance', 'backupSuspend'].flatMap(field => ['false', 0, null].map(value => v => { v.operations.deployments.source[field] = value; })),
  ];
  for (const connections of [false, true]) for (const change of changes) {
    const v = selection(); change(v);
    rejects(v, /schema|must be|minimum|maximum|too short|format|type/i, {namespace: 'source', connections});
  }
});
check('Playground accepts independent domains and DNS length boundaries', () => {
  for (const host of ['play.kc060.acme.fke.systems', 'auth.customer.example', 'xn--bcher-kva.example', 'a'.repeat(63) + '.example', Array(3).fill('a'.repeat(63)).concat('b'.repeat(61)).join('.')]) {
    const result = spawnSync(helm, ['template', 'auth-playground', playgroundChart, '-f', '-'], {
      input: JSON.stringify({host, tlsSecret: 'playground-tls', keycloakIPv4: '192.0.2.1'}), encoding: 'utf8',
    });
    const ingress = documents(result).find(d => d?.kind === 'Ingress');
    assert.equal(ingress.spec.rules[0].host, host);
    assert.deepEqual(ingress.spec.tls[0].hosts, [host]);
  }
});
check('Playground rejects malformed hosts before creating an ingress', () => {
  for (const host of ['', 'https://auth.example', 'auth.example/path', 'auth.example:443', '*.example', 'Auth.example', 'auth_name.example', '-auth.example', 'auth-.example', 'auth..example', 'auth.example.', '192.0.2.1', 'a'.repeat(64) + '.example', Array(3).fill('a'.repeat(63)).concat('b'.repeat(62)).join('.')]) {
    const result = spawnSync(helm, ['template', 'auth-playground', playgroundChart, '-f', '-'], {
      input: JSON.stringify({host, tlsSecret: 'playground-tls', keycloakIPv4: '192.0.2.1'}), encoding: 'utf8',
    });
    assert.notEqual(result.status, 0, `invalid host accepted: ${host}`);
    assert.equal(result.stdout, '', 'invalid host emitted resources');
  }
});
console.log(`${checks} chart behavior checks passed`);
