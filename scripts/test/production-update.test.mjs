import { configureTestEnvironment } from '../test-environment.mjs';
configureTestEnvironment();

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const source = new URL('../../production_setup/update.sh', import.meta.url);
const services = ['mongo', 'redis', 'server', 'system-monitor', 'client', 'nginx', 'backup-manager', 'certbot'];
const writers = ['nginx', 'certbot', 'server', 'client', 'system-monitor', 'backup-manager'];

async function runProcess(command, args, options) {
  const child = spawn(command, args, options);
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  return { code, output };
}

async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qlicker-update-'));
  const production = path.join(root, 'production setup');
  const bin = path.join(root, 'bin');
  await fs.mkdir(production);
  await fs.mkdir(bin);
  await fs.copyFile(source, path.join(production, 'update.sh'));
  await fs.writeFile(path.join(production, 'docker-compose.yml'), 'services: {}\n');
  // Compose is responsible for parsing this. The updater must never source it.
  await fs.writeFile(path.join(production, '.env'), 'MONGO_URI=private-test-secret\nprintf "ENV_WAS_EXECUTED"\n');
  const scenario = {
    services,
    running: services,
    replicas: ['api-one', 'api-two'],
    ...overrides,
  };
  await fs.writeFile(path.join(root, 'scenario.json'), JSON.stringify(scenario));
  await fs.writeFile(path.join(bin, 'docker'), `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(process.env.UPDATE_TEST_SCENARIO));
fs.appendFileSync(process.env.UPDATE_TEST_LOG, JSON.stringify(args) + '\\n');
const fail = () => process.exit(17);
if (args[0] === 'exec') {
  if (args.includes(scenario.failReplica)) fail();
  console.log('API ready');
} else if (args[0] === 'inspect') {
  console.log('fixture-container sha256:patched fixture-image:patched');
} else if (args[0] === 'compose') {
  const command = args.slice(7);
  const [action, ...rest] = command;
  if (action === 'config') {
    if (rest.includes('-q')) { if (scenario.fail === 'config') fail(); }
    else if (rest.includes('--services')) console.log(scenario.services.join('\\n'));
    else if (rest.includes('--images')) console.log((scenario.images || ['registry.example/qlicker:v2.0.0', 'redis:7.4.12-alpine']).join('\\n'));
    else throw new Error('Unexpected config command');
  } else if (action === 'up' && rest.includes('--help')) {
    console.log(scenario.oldCompose ? '--detach' : scenario.noUpPull ? '--wait --wait-timeout' : '--wait --wait-timeout --pull');
  } else if (action === 'ps') {
    if (rest.includes('--services')) console.log(scenario.running.join('\\n'));
    else if (rest.at(-1) === 'mongo') console.log(scenario.noMongo ? '' : 'existing-mongo');
    else if (rest.at(-1) === 'server') console.log(scenario.replicas.join('\\n'));
    else if (rest.at(-1) === 'nginx') console.log(scenario.noProxy ? '' : 'existing-nginx');
    else if (rest.includes('-q')) console.log('api-one\\napi-two\\nexisting-mongo');
  } else if (action === 'pull') {
    if (scenario.fail === 'pull') fail();
  } else if (action === 'stop') {
    if (scenario.fail === 'stop') fail();
  } else if (action === 'start') {
    if (scenario.failRecovery) fail();
  } else if (action === 'run') {
    if (scenario.noRunPull && rest.includes('--pull')) {
      console.error('unknown flag: --pull');
      fail();
    }
    if (scenario.fail === 'backup') fail();
  } else if (action === 'up') {
    if (scenario.fail === 'databases' && rest.at(-1) === 'redis') fail();
    if (scenario.fail === 'applications' && rest.at(-1) === 'system-monitor') fail();
    if (scenario.fail === 'proxy' && rest.at(-1) === 'nginx') fail();
    if (scenario.fail === 'background' && rest.at(-1) === 'certbot') fail();
  } else if (action === 'exec') {
    if (scenario.fail === 'backup' && rest.includes('backup-manager')) fail();
    if (scenario.fail === 'nginx-config' && rest.includes('nginx')) fail();
    if (scenario.fail === 'reload' && rest.includes('reload')) fail();
  } else throw new Error('Unexpected command: ' + command.join(' '));
} else throw new Error('Unexpected Docker invocation: ' + args.join(' '));
`, { mode: 0o755 });
  // The stub uses an absolute Node path; the actual updater must not invoke it.
  await fs.writeFile(path.join(bin, 'node'), '#!/bin/sh\necho HOST_NODE_USED >&2\nexit 99\n', { mode: 0o755 });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const log = path.join(root, 'calls.jsonl');
  const run = async (args = []) => {
    const result = await runProcess('bash', [path.join(production, 'update.sh'), ...args], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, UPDATE_TEST_SCENARIO: path.join(root, 'scenario.json'), UPDATE_TEST_LOG: log },
    });
    const calls = (await fs.readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const commands = calls.filter(call => call[0] === 'compose').map(call => call.slice(7));
    return { ...result, calls, commands };
  };
  return { root, production, run };
}

