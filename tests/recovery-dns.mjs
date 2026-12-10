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
  console.log('Recovery DNS shell syntax and 13 offline hosting.de fixtures passed.');
} finally {
  rmSync(dir, {recursive:true,force:true});
}
