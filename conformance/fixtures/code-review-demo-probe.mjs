// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { InMemoryRelay } from '../../packages/relay/dist/index.js';
import { isEncryptedEnvelopePayload } from '../../packages/core/dist/index.js';

const root = process.env.DEMO_TEST_ROOT;
const mode = process.env.DEMO_TEST_MODE;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.includes('keyring')) {
      console.error('DEMO_TEST_KEYCHAIN_USED');
      throw new Error('DEMO_TEST_KEYCHAIN_USED');
    }
    return next(specifier, context);
  },
});

const send = InMemoryRelay.prototype.send;
InMemoryRelay.prototype.send = function (envelope) {
  assert(isEncryptedEnvelopePayload(envelope.payload.payload));
  fs.appendFileSync(join(root, 'relay-events'), envelope.payload.eventType + '\n');
  return send.call(this, envelope);
};

if (mode === 'failure') {
  InMemoryRelay.prototype.register = () => {
    throw new Error('synthetic preparation failure');
  };
}

const rm = fs.rmSync;
fs.rmSync = (path, ...args) => {
  if (basename(path).startsWith('sealbridge-code-review-demo-')) {
    if (mode === 'cleanup-failure') throw new Error('synthetic removal failure');
    for (const side of ['alice', 'bob']) {
      const file = side + '.jsonl';
      if (fs.existsSync(join(path, file))) fs.copyFileSync(join(path, file), join(root, file));
    }
  }
  return rm(path, ...args);
};

const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  const result = read(path, ...args);
  if (
    mode === 'missing-reject' &&
    typeof path === 'string' &&
    path.endsWith('alice.jsonl') &&
    typeof result === 'string'
  )
    return result
      .split('\n')
      .filter((line) => !line.includes('"eventType":"VERIFY_REJECT"'))
      .join('\n');
  return result;
};

const answers = {
  'no-send': ['n'],
  'blank-send': [''],
  'no-result': ['y', 'n'],
  'blank-result': ['y', ''],
  'missing-reject': ['y', 'n'],
  interrupt: [],
}[mode];
if (answers) {
  Object.defineProperty(process.stdin, 'isTTY', { value: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: true });
  const readline = createRequire(import.meta.url)('node:readline/promises');
  readline.createInterface = () =>
    new (class extends EventEmitter {
      async question(prompt, { signal }) {
        process.stderr.write(prompt);
        if (mode === 'interrupt') {
          this.emit('SIGINT');
          signal.throwIfAborted();
        }
        assert(answers.length);
        return answers.shift();
      }
      close() {}
    })();
}
syncBuiltinESMExports();
