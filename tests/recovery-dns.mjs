import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

// Exercise the documented native commands without network access or credentials.
const doc = readFileSync(new URL('../RECOVERY.md', import.meta.url), 'utf8');
const section = doc.split('#### 4. Route DNS, install and inspect reconstruction')[1]
  .split('Create the target CR')[0];
const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]);
const setup = blocks.find(block => block.includes('hostingde_request()'));
const update = blocks.find(block => block.includes('DNS_EXPECTED='));
assert.ok(setup && update);
const dir = mkdtempSync(join(tmpdir(), 'keycloak-dns-'));
try {
  const curl = join(dir, 'curl');
  writeFileSync(curl, `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const scenario = process.env.SCENARIO;
const args = process.argv.slice(2);
assert(!args.some(a => a.includes('fixture-operator-key')));
assert(args.includes('--fail') && args.includes('--max-time'));
const body = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.equal(body.authToken, 'fixture-operator-key');
const log = process.env.DNS_LOG;
fs.appendFileSync(log, JSON.stringify({method:args.at(-1).split('/').at(-1), body}) + '\\n');
const calls = fs.readFileSync(log, 'utf8').trim().split('\\n').map(JSON.parse);
if (scenario === 'http-error') process.exit(22);
if (scenario === 'json-error') { console.log(JSON.stringify({status:'error'})); process.exit(); }
const method = args.at(-1).split('/').at(-1);
if (method === 'recordsUpdate') {
  assert.deepEqual(body.recordsToAdd, []);
  assert.deepEqual(body.recordsToDelete, []);
  assert.deepEqual(body.recordsToModify, [{id:'record-1',name:'login.example.test',type:'A',ttl:300,content:'192.0.2.2'}]);
  console.log(JSON.stringify({status:'pending', response:{}}));
} else {
  assert.equal(method, 'zonesFind');
  assert.deepEqual(body.filter, {field:'zoneName',value:'example.test'});
  const written = calls.some(c => c.method === 'recordsUpdate');
  const readsAfterWrite = calls.slice(calls.findIndex(c => c.method === 'recordsUpdate') + 1).length;
  const pending = written && (scenario === 'timeout' || readsAfterWrite === 1);
  const record = {id:'record-1',name:'login.example.test',type:'A',ttl:300,
    content:written || scenario === 'matching' ? '192.0.2.2' : scenario === 'wrong-source' ? '192.0.2.9' : '192.0.2.1'};
  if (written && scenario === 'changed-id') record.id = 'record-other';
  const records = [record];
  if (scenario === 'multiple') records.push({...record,id:'record-2'});
  if (scenario === 'AAAA' || scenario === 'CNAME') records.push({...record,id:'conflict',type:scenario});
  console.log(JSON.stringify({status:'success',response:{totalEntries:scenario === 'ambiguous-zone' ? 2 : 1,
    data:[{zoneConfig:{name:'example.test',status:pending ? 'pending' : 'active'},records}]}}));
}
`, {mode:0o700});
  for (const scenario of ['replace', 'matching', 'multiple', 'AAAA', 'CNAME', 'wrong-source',
    'missing-source', 'ambiguous-zone', 'http-error', 'json-error', 'timeout', 'changed-id', 'explicit-zone']) {
    const log = join(dir, scenario + '.jsonl');
    writeFileSync(log, '');
    const script = `set -euo pipefail
export KC_HOST=login.example.test INGRESS_IPV4=192.0.2.2 VALUES=/fixture/installation.yaml
export HOSTINGDE_OPERATOR_API_KEY=fixture-operator-key
unset HOSTINGDE_API_KEY
unset DNS_ZONE
if [[ "$SCENARIO" == explicit-zone ]]; then DNS_ZONE=example.test; fi
sleep() { :; }
yq() {
  if [[ "$*" == *operations.dns* ]]; then
    if [[ "$SCENARIO" == missing-source ]]; then return 1; fi
    printf '%s\\n' 192.0.2.1
  else
    if [[ "$SCENARIO" == explicit-zone ]]; then printf '%s\\n' service.example.test
    else printf '%s\\n' example.test; fi
  fi
}
${setup}
${update}`;
    assert.equal(spawnSync('bash', ['-n'], {input:script,encoding:'utf8'}).status, 0);
    const result = spawnSync('bash', [], {input:script,encoding:'utf8',
      env:{...process.env,PATH:dir + ':' + process.env.PATH,SCENARIO:scenario,DNS_LOG:log}});
    const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    const writes = calls.filter(c => c.method === 'recordsUpdate');
    assert.equal(result.status === 0, ['replace', 'matching', 'explicit-zone'].includes(scenario), scenario + ': ' + result.stderr);
    assert.equal(writes.length, ['replace', 'timeout', 'changed-id', 'explicit-zone'].includes(scenario) ? 1 : 0, scenario);
    if (scenario === 'replace') assert.equal(calls.length, 4, 'pending must be followed by active readback');
    if (scenario === 'timeout' || scenario === 'changed-id') assert.equal(calls.length, 32, 'bounded readback');
  }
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
  console.log('Recovery DNS shell syntax and 13 offline hosting.de fixtures passed.');
} finally {
  rmSync(dir, {recursive:true,force:true});
}
