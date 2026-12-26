// SPDX-License-Identifier: Apache-2.0
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const script = `
    try {
      require('node:net').connect({
        port: 443,
        host: 'relay-escape.invalid',
        lookup: (_host, _options, callback) => callback(new Error('SYNTHETIC_LOOKUP')),
      }).on('error', () => {
        process.exitCode = 2;
      });
    } catch (error) {
      if (error.code !== 'TEST_EXTERNAL_NETWORK_BLOCKED') throw error;
      console.log(error.message);
    }
  `;
it('blocks outbound sockets even with an explicit child environment', async () => {
  const args = ['-e', script];
  const options = { env: { SystemRoot: process.env.SystemRoot } };
  const expected = 'TEST_EXTERNAL_NETWORK_BLOCKED: relay-escape.invalid';
  const { stdout } = await promisify(execFile)(process.execPath, args, options);
  expect(stdout.trim()).toBe(expected);
  const sync = spawnSync(process.execPath, args, { ...options, encoding: 'utf8' });
  expect(sync.status, sync.stderr).toBe(0);
  expect(sync.stdout.trim()).toBe(expected);
});

it('preserves sync options with undefined arguments', () => {
  const options = {
    input: 'console.log(process.env.SEALBRIDGE_GUARD_PROBE)',
    encoding: 'utf8' as const,
    env: { SystemRoot: process.env.SystemRoot, SEALBRIDGE_GUARD_PROBE: 'preserved' },
  };
  expect.soft(spawnSync(process.execPath, undefined, options).stdout).toBe('preserved\n');
  expect(execFileSync(process.execPath, undefined, options)).toBe('preserved\n');
});

it('propagates the guard to a grandchild with a new environment', async () => {
  const launch = `
    const { execFileSync } = require('node:child_process');
    process.stdout.write(execFileSync(process.execPath, ['-e', ${JSON.stringify(script)}], {
      env: { SystemRoot: process.env.SystemRoot },
    }));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', launch]);
  expect(stdout.trim()).toBe('TEST_EXTERNAL_NETWORK_BLOCKED: relay-escape.invalid');
});

it('blocks DNS queries before invoking the operating system', async () => {
  const stub = fileURLToPath(new URL('./fixtures/child-network-dns-stub.cjs', import.meta.url));
  const script = `
    const assert = require('node:assert/strict');
    const dns = require('node:dns');
    const blocked = { code: 'TEST_EXTERNAL_NETWORK_BLOCKED' };
    assert.throws(() => dns.lookup('relay-escape.invalid', () => {}), blocked);
    assert.throws(() => dns.resolve4('relay-escape.invalid', () => {}), blocked);
    assert.throws(() => dns.lookupService('relay-escape.invalid', 443, () => {}), blocked);
    assert.rejects(dns.promises.lookup('relay-escape.invalid'), blocked).catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  await promisify(execFile)(process.execPath, ['--require', stub, '-e', script]);
});

it('blocks UDP before invoking the supplied lookup', async () => {
  const script = `
    const assert = require('node:assert/strict');
    const socket = require('node:dgram').createSocket({
      type: 'udp4',
      lookup(host, family, callback) {
        if (host === '127.0.0.1') callback(null, host, 4);
        else callback(new Error('SYNTHETIC_LOOKUP'));
      },
    });
    socket.bind(0, '127.0.0.1', () => {
      socket.send('probe', 443, 'relay-escape.invalid', error => {
        socket.close();
        assert.equal(error?.code, 'TEST_EXTERNAL_NETWORK_BLOCKED');
      });
    });
  `;
  await promisify(execFile)(process.execPath, ['-e', script]);
});
