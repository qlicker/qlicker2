import { configureTestEnvironment } from '../test-environment.mjs';
configureTestEnvironment();

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

async function fixture(t, version = 'v2.0.0.e8') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qlicker-build-images-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'scripts'));
  await fs.mkdir(path.join(root, 'bin'));
  await fs.copyFile(new URL('../build-images.sh', import.meta.url), path.join(root, 'scripts/build-images.sh'));
  if (version !== null) await fs.writeFile(path.join(root, 'VERSION'), version + '\n');
  const log = path.join(root, 'docker.jsonl');
  await fs.writeFile(path.join(root, 'bin/docker'), `#!${process.execPath}
import fs from 'node:fs';
fs.appendFileSync(process.env.BUILD_TEST_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
`, { mode: 0o755 });
  return async args => {
    const result = spawnSync('bash', [path.join(root, 'scripts/build-images.sh'), ...args], {
      encoding: 'utf8', env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, BUILD_TEST_LOG: log },
    });
    const calls = await fs.readFile(log, 'utf8').then(data => data.trim().split('\n').map(JSON.parse), () => []);
    return { ...result, calls };
  };
}

test('build --push uses VERSION and only pushes those two release tags', async t => {
  const run = await fixture(t);
  const result = await run(['--registry', 'registry.example:5000/org', '--push', '--pull']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call[0]), ['build', 'build', 'push', 'push']);
  for (const [index, service] of ['server', 'client'].entries()) {
    const image = `registry.example:5000/org/qlicker-${service}:v2.0.0.e8`;
    assert.ok(result.calls[index].includes(image));
    assert.ok(result.calls[index].includes('--pull'));
    assert.deepEqual(result.calls[index + 2], ['push', image]);
  }
  assert.match(result.stdout, /SERVER_IMAGE=registry.example:5000\/org\/qlicker-server:v2.0.0.e8/);
  assert.ok(!JSON.stringify(result.calls).includes(':latest'));
});

test('explicit tag works without VERSION', async t => {
  const run = await fixture(t, null);
  const result = await run(['--tag', 'v2.1.0', '--app-version', '2.1.0']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 2);
  assert.ok(result.calls.every(call => call.includes('APP_VERSION=2.1.0')));
});

for (const [version, args] of [[null, []], ['latest', []], ['v2.0.0', ['--tag', 'latest']], ['v2.0.0', ['--tag', 'Latest']], ['v2.0.0', ['--tag', 'bad/tag']]]) {
  test(`invalid/missing release tag fails before Docker: ${JSON.stringify({ version, args })}`, async t => {
    const run = await fixture(t, version);
    const result = await run(args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /explicit release tag/);
    assert.deepEqual(result.calls, []);
  });
}
