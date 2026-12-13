import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

// Exercise the documented native commands without network access or credentials.
const doc = readFileSync(new URL('../RECOVERY.md', import.meta.url), 'utf8');
const section = doc.split('#### 4. Route DNS, install and inspect reconstruction')[1]
  .split('Create the target CR')[0];
assert.match(section, /base-k3s\/blob\/main\/README\.md#change-a-service-address/);
assert.match(section, /DNS_SOURCE_IPV4=\$\(KC_HOST=.*operations\.dns/);
assert.match(section, /\.operations\.dns\[strenv\(KC_HOST\)\]\.address = strenv\(INGRESS_IPV4\)/);
assert.doesNotMatch(section, /hostingde_request\(\)|recordsUpdate/,
  'Native hosting.de mechanics belong to the linked Base procedure');
const dir = mkdtempSync(join(tmpdir(), 'keycloak-dns-'));
try {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const sourceDNS = [...readme.split('### Prepare DNS\n')[1].split('### Prepare the installation files')[0]
    .matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1])
    .find(block => block.includes('AUTHORITIES=$(dig'));
  assert.ok(sourceDNS, 'source DNS retention must use the literal owning README block');
  const dig = join(dir, 'dig');
  writeFileSync(dig, `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
const scenario = process.env.SOURCE_SCENARIO;
fs.appendFileSync(process.env.SOURCE_DNS_LOG, JSON.stringify(args) + '\\n');
if (args[0] === '+short') {
  assert.deepEqual(args, ['+short', 'example.test', 'NS']);
  if (scenario !== 'no-authorities') console.log('ns1.example.test.\\nns2.example.test.');
  process.exit();
}
assert(['@ns1.example.test.', '@ns2.example.test.'].includes(args[0]));
assert.deepEqual(args.slice(1), ['login.example.test', 'A', '+norecurse', '+noall', '+comments', '+answer']);
if (scenario === 'dig-error') process.exit(9);
const second = args[0] === '@ns2.example.test.';
const status = scenario === 'nxdomain' ? 'NXDOMAIN' : scenario === 'servfail' ? 'SERVFAIL' : 'NOERROR';
const flags = scenario === 'non-authoritative' ? 'qr' : 'qr aa';
const ttl = scenario === 'zero-ttl' ? 0 : scenario === 'ttl-mismatch' && second ? 601 : 600;
const address = scenario === 'wrong-address' || scenario === 'second-wrong-address' && second ? '192.0.2.9' : '192.0.2.1';
console.log(';; ->>HEADER<<- opcode: QUERY, status: ' + status + ', id: 1');
console.log(';; flags: ' + flags + '; QUERY: 1, ANSWER: 1, AUTHORITY: 0, ADDITIONAL: 0');
if (scenario !== 'absent') {
  console.log('login.example.test. ' + ttl + ' IN A ' + address);
  if (scenario === 'multiple') console.log('login.example.test. 600 IN A 192.0.2.8');
  if (scenario === 'alias') console.log('login.example.test. 600 IN CNAME other.example.test.');
}
`, {mode:0o700});
  const sourceScenarios = ['verified', 'new-record', 'explicit-zone', 'absent', 'multiple', 'alias', 'wrong-address',
    'second-wrong-address', 'non-authoritative', 'nxdomain', 'servfail', 'zero-ttl',
    'ttl-mismatch', 'no-authorities', 'dig-error'];
  for (const scenario of sourceScenarios) {
    const values = join(dir, 'source-installation.json');
    const log = join(dir, 'source-dns.jsonl');
    const retained = {
      dns: {root:'service.example.test', provider:'dns'},
      providers: {dns:{type:'hostingde',scope:{zone:'example.test'}}},
      operations: {dns:{
        'login.example.test':{type:'A',address:'192.0.2.99',ttl:900,provider:'dns',ownership:'managed'},
        'other.example.test':{type:'A',address:'192.0.2.8',ttl:1200},
      }},
      services: {unrelated:{hostname:'keep.example.test'}},
    };
    if (scenario === 'new-record') delete retained.operations.dns['login.example.test'];
    if (scenario === 'explicit-zone') delete retained.providers.dns.scope.zone;
    const before = JSON.stringify(retained);
    writeFileSync(values, before);
    writeFileSync(log, '');
    const result = spawnSync('bash', ['-c', sourceDNS], {encoding:'utf8',
      env:{...process.env,PATH:dir + ':' + process.env.PATH,VALUES:values,
        KC_HOST:'login.example.test',INGRESS_IPV4:'192.0.2.1',SOURCE_SCENARIO:scenario,SOURCE_DNS_LOG:log,
        DNS_ZONE:scenario === 'explicit-zone' ? 'example.test' : ''}});
    const accepted = ['verified', 'new-record', 'explicit-zone'].includes(scenario);
    assert.equal(result.status === 0, accepted, scenario + ': ' + result.stderr);
    if (accepted) {
      const observed = spawnSync('yq', ['-o=json','.',values], {encoding:'utf8'});
      assert.equal(observed.status, 0, observed.stderr);
      retained.operations.dns['login.example.test'] ??= {type:'A'};
      retained.operations.dns['login.example.test'].address = '192.0.2.1';
      retained.operations.dns['login.example.test'].ttl = 600;
      assert.deepEqual(JSON.parse(observed.stdout), retained,
        'retain actual authoritative TTL, preserving ownership/provider and unrelated fields');
      assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 3,
        'discover authorities, then require both direct authoritative observations');
    } else assert.equal(readFileSync(values, 'utf8'), before, 'failed verification must not mutate inventory');
  }
  console.log('Source DNS retention: 15 offline authoritative-answer fixtures passed.');
  console.log('Recovery DNS handoff preserves source binding and links shared native mechanics.');
} finally {
  rmSync(dir, {recursive:true,force:true});
}
