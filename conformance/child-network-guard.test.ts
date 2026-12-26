// SPDX-License-Identifier: Apache-2.0
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

it('blocks outbound sockets even with an explicit child environment', async () => {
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
  const args = ['-e', script];
  const options = { env: { SystemRoot: process.env.SystemRoot } };
  const expected = 'TEST_EXTERNAL_NETWORK_BLOCKED: relay-escape.invalid';
  const { stdout } = await promisify(execFile)(process.execPath, args, options);
  expect(stdout.trim()).toBe(expected);
  const sync = spawnSync(process.execPath, args, { ...options, encoding: 'utf8' });
  expect(sync.status, sync.stderr).toBe(0);
  expect(sync.stdout.trim()).toBe(expected);
});
