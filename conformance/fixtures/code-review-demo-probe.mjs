// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.DEMO_TEST_ROOT;
const mode = process.env.DEMO_TEST_MODE;
const { openSync, writeSync, closeSync, copyFileSync } = fs;
function note(filename, line) {
  const fd = openSync(join(root, filename), 'a');
  try {
    writeSync(fd, line + '\n');
  } finally {
    closeSync(fd);
  }
}

function blockNetwork(name) {
  return () => {
    note('network-attempts', name);
    throw new Error('Unexpected network operation: ' + name);
  };
}
globalThis.fetch = async () => blockNetwork('fetch')();
net.Socket.prototype.connect = blockNetwork('connect');
net.Server.prototype.listen = blockNetwork('listen');
for (const method of ['bind', 'connect', 'send']) {
  dgram.Socket.prototype[method] = blockNetwork('udp');
}
for (const resolver of [
  dns,
  dns.promises,
  dns.Resolver.prototype,
  dns.promises.Resolver.prototype,
]) {
  for (const method of Object.getOwnPropertyNames(resolver)) {
    if (/^(lookup|lookupService|resolve.*|reverse)$/.test(method))
      resolver[method] = blockNetwork('dns');
  }
}
syncBuiltinESMExports();

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.includes('keyring')) {
      console.error('DEMO_TEST_KEYCHAIN_USED');
      throw new Error('DEMO_TEST_KEYCHAIN_USED');
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (mode === 'local-name' && url.endsWith('/cli/dist/distribution.js'))
      return {
        format: 'module',
        source:
          "export const LOCAL_DISTRIBUTION = true; export const cliName = 'sealbridge-local';",
        shortCircuit: true,
      };
    return next(url, context);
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
  return demoRoot;
};

function guardMutation(path) {
  const filename = pathString(path);
  if (!demoRoot || !inside(demoRoot, filename)) {
    note('filesystem-attempts', 'write');
    throw new Error('Write outside demo directory: ' + filename);
  }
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
function guardFirst(api, methods, guard) {
  for (const method of methods) {
    const original = api[method];
    api[method] = (path, ...args) => {
      guard(path, ...args);
      return original(path, ...args);
    };
  }
}
for (const api of [fs, fs.promises]) {
  guardFirst(
    api,
    ['mkdtemp', 'mkdir', 'rm', 'rmdir', 'unlink', 'truncate', 'chmod'],
    guardMutation,
  );
  guardFirst(api, ['writeFile', 'appendFile'], (path) => {
    if (!(api === fs && typeof path === 'number')) guardMutation(path);
  });
  guardFirst(api, ['open'], guardOpen);
  guardFirst(api, ['copyFile', 'cp'], (source, destination) => {
    guardMutation(destination);
    guardRead(source);
  });
  guardFirst(api, ['rename', 'link'], (source, destination) => {
    guardMutation(source);
    guardMutation(destination);
  });
  guardFirst(api, ['readFile', 'readdir', 'stat', 'lstat', 'access'], (path) => {
    if (!(api === fs && typeof path === 'number')) guardRead(path);
  });
}
guardFirst(fs, ['openSync'], guardOpen);
guardFirst(fs, ['copyFileSync', 'cpSync'], (source, destination) => {
  guardMutation(destination);
  guardRead(source);
});
guardFirst(fs, ['renameSync', 'linkSync'], (source, destination) => {
  guardMutation(source);
  guardMutation(destination);
});
guardFirst(fs, ['createWriteStream'], guardMutation);
guardFirst(fs, ['createReadStream', 'accessSync'], guardRead);

function guardOpen(path, flags) {
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
  const writeFlags = O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND;
  if (typeof flags === 'string' ? !['r', 'rs', 'sr'].includes(flags) : flags & writeFlags)
    guardMutation(path);
  else guardRead(path);
}

function guardRead(path) {
  if (inside(join(root, 'home'), path)) {
    note('filesystem-attempts', 'read');
    throw new Error('Read from test settings directory');
  }
}
guardFirst(fs, ['existsSync', 'lstatSync', 'statSync', 'readdirSync'], guardRead);

function checkGuards() {
  const sentinel = join(root, 'home', 'identity-sentinel');
  const source = join(demoRoot, 'test-source');
  fs.writeFileSync(source, 'sample');
  const callback = (error) => {
    throw error ?? new Error('Unexpected filesystem access');
  };
  const operations = [
    (path) => fs.writeFileSync(path, 'sample'),
    (path) => fs.rmSync(path),
    (path) => fs.promises.open(path, 'w'),
    (path) => fs.writeFile(path, 'sample', callback),
    (path) => fs.mkdir(path, callback),
    (path) => fs.createWriteStream(path),
    (path) => fs.copyFile(source, path, callback),
    (path) => fs.promises.copyFile(source, path),
    (path) => fs.rename(source, path, callback),
    (path) => fs.promises.rename(source, path),
  ];
  for (const path of [sentinel, Buffer.from(sentinel), pathToFileURL(sentinel)]) {
    for (const operate of operations)
      assert.throws(() => operate(path), /Write outside demo directory/);
  }
  assert.throws(() => fs.rmSync({ toString: () => sentinel }), /Unsupported filesystem path/);
}

syncBuiltinESMExports();
const { InMemoryRelay } = await import('../../packages/relay/dist/index.js');
const { isEncryptedEnvelopePayload } = await import('../../packages/core/dist/index.js');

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
if (mode === 'guard-paths' || mode === 'guard-network') {
  const register = InMemoryRelay.prototype.register;
  InMemoryRelay.prototype.register = function (...args) {
    if (mode === 'guard-paths') checkGuards();
    else {
      void fetch('https://guard-test.invalid').catch(() => undefined);
      assert.throws(
        () => dns.lookup('guard-test.invalid', () => {}),
        /Unexpected network operation/,
      );
    }
    return register.apply(this, args);
  };
}

const rm = fs.rmSync;
fs.rmSync = (path, ...args) => {
  guardMutation(path);
  if (basename(pathString(path)).startsWith('sealbridge-code-review-demo-')) {
    if (mode === 'cleanup-failure') guardMutation(join(root, 'home', 'identity-sentinel'));
    for (const file of ['alice.jsonl', 'bob.jsonl', 'relay-events']) {
      if (fs.existsSync(join(path, file))) copyFileSync(join(path, file), join(root, file));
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
  'eof-send': [null],
  'no-result': ['y', 'n'],
  'blank-result': ['y', ''],
  'eof-result': ['y', null],
  'missing-reject': ['y', 'n'],
  interrupt: [],
  'process-interrupt': [],
}[mode];
if (answers) {
  Object.defineProperty(process.stdin, 'isTTY', { value: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: true });
  const readline = createRequire(import.meta.url)('node:readline');
  readline.createInterface = () =>
    new (class extends EventEmitter {
      pendingSignal;
      question(prompt, reply) {
        process.stderr.write(prompt);
        if (mode === 'interrupt') {
          this.emit('SIGINT');
          return;
        }
        if (mode === 'process-interrupt') {
          this.pendingSignal = setInterval(() => process.kill(process.pid, 'SIGINT'), 100);
          return;
        }
        assert(answers.length);
        const answer = answers.shift();
        if (answer === null) this.emit('close');
        else reply(answer);
      }
      close() {
        clearInterval(this.pendingSignal);
      }
    })();
}
syncBuiltinESMExports();