const updates = result => result.commands.filter(command => command[0] === 'up' && !command.includes('--help'));

test('infrastructure update works from production_setup alone and checks every replica before traffic resumes', async t => {
  const f = await fixture(t);
  const result = await f.run(['--infrastructure', '--timeout', '42']);
  assert.equal(result.code, 0, result.output);
  for (const call of result.calls.filter(call => call[0] === 'compose')) {
    assert.deepEqual(call.slice(0, 7), ['compose', '--project-directory', f.production, '--env-file', path.join(f.production, '.env'), '-f', path.join(f.production, 'docker-compose.yml')]);
  }
  const actions = result.commands.map(command => command[0]);
  assert.ok(actions.indexOf('pull') < actions.indexOf('stop'));
  assert.ok(actions.indexOf('stop') < actions.indexOf('run'));
  assert.ok(actions.indexOf('run') < result.commands.findIndex(command => command[0] === 'up' && command.includes('mongo')));
  assert.deepEqual(result.commands.find(command => command[0] === 'stop'), ['stop', ...writers]);
  assert.deepEqual(result.commands.find(command => command[0] === 'run'), [
    'run', '--rm', '--no-deps', '-T', '-e', 'BACKUP_RUNTIME=container', '--entrypoint', '/bin/sh',
    'backup-manager', '/scripts/backup.sh', '--label', 'manual',
  ]);
  const changed = updates(result);
  assert.deepEqual(changed.map(command => command.slice(command.indexOf('42') + 1)), [
    ['mongo', 'redis'], ['server', 'system-monitor'], ['client'], ['nginx'], ['backup-manager', 'certbot'],
  ]);
  for (const command of changed) {
    assert.ok(command.includes('--no-deps'));
    assert.ok(command.includes('--wait'));
    assert.ok(command.includes('never'));
    assert.ok(!command.includes('--force-recreate'), 'unchanged databases must not be forcibly replaced');
  }
  const probes = result.calls.filter(call => call[0] === 'exec');
  assert.deepEqual(probes.map(call => call[3]), ['api-one', 'api-two']);
  assert.ok(probes.every(call => call.includes('UPDATE_HEALTH_TIMEOUT=42')));
  const proxyStart = result.calls.findIndex(call => call.includes('up') && call.at(-1) === 'nginx');
  assert.ok(result.calls.indexOf(probes.at(-1)) < proxyStart);
  assert.ok(!result.commands.some(command => ['build', 'down', 'rm'].includes(command[0])));
  assert.doesNotMatch(result.output, /private-test-secret|ENV_WAS_EXECUTED|HOST_NODE_USED/);
  assert.match(result.output, /Update complete/);
});

for (const scenario of [{ fail: 'config' }, { oldCompose: true }, { noUpPull: true }, { noMongo: true }, { fail: 'pull' }, { services: services.filter(service => service !== 'backup-manager') }]) {
  test(`preflight/pull failure leaves production untouched: ${JSON.stringify(scenario)}`, async t => {
    const result = await (await fixture(t, scenario)).run(['--infrastructure']);
    assert.notEqual(result.code, 0);
    assert.ok(!result.commands.some(command => ['stop', 'start', 'run'].includes(command[0])));
    assert.equal(updates(result).length, 0);
    assert.doesNotMatch(result.output, /Update complete/);
  });
}

for (const failure of ['stop', 'backup']) {
  test(`${failure} failure resumes only previously running services without replacing containers`, async t => {
    const running = services.filter(service => service !== 'certbot' && service !== 'system-monitor');
    const result = await (await fixture(t, { fail: failure, running })).run(['--infrastructure']);
    assert.equal(result.code, 17, result.output);
    assert.deepEqual(result.commands.find(command => command[0] === 'start'), ['start', ...writers.filter(service => running.includes(service))]);
    assert.equal(updates(result).length, 0);
    assert.doesNotMatch(result.output, /Update complete/);
  });
}

