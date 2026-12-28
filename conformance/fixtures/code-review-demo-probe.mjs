// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

let demoRoot;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function pathString(path) {
  if (typeof path === 'string') return path;
  if (Buffer.isBuffer(path)) return utf8.decode(path);
  if (path instanceof URL) return fileURLToPath(path);
  throw new TypeError('Unsupported filesystem path');
}

function inside(parent, path) {
  const child = relative(parent, pathString(path));
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
}

const makeTemp = fs.mkdtempSync;
fs.mkdtempSync = (prefix, ...args) => {
  assert(!demoRoot);
  assert(inside(join(root, 'temp'), prefix));
  assert(basename(pathString(prefix)).startsWith('sealbridge-code-review-demo-'));
  demoRoot = makeTemp(prefix, ...args);
  if (mode === 'guard-paths') {
    const sentinel = join(root, 'home', 'identity-sentinel');
    for (const path of [sentinel, Buffer.from(sentinel), pathToFileURL(sentinel)]) {
      assert.throws(() => fs.writeFileSync(path, 'overwritten'), /Write outside demo directory/);
      assert.throws(() => fs.rmSync(path), /Write outside demo directory/);
    }
    assert.throws(() => fs.rmSync({ toString: () => sentinel }), /Unsupported filesystem path/);
    console.error('Blocked outside writes and removals for string, Buffer, and file URL paths');
  }
  return demoRoot;
};

function guardMutation(path) {
  const filename = pathString(path);
  assert(demoRoot && inside(demoRoot, filename), 'Write outside demo directory: ' + filename);
}
for (const name of ['mkdirSync', 'writeFileSync', 'appendFileSync', 'unlinkSync', 'rmdirSync']) {
  const original = fs[name];
  fs[name] = (path, ...args) => {
    const isOpenFile =
      typeof path === 'number' && ['writeFileSync', 'appendFileSync'].includes(name);
    if (!isOpenFile) guardMutation(path);
    return original(path, ...args);
  };
}
const rename = fs.renameSync;
fs.renameSync = (source, destination) => {
  guardMutation(source);
  guardMutation(destination);
  return rename(source, destination);
};
const open = fs.openSync;
fs.openSync = (path, flags, ...args) => {
  const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT;
  if (typeof flags === 'string' ? flags !== 'r' && flags !== 'rs' : flags & writeFlags)
    guardMutation(path);
  else guardRead(path);
  return open(path, flags, ...args);
};

for (const name of ['mkdtemp', 'mkdir', 'rm', 'rmdir', 'writeFile', 'appendFile', 'unlink']) {
  const original = fs.promises[name];
  fs.promises[name] = (path, ...args) => {
    guardMutation(path);
    return original(path, ...args);
  };
}

function guardRead(path) {
  assert(!inside(join(root, 'home'), path), 'Read from real settings');
}
for (const name of ['existsSync', 'lstatSync', 'statSync', 'readdirSync']) {
  const original = fs[name];
  fs[name] = (path, ...args) => {
    guardRead(path);
    return original(path, ...args);
  };
}

const send = InMemoryRelay.prototype.send;
InMemoryRelay.prototype.send = function (envelope) {
  assert(isEncryptedEnvelopePayload(envelope.payload.payload));
  fs.appendFileSync(join(demoRoot, 'relay-events'), envelope.payload.eventType + '\n');
  return send.call(this, envelope);
};

if (mode === 'failure') {
  InMemoryRelay.prototype.register = () => {
    throw new Error('synthetic preparation failure');
  };
}

const rm = fs.rmSync;
fs.rmSync = (path, ...args) => {
  guardMutation(path);
  if (basename(pathString(path)).startsWith('sealbridge-code-review-demo-')) {
    if (mode === 'cleanup-failure') guardMutation(join(root, 'home', 'identity-sentinel'));
    for (const file of ['alice.jsonl', 'bob.jsonl', 'relay-events']) {
      if (fs.existsSync(join(path, file))) fs.copyFileSync(join(path, file), join(root, file));
    }
  }
  return rm(path, ...args);
};

const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  if (typeof path !== 'number') guardRead(path);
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
