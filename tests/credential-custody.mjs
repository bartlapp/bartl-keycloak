import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const recovery = readFileSync(new URL('../RECOVERY.md', import.meta.url), 'utf8');
const custody = readme.split('#### Retain deployment passwords\n')[1].split('#### External backup inputs')[0];
const blocks = [...custody.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
const run = (script, env = {}, input) => spawnSync('bash', ['-c', script], {
  env: {...process.env, ...env}, input, encoding: 'utf8',
});

test('Keycloak selects deployment-owned password binding before shared generation and retrieval', t => {
  const dir = mkdtempSync(join(tmpdir(), 'keycloak-binding-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const values = join(dir, 'installation.yaml');
  writeFileSync(values, '{}');
  const env = {DEPLOYMENT: 'keycloak-green', WORK_DIR: '/fixture', INSTALL_DIR: '/fixture/target', VALUES: values};
  const result = run(`${blocks[0]}\nprintf '%s\\n' "$INPUT_ID" "$INPUT_OWNER_KIND" "$INPUT_OWNER_ID" "$INPUT_PURPOSE" "$INPUT_ENTRY" "$INPUT_FILE" "$SECRET_FORMAT"`, env, 'kc-db\n');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'kc-db', 'deployment', 'keycloak-green',
    'Keycloak database password', 'deployments/keycloak-green/keycloak/database-password',
    '/fixture/target/credentials/database/password', 'hex',
  ]);
  const retained = JSON.stringify({protectedInputs: {
    'kc-db': {owner: {kind: 'deployment', id: 'keycloak-green'},
      destination: {file: 'target/credentials/database/password'}, credential: {passEntry: 'chosen/nondefault/database'}},
  }});
  writeFileSync(values, retained);
  const resumed = run(`${blocks[0]}\nprintf '%s\\n' "$INPUT_ENTRY"`, env);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.stdout, 'chosen/nondefault/database\n');
  assert.equal(readFileSync(values, 'utf8'), retained, 'selection never rewrites retained bindings');
  assert.match(custody, /skipping its generic selection prompts/);
  assert.ok(custody.indexOf('Validate and retain the binding') < custody.indexOf('#generate-a-genuinely-new-secret'));
  assert.match(custody, /REQUIRED_INPUTS=\("\$INPUT_ID"\)/);
  assert.match(custody, /INPUT="\$INPUT_ID"/);
  assert.match(custody, /#import-an-existing-protected-file/);
  assert.match(custody, /If custody already exists, never regenerate/);
  assert.doesNotMatch(blocks[0], /openssl|pass insert|kubectl/);
  const metadata = readme.split('### Prepare the installation files\n')[1].split('#### Retain deployment passwords')[0];
  assert.doesNotMatch(metadata, /openssl|\/password/);
});

test('explicit short input IDs support maximum-length deployment keys', t => {
  const dir = mkdtempSync(join(tmpdir(), 'keycloak-long-id-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const values = join(dir, 'installation.yaml');
  writeFileSync(values, '{}');
  const deployment = 'k'.repeat(63);
  const env = {DEPLOYMENT: deployment, WORK_DIR: '/fixture',
    INSTALL_DIR: `/fixture/deployments/${deployment}`, VALUES: values};
  for (const role of ['database', 'database-admin', 'bootstrap']) {
    const script = blocks[0].replace('CREDENTIAL_ROLE=database\n', `CREDENTIAL_ROLE=${role}\n`);
    const result = run(`${script}\nprintf '%s\\n' "$INPUT_ID" "$INPUT_OWNER_ID"`, env, `kc-${role}\n`);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), [`kc-${role}`, deployment]);
  }
  assert.notEqual(run(blocks[0], env, `${'i'.repeat(64)}\n`).status, 0);
  const binding = {owner: {kind: 'deployment', id: deployment},
    destination: {file: `deployments/${deployment}/credentials/database/password`},
    credential: {passEntry: 'custom/entry'}};
  writeFileSync(values, JSON.stringify({protectedInputs: {first: binding, second: binding}}));
  assert.notEqual(run(blocks[0], env).status, 0, 'ambiguous authoritative lookup blocks use');
});

test('retirement removes dangling inventory without deleting encrypted custody', async t => {
  // The shared installation validator belongs to the coordinated sibling checkout.
  const validator = new URL('../../bartl-app/scripts/validate-installation.mjs', import.meta.url);
  if (!existsSync(validator)) return t.skip('shared installation validator checkout unavailable');
  const {validateInstallation} = await import(validator.href);
  const dir = mkdtempSync(join(tmpdir(), 'keycloak-retirement-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const values = join(dir, 'installation.yaml');
  const encrypted = join(dir, 'retained.gpg');
  writeFileSync(encrypted, 'retained encrypted fixture');
  const placement = {instance: 'keycloak', cluster: 'base', namespace: 'keycloak-blue', release: 'keycloak', package: 'keycloak'};
  const binding = {owner: {kind: 'deployment', id: 'retired'}, purpose: 'Database password',
    credential: {passEntry: 'custom/retained'}, destination: {file: 'retired/password'}};
  const record = {schemaVersion: 1, customer: 'acme', installation: 'production',
    credentials: {passStore: 'secrets'}, services: {keycloak: {}},
    providers: {cloud: {type: 'hetzner', scope: {project: 'acme'}, credentials: {environment: 'HCLOUD_TOKEN'}}},
    vms: {node: {provider: 'cloud', ownership: 'managed', configuration: {name: 'node', serverType: 'cpx32', location: 'hel1', image: 'debian-13'}}},
    clusters: {base: {management: 'self-managed', ownership: 'managed', nodes: {node: {role: 'server'}}, configuration: {distribution: 'k3s'}}},
    packages: {keycloak: {version: '1.0.0', chart: 'oci://ghcr.io/bartlapp/bartl-keycloak'}},
    deployments: {retired: placement, active: {...placement, namespace: 'keycloak-green'}},
    protectedInputs: {old: binding, continuing: {owner: {kind: 'service', id: 'keycloak'},
      purpose: 'Retained service access', credential: {passEntry: 'service/access'},
      consumers: [{kind: 'deployment', id: 'retired'}, {kind: 'deployment', id: 'active'}]},
      'sole-consumer': {owner: {kind: 'service', id: 'keycloak'}, purpose: 'Retained service credential',
        credential: {passEntry: 'service/sole-consumer'}, consumers: [{kind: 'deployment', id: 'retired'}]}}};
  assert.deepEqual(validateInstallation(record), {valid: true, errors: []});
  const release = readme.split('### Release a retired slot for reuse\n')[1].split('### DNS and infrastructure cleanup')[0];
  const script = [...release.matchAll(/```bash\n([\s\S]*?)```/g)][0][1];
  const guard = script.slice(script.indexOf('yq -o=json'), script.indexOf('kubectl'));
  const mutation = script.slice(script.indexOf("yq -i '"), script.indexOf('cd "$WORK_DIR'));
  const env = {DEPLOYMENT: 'retired', VALUES: values};
  writeFileSync(values, JSON.stringify(record));
  assert.equal(run(`set -euo pipefail\n${guard}\n${mutation}`, env).status, 0);
  const after = JSON.parse(run('yq -o=json . "$VALUES"', env).stdout);
  assert.deepEqual(validateInstallation(after), {valid: true, errors: []});
  assert.equal(after.protectedInputs.old, undefined);
  assert.deepEqual(after.protectedInputs.continuing.consumers, [{kind: 'deployment', id: 'active'}]);
  assert.equal(Object.hasOwn(after.protectedInputs['sole-consumer'], 'consumers'), false);
  assert.equal(after.protectedInputs['sole-consumer'].credential.passEntry, 'service/sole-consumer');
  assert.equal(readFileSync(encrypted, 'utf8'), 'retained encrypted fixture');
  record.protectedInputs.old.consumers = [{kind: 'deployment', id: 'active'}];
  writeFileSync(values, JSON.stringify(record));
  assert.notEqual(run(`set -euo pipefail\n${guard}\n${mutation}`, env).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(values, 'utf8')), record, 'continuing consumers block retirement before inventory deletion');
});

test('standalone native generation refuses acquired files and creates exact hex passwords', t => {
  const dir = mkdtempSync(join(tmpdir(), 'keycloak-custody-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const role of ['database', 'database-admin', 'bootstrap']) {
    mkdirSync(join(dir, 'credentials', role), {recursive: true});
  }
  const result = run(blocks[1], {INSTALL_DIR: dir});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  const files = ['database', 'database-admin', 'bootstrap'].map(role => join(dir, 'credentials', role, 'password'));
  const before = files.map(file => readFileSync(file, 'utf8'));
  for (const bytes of before) assert.match(bytes, /^[0-9a-f]{64}$/);
  assert.notEqual(run(blocks[1], {INSTALL_DIR: dir}).status, 0);
  assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), before);
  rmSync(files[2]);
  assert.notEqual(run(blocks[1], {INSTALL_DIR: dir}).status, 0);
  assert.equal(existsSync(files[2]), false, 'failure does not proceed to later roles');
});

test('recovery retains target custody and recovered provider secrets without regeneration', () => {
  const credentials = recovery.split('Use a different source/target cluster-namespace tuple')[1]
    .split('#### 4. Route DNS')[0];
  assert.match(credentials, /README.md#retain-deployment-passwords/);
  assert.match(credentials, /`database` and `database-admin` only/);
  assert.match(credentials, /On resumption reuse those acquired target credentials/);
  assert.match(credentials, /provider-created OIDC client secrets/);
  assert.match(credentials, /neither rotates the repository encryption key/);
  assert.ok(credentials.indexOf('Retain deployment passwords') < credentials.indexOf('create secret generic'));
  assert.doesNotMatch(credentials, /openssl rand/);
  const connections = readFileSync(new URL('../chart/templates/connections.yaml', import.meta.url), 'utf8');
  assert.match(connections, /"database".*"username" "password" "database"/);
  assert.match(connections, /"databaseAdmin".*"username" "password"/);
  assert.match(connections, /"bootstrapAdmin".*"username" "password"/);
});