test('backup failure stays a failure when restarting old services also fails', async t => {
  const result = await (await fixture(t, { fail: 'backup', failRecovery: true })).run(['--infrastructure']);
  assert.equal(result.code, 17);
  assert.match(result.output, /Could not restart all previous services/);
  assert.match(result.output, /\.env still describes the intended update/);
});

for (const scenario of [{ fail: 'databases' }, { fail: 'applications' }, { failReplica: 'api-two' }, { replicas: [] }]) {
  test(`failure before proxy readiness leaves traffic stopped and does not downgrade databases: ${JSON.stringify(scenario)}`, async t => {
    const result = await (await fixture(t, scenario)).run(['--infrastructure']);
    assert.notEqual(result.code, 0);
    assert.ok(!updates(result).some(command => command.at(-1) === 'nginx'));
    assert.ok(!result.commands.some(command => ['start', 'down', 'rm'].includes(command[0])));
    assert.match(result.output, /no automatic database downgrade/);
    assert.doesNotMatch(result.output, /Update complete/);
  });
}

for (const fail of ['proxy', 'nginx-config', 'background']) {
  test(`${fail} failure is reported as a failed update`, async t => {
    const result = await (await fixture(t, { fail })).run(['--infrastructure']);
    assert.equal(result.code, 17);
    assert.doesNotMatch(result.output, /Update complete/);
  });
}

test('--infrastructure --no-backup is an explicit opt-out but still stops writers and updates infrastructure', async t => {
  const result = await (await fixture(t)).run(['--infrastructure', '--no-backup']);
  assert.equal(result.code, 0, result.output);
  assert.ok(!result.commands.some(command => command[0] === 'run'));
  assert.ok(result.commands.some(command => command[0] === 'stop'));
  assert.equal(updates(result).length, 5);
});

for (const args of [['--build'], ['--unknown'], ['--timeout'], ['--timeout', '0'], ['--timeout', '-1'], ['--timeout', 'abc']]) {
  test(`invalid arguments fail before Docker is touched: ${args.join(' ')}`, async t => {
    const result = await (await fixture(t)).run(args);
    assert.equal(result.code, 1);
    assert.equal(result.calls.length, 0);
  });
}

test('help works without a configured deployment', async t => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.production, '.env'));
  const result = await f.run(['--help']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.output, /maintenance window/);
});

test('missing .env cannot start or change a deployment', async t => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.production, '.env'));
  const result = await f.run(['--infrastructure']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
});

test('the in-container probe retries HTTP failures and rejects missing Redis readiness', async t => {
  const result = await (await fixture(t)).run(['--infrastructure']);
  const script = result.calls.find(call => call[0] === 'exec').at(-1);
  let requests = 0;
  let rejectRedis = false;
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/api/v1/health');
    requests++;
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = requests === 1 ? 503 : 200;
    res.end(JSON.stringify({ status: 'ok', redis: !rejectRedis }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const probe = timeout => runProcess(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, PORT: String(server.address().port), UPDATE_HEALTH_TIMEOUT: String(timeout) },
  });
  assert.equal((await probe(3)).code, 0);
  assert.ok(requests >= 2);
  rejectRedis = true;
  const failed = await probe(1);
  assert.equal(failed.code, 1);
  assert.match(failed.output, /API readiness failed/);
});


test('usual --no-backup update only pulls and applies application images without a maintenance stop', async t => {
  const result = await (await fixture(t)).run(['--no-backup']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(result.commands.find(c => c[0] === 'pull'), ['pull', 'server', 'system-monitor', 'client']);
  assert.deepEqual(updates(result).map(c => c.slice(c.indexOf('180') + 1)), [['server', 'system-monitor'], ['client']]);
  assert.ok(updates(result).every(c => c.includes('--no-deps') && c.includes('never')));
  assert.ok(!result.commands.some(c => ['stop', 'start', 'run', 'restart', 'down'].includes(c[0])));
  const execs = result.commands.filter(c => c[0] === 'exec');
  assert.deepEqual(execs, [
    ['exec', '-T', 'client', 'nginx', '-t'], ['exec', '-T', 'client', 'nginx', '-s', 'reload'],
    ['exec', '-T', 'nginx', 'nginx', '-t'], ['exec', '-T', 'nginx', 'nginx', '-s', 'reload'],
  ]);
  const probes = result.calls.filter(c => c[0] === 'exec');
  assert.deepEqual(probes.map(c => c[3]), ['api-one', 'api-two']);
  const clientUpdate = result.calls.findIndex(c => c.includes('up') && c.at(-1) === 'client');
  assert.ok(result.calls.indexOf(probes.at(-1)) < clientUpdate);
  assert.match(result.output, /briefly interrupt requests/);
  assert.match(result.output, /Infrastructure image\/configuration changes are deferred/);
});

test('ordinary default takes an online backup using the existing backup container without stopping writers', async t => {
  const result = await (await fixture(t)).run([]);
  assert.equal(result.code, 0, result.output);
  const backupIndex = result.commands.findIndex(c => c[0] === 'exec' && c.includes('backup-manager'));
  assert.deepEqual(result.commands[backupIndex], ['exec', '-T', 'backup-manager', '/bin/sh', '/scripts/backup.sh', '--label', 'manual']);
  assert.ok(backupIndex < result.commands.findIndex(c => c[0] === 'up' && !c.includes('--help')));
  assert.ok(!result.commands.some(c => ['run', 'stop', 'start'].includes(c[0])));
  assert.match(result.output, /concurrent application writes are not paused/);
});

for (const scenario of [{ fail: 'pull' }, { noProxy: true }, { fail: 'backup' }]) {
  test(`ordinary pre-update failure leaves existing services running: ${JSON.stringify(scenario)}`, async t => {
    const result = await (await fixture(t, scenario)).run([]);
    assert.notEqual(result.code, 0);
    assert.equal(updates(result).length, 0);
    assert.ok(!result.commands.some(c => ['stop', 'start', 'run'].includes(c[0])));
    assert.doesNotMatch(result.output, /Update complete/);
  });
}

for (const scenario of [{ fail: 'applications' }, { failReplica: 'api-two' }, { fail: 'reload' }]) {
  test(`ordinary application/readiness/reload failure never replaces infrastructure: ${JSON.stringify(scenario)}`, async t => {
    const result = await (await fixture(t, scenario)).run(['--no-backup']);
    assert.notEqual(result.code, 0);
    assert.ok(!result.commands.some(c => ['stop', 'start', 'run'].includes(c[0])));
    assert.ok(!updates(result).some(c => c.some(a => ['mongo', 'redis', 'nginx', 'backup-manager', 'certbot'].includes(a))));
    assert.match(result.output, /Infrastructure was not replaced/);
    assert.doesNotMatch(result.output, /Update complete/);
  });
}

for (const image of ['redis', 'registry.example:5000/qlicker', 'redis:latest', 'redis:LATEST']) {
  test(`rejects unpinned image before pulling or modifying services: ${image}`, async t => {
    const f = await fixture(t, { images: [image] });
    const result = await f.run(['--no-backup']);
    assert.notEqual(result.code, 0);
    assert.match(result.output, /explicit non-latest tag/);
    assert.ok(result.commands.every(command => command[0] === 'config'));
  });
}

test('accepts explicit tags with registry ports and digest pins', async t => {
  const f = await fixture(t, { images: ['registry.example:5000/qlicker:v2.0.0', `redis@sha256:${'a'.repeat(64)}`] });
  const result = await f.run(['--no-backup']);
  assert.equal(result.code, 0, result.output);
});

// Older Compose releases expose --pull for up, but reject it for run.
test('infrastructure backup and update work when Compose run has no --pull option', async t => {
  const result = await (await fixture(t, { noRunPull: true })).run(['--infrastructure']);
  assert.equal(result.code, 0, result.output);
  const backup = result.commands.findIndex(command => command[0] === 'run');
  assert.ok(backup > result.commands.findIndex(command => command[0] === 'pull'));
  assert.ok(backup > result.commands.findIndex(command => command[0] === 'stop'));
  assert.ok(!result.commands[backup].includes('--pull'));
  assert.ok(result.commands[backup].includes('--no-deps'));
  assert.equal(updates(result).length, 5);
  assert.ok(updates(result).every(command => command.includes('--pull') && command.includes('never')));
  assert.match(result.output, /Backup completed successfully/);
  assert.match(result.output, /Update complete/);
});
