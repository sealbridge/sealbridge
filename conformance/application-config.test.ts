import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { autoAcceptPolicy } from '../packages/core/src/auto-accept.js';
import {
  createApplicationConfig,
  readApplicationConfig,
  setApplicationAutoAccept,
  setApplicationKeyStore,
  setApplicationLocalPcExecution,
  validateApplicationConfig,
} from '../packages/runtime/src/application-config.js';
import type { ApplicationConfigOptions } from '../packages/runtime/src/application-config.js';
import { resolveDataRoot } from '../packages/runtime/src/local-identity.js';
import {
  DEFAULT_PUBLIC_RELAY,
  selectApplicationRelay,
} from '../packages/runtime/src/relay-selection.js';
import { InMemoryRelay } from '../packages/relay/src/index.js';

const roots: string[] = [];
function fixture(): ApplicationConfigOptions {
  const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'sealbridge-config-'));
  roots.push(home);
  return { home, env: { SEALBRIDGE_DATA_DIR: join(home, 'data') } };
}
function put(options: ApplicationConfigOptions, raw: string) {
  fs.mkdirSync(resolveDataRoot(options), { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(resolveDataRoot(options), 'config.json'), raw, { mode: 0o600 });
}
const first = 'https://one.example/relay';
const second = 'https://two.example';
const config = { version: 1, relays: [first, second] };
const pause = (milliseconds: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
async function raceKeyStore(options: ApplicationConfigOptions, values: Array<'file' | 'keychain'>) {
  const moduleUrl = pathToFileURL(resolve('packages/runtime/dist/application-config.js')).href;
  const root = resolveDataRoot(options);
  const home = options.home!;
  const lock = join(root, '.config.lock');
  const go = join(home, 'go');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.writeFileSync(lock, '', { mode: 0o600 });
  const entered = values.map((_, index) => join(home, `entered-${index}.txt`));
  const outputs = values.map((_, index) => join(home, `result-${index}.txt`));
  const pending = Promise.all(
    values.map((keyStore, index) => {
      const script = `import {setApplicationKeyStore} from ${JSON.stringify(moduleUrl)};
      import {existsSync, writeFileSync} from 'node:fs';
      const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      writeFileSync(${JSON.stringify(entered[index])}, 'ready');
      while (!existsSync(${JSON.stringify(go)})) pause(5);
      try {
        const config = setApplicationKeyStore(${JSON.stringify(keyStore)}, ${JSON.stringify(options)});
        writeFileSync(${JSON.stringify(outputs[index])}, config.keyStore === ${JSON.stringify(keyStore)} ? 'SET' : 'MISMATCH');
      } catch (error) { writeFileSync(${JSON.stringify(outputs[index])}, error.message); }`;
      return promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]);
    }),
  );
  const started = Date.now();
  while (entered.some((path) => !fs.existsSync(path))) {
    if (Date.now() - started > 15000) throw new Error('KEY_STORE_CHILDREN_TIMEOUT');
    pause(10);
  }
  fs.writeFileSync(go, '1');
  pause(300);
  fs.rmSync(lock, { force: true });
  await pending;
  return outputs.map((output) => fs.readFileSync(output, 'utf8'));
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('application config validation', () => {
  it('accepts scalar and list forms, normalizes and deduplicates in order, and retains future fields', () => {
    expect(validateApplicationConfig({ version: 1, relay: first + '/' })).toEqual({
      version: 1,
      relays: [first],
    });
    expect(validateApplicationConfig({ version: 1, relay: first, relays: [first + '/'] })).toEqual({
      version: 1,
      relays: [first],
    });
    expect(
      validateApplicationConfig({
        version: 1,
        relays: [first + '///', second, first],
        setup: { host: 'example' },
      }),
    ).toEqual({ ...config, setup: { host: 'example' } });
    expect(
      validateApplicationConfig({ version: 1, relays: ['HTTPS://ONE.EXAMPLE:443/relay/', second] }),
    ).toEqual(config);
  });
  it.each([
    null,
    [],
    'value',
    {},
    { version: 1 },
    { version: 1, relays: [] },
    { version: 1, relays: first },
    { version: 1, relay: 1 },
    { version: 1, relays: [first, null] },
    { version: 1, relays: [''] },
    { version: 1, relays: [first, 'not a URL'] },
    { version: 1, relays: Array(9).fill(first) },
    ...[
      'https://user:pass@one.example',
      first + '?x=1',
      first + '#fragment',
      first + '?',
      first + '#',
    ].map((url) => ({ version: 1, relays: [first, url] })),
  ])('rejects malformed config %#', (value) => {
    expect(() => validateApplicationConfig(value)).toThrow(
      value && typeof value === 'object' && !Array.isArray(value) && !('version' in value)
        ? 'APP_CONFIG_UNSUPPORTED_VERSION'
        : 'APP_CONFIG_INVALID',
    );
  });
  it.each([undefined, 0, 2, '1'])('rejects unsupported version %s', (version) => {
    expect(() => validateApplicationConfig({ version, relays: [first] })).toThrow(
      'APP_CONFIG_UNSUPPORTED_VERSION',
    );
  });
  it.each([{ relays: [second] }, { relays: [first, second] }])(
    'rejects contradictory scalar/list forms %j',
    ({ relays }) => {
      expect(() => validateApplicationConfig({ version: 1, relay: first, relays })).toThrow(
        'APP_CONFIG_CONFLICT',
      );
    },
  );
  it('bounds entries before deduplication and counts URL bytes', () => {
    expect(validateApplicationConfig({ version: 1, relays: Array(8).fill(first) }).relays).toEqual([
      first,
    ]);
    const exact = 'https://one.example/' + 'x'.repeat(2048 - 'https://one.example/'.length);
    expect(validateApplicationConfig({ version: 1, relays: [exact] }).relays).toEqual([exact]);
    for (const url of [
      exact + 'x',
      'https://one.example/' + 'あ'.repeat(677),
      'https://one.example/' + 'あ'.repeat(300),
    ])
      expect(() => validateApplicationConfig({ version: 1, relays: [url] })).toThrow(
        'APP_CONFIG_INVALID',
      );
  });
  it('validates every endpoint using the existing policy without fetch or DNS', () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('network accessed');
    });
    for (const url of [
      'ftp://one.example',
      'http://127.0.0.1:8787',
      'http://169.254.169.254',
      'http://0.0.0.0',
    ])
      expect(() => validateApplicationConfig({ version: 1, relays: [first, url] })).toThrow(
        'SSRF_BLOCKED_RELAY_URL',
      );
    expect(
      validateApplicationConfig(
        { version: 1, relays: ['http://127.0.0.1:8787'] },
        { allowPrivateRelay: true },
      ).relays,
    ).toEqual(['http://127.0.0.1:8787']);
    expect(() =>
      validateApplicationConfig(
        { version: 1, relays: [first, 'http://169.254.169.254'] },
        { allowPrivateRelay: true },
      ),
    ).toThrow('SSRF_BLOCKED_RELAY_URL');
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('application config storage', () => {
  it('returns a fresh default without creating a data root or identity', () => {
    const options = fixture();
    expect(readApplicationConfig(options)).toEqual({ version: 1, relays: [DEFAULT_PUBLIC_RELAY] });
    expect(fs.existsSync(resolveDataRoot(options))).toBe(false);
  });
  it.each([
    ['win32', 'C:\\data space', 'C:\\data space\\config.json'],
    ['darwin', '/data space', '/data space/config.json'],
    ['linux', '/data space', '/data space/config.json'],
  ] as const)('uses platform paths with injected I/O on %s', (platform, root, path) => {
    const missing = vi.fn(() => {
      throw Object.assign(new Error(), { code: 'ENOENT' });
    });
    expect(
      readApplicationConfig({
        platform,
        home: '',
        env: { SEALBRIDGE_DATA_DIR: root },
        fs: { ...fs, lstatSync: missing },
      }),
    ).toEqual({ version: 1, relays: [DEFAULT_PUBLIC_RELAY] });
    expect(missing).toHaveBeenCalledWith(path);
  });
  it.each(['scalar', 'list'])('reads %s config with CRLF without rewriting bytes', (form) => {
    const options = fixture();
    const raw =
      JSON.stringify(
        form === 'scalar' ? { version: 1, relay: first + '/' } : config,
        null,
        2,
      ).replace(/\n/g, '\r\n') + '\r\n';
    put(options, raw);
    expect(readApplicationConfig(options).relays).toEqual(
      form === 'scalar' ? [first] : [first, second],
    );
    expect(fs.readFileSync(join(resolveDataRoot(options), 'config.json'), 'utf8')).toBe(raw);
    expect(fs.readdirSync(resolveDataRoot(options))).toEqual(['config.json']);
  });
  it('creates once with future fields and preserves an existing file on a second attempt', () => {
    const options = fixture();
    const expected = { ...config, setup: { hosts: ['editor'] } };
    expect(createApplicationConfig(expected, options)).toEqual(expected);
    expect(readApplicationConfig(options)).toEqual(expected);
    expect(() => createApplicationConfig({ version: 1, relays: [second] }, options)).toThrow(
      'APP_CONFIG_BUSY',
    );
    expect(readApplicationConfig(options)).toEqual(expected);
    expect(fs.readdirSync(resolveDataRoot(options))).toEqual(['config.json']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(resolveDataRoot(options)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(join(resolveDataRoot(options), 'config.json')).mode & 0o777).toBe(0o600);
    }
  });
  it('publishes one complete winner from concurrent initial creators', async () => {
    const options = fixture();
    const moduleUrl = pathToFileURL(resolve('packages/runtime/dist/application-config.js')).href;
    const outputs = Array.from({ length: 4 }, (_, index) =>
      join(options.home!, `result-${index}.txt`),
    );
    await Promise.all(
      outputs.map((output, index) => {
        const script = `import {createApplicationConfig} from ${JSON.stringify(moduleUrl)}; import {writeFileSync} from 'node:fs';
        try { createApplicationConfig({version:1,relays:['https://relay-${index}.example']}, ${JSON.stringify(options)}); writeFileSync(${JSON.stringify(output)}, 'CREATED'); }
        catch (error) { if(error.message !== 'APP_CONFIG_BUSY') throw error; writeFileSync(${JSON.stringify(output)}, error.message); }`;
        return promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]);
      }),
    );
    const results = outputs.map((output) => fs.readFileSync(output, 'utf8'));
    expect(results.filter((result) => result === 'CREATED')).toHaveLength(1);
    expect(results.filter((result) => result === 'APP_CONFIG_BUSY')).toHaveLength(3);
    expect(readApplicationConfig(options).relays[0]).toMatch(/^https:\/\/relay-[0-3]\.example$/);
    expect(fs.readdirSync(resolveDataRoot(options))).toEqual(['config.json']);
  });
  it('lets two processes set the same key store', async () => {
    const created = fixture();
    expect(await raceKeyStore(created, ['keychain', 'keychain'])).toEqual(['SET', 'SET']);
    expect(readApplicationConfig(created).keyStore).toBe('keychain');
    expect(fs.readdirSync(resolveDataRoot(created))).toEqual(['config.json']);
    const updated = fixture();
    createApplicationConfig({ version: 1, relays: [first], keyStore: 'file' }, updated);
    expect(await raceKeyStore(updated, ['keychain', 'keychain'])).toEqual(['SET', 'SET']);
    expect(readApplicationConfig(updated)).toMatchObject({ relays: [first], keyStore: 'keychain' });
    expect(fs.readdirSync(resolveDataRoot(updated))).toEqual(['config.json']);
  });
  it('serializes a conflicting key store write or keeps the loser busy', async () => {
    const options = fixture();
    createApplicationConfig({ version: 1, relays: [first], keyStore: 'file' }, options);
    const results = await raceKeyStore(options, ['file', 'keychain']);
    expect(
      results.every((result) => result === 'SET' || result === 'APP_CONFIG_BUSY'),
      JSON.stringify(results),
    ).toBe(true);
    expect(results).toContain('SET');
    const stored = readApplicationConfig(options);
    expect(stored.relays).toEqual([first]);
    if (results[0] === 'SET' && results[1] !== 'SET') expect(stored.keyStore).toBe('file');
    if (results[1] === 'SET' && results[0] !== 'SET') expect(stored.keyStore).toBe('keychain');
    expect(['file', 'keychain']).toContain(stored.keyStore);
    expect(fs.readdirSync(resolveDataRoot(options))).toEqual(['config.json']);
  });
  it('rechecks a config atomically replaced between stat and open while waiting for a writer', () => {
    const options = fixture();
    createApplicationConfig({ version: 1, relays: [first], keyStore: 'file' }, options);
    const root = resolveDataRoot(options),
      path = join(root, 'config.json'),
      lock = join(root, '.config.lock');
    fs.writeFileSync(lock, '', { mode: 0o600 });
    const replacement = join(root, 'replacement.json');
    fs.writeFileSync(
      replacement,
      JSON.stringify({ version: 1, relays: [first], keyStore: 'keychain' }),
      { mode: 0o600 },
    );
    let replaced = false;
    const io = {
      ...fs,
      openSync: ((file, ...args) => {
        if (file === path && !replaced) {
          replaced = true;
          fs.renameSync(replacement, path);
        }
        return fs.openSync(file, ...args);
      }) as typeof fs.openSync,
    };
    expect(setApplicationKeyStore('keychain', { ...options, fs: io }).keyStore).toBe('keychain');
    expect(replaced).toBe(true);
    expect(fs.existsSync(lock)).toBe(true);
    expect(readApplicationConfig(options)).toMatchObject({ relays: [first], keyStore: 'keychain' });
  });

  it('accepts a matching key store while a foreign lock is held', () => {
    const options = fixture();
    createApplicationConfig({ version: 1, relays: [first], keyStore: 'keychain' }, options);
    const lock = join(resolveDataRoot(options), '.config.lock');
    fs.writeFileSync(lock, '', { mode: 0o600 });
    expect(setApplicationKeyStore('keychain', options).keyStore).toBe('keychain');
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.readFileSync(join(resolveDataRoot(options), 'config.json'), 'utf8')).toContain(
      '"keyStore": "keychain"',
    );
  });
  it.each(['{', '{}', 'x'.repeat(65537)])(
    'rejects invalid file content %# without mutation',
    (raw) => {
      const options = fixture();
      put(options, raw);
      expect(() => readApplicationConfig(options)).toThrow(
        raw === '{}' ? 'APP_CONFIG_UNSUPPORTED_VERSION' : 'APP_CONFIG_INVALID',
      );
      expect(fs.readFileSync(join(resolveDataRoot(options), 'config.json'), 'utf8')).toBe(raw);
    },
  );
  it('rejects unreadable files, directories, and linked parents', () => {
    const options = fixture();
    const denied = () => {
      throw Object.assign(new Error('detail'), { code: 'EACCES' });
    };
    expect(() => readApplicationConfig({ ...options, fs: { ...fs, lstatSync: denied } })).toThrow(
      'APP_CONFIG_UNREADABLE',
    );
    const path = join(resolveDataRoot(options), 'config.json');
    fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    expect(() => readApplicationConfig(options)).toThrow('APP_CONFIG_INVALID');
    fs.rmSync(resolveDataRoot(options), { recursive: true });
    const target = join(options.home!, 'target');
    fs.mkdirSync(target, { mode: 0o700 });
    fs.symlinkSync(
      target,
      resolveDataRoot(options),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect(() => readApplicationConfig(options)).toThrow('APP_CONFIG_INVALID');
    expect(() => createApplicationConfig(config, options)).toThrow('APP_CONFIG_UNWRITABLE');
  });
  it('checks POSIX modes without modifying the file', () => {
    const options = fixture();
    put(options, JSON.stringify(config));
    if (process.platform === 'win32') return;
    const path = join(resolveDataRoot(options), 'config.json');
    fs.chmodSync(path, 0o644);
    expect(() => readApplicationConfig(options)).toThrow('APP_CONFIG_INVALID');
    expect(fs.statSync(path).mode & 0o777).toBe(0o644);
  });
  it.each([0, 2 ** 60])(
    'distinguishes disappearance from repeated replacement between inspection and opening (ino %s)',
    (ino) => {
      const options = fixture();
      put(options, JSON.stringify(config));
      const io = {
        ...fs,
        openSync: ((path, ...args) => {
          if (String(path).endsWith('config.json'))
            throw Object.assign(new Error(), { code: 'ENOENT' });
          return fs.openSync(path, ...args);
        }) as typeof fs.openSync,
      };
      expect(() => readApplicationConfig({ ...options, fs: io })).toThrow('APP_CONFIG_UNREADABLE');
      const changed = {
        ...fs,
        lstatSync: ((path: fs.PathLike) => {
          const stat = fs.lstatSync(path);
          if (stat.isFile()) stat.ino = ino;
          return stat;
        }) as typeof fs.lstatSync,
        fstatSync: ((fd: number) => {
          const stat = fs.fstatSync(fd);
          // Incrementing large Windows file IDs can round back to the same number.
          if (stat.isFile()) stat.ino = ino === 0 ? 1 : 0;
          return stat;
        }) as typeof fs.fstatSync,
      };
      expect(() => readApplicationConfig({ ...options, fs: changed })).toThrow('APP_CONFIG_BUSY');
    },
  );
  it.skipIf(process.platform !== 'win32').each([
    ['EPERM', false],
    ['EPERM', true],
    ['EACCES', false],
    ['EACCES', true],
    ['EBUSY', false],
    ['EBUSY', true],
  ])(
    'retries a Windows lock open returning %s (lock already removed: %s)',
    (code, lockAlreadyRemoved) => {
      const options = fixture();
      put(options, JSON.stringify({ ...config, keyStore: 'file' }));
      const lock = join(resolveDataRoot(options), '.config.lock');
      fs.writeFileSync(lock, '');
      let firstOpen = true;
      const io = {
        ...fs,
        openSync: ((path, ...args) => {
          if (path === lock) {
            if (firstOpen) {
              firstOpen = false;
              if (lockAlreadyRemoved) fs.unlinkSync(lock);
              throw Object.assign(new Error('sharing refusal'), { code });
            }
            if (!lockAlreadyRemoved) fs.unlinkSync(lock);
          }
          return fs.openSync(path, ...args);
        }) as typeof fs.openSync,
      };

      expect(setApplicationKeyStore('keychain', { ...options, fs: io })).toMatchObject({
        keyStore: 'keychain',
      });
      expect(readApplicationConfig(options).keyStore).toBe('keychain');
      expect(fs.readdirSync(resolveDataRoot(options))).toEqual(['config.json']);
    },
  );
  it.skipIf(process.platform !== 'win32').each([
    [
      'key-store',
      (options: ApplicationConfigOptions) => setApplicationKeyStore('keychain', options),
    ],
    [
      'local-pc',
      (options: ApplicationConfigOptions) => setApplicationLocalPcExecution(true, options),
    ],
    [
      'auto-accept',
      (options: ApplicationConfigOptions) => setApplicationAutoAccept(autoAcceptPolicy(), options),
    ],
  ])('reports an unwritable Windows directory for %s', (_name, set) => {
    const options = fixture();
    const root = resolveDataRoot(options);
    put(options, JSON.stringify(config));
    const io = {
      ...fs,
      openSync: ((path, ...args) => {
        if (path === join(root, '.config.lock') || String(path).endsWith('.tmp'))
          throw Object.assign(new Error('write denied'), { code: 'EPERM' });
        return fs.openSync(path, ...args);
      }) as typeof fs.openSync,
    };

    expect(() => set({ ...options, fs: io })).toThrow(/^APP_CONFIG_UNWRITABLE$/);
    expect(fs.readdirSync(root)).toEqual(['config.json']);
  });

  it.skipIf(process.platform !== 'win32').each(['close', 'unlink'])(
    'retries Windows lock contention after the probe %s fails',
    (operation) => {
      const options = fixture();
      const lock = join(resolveDataRoot(options), '.config.lock');
      put(options, JSON.stringify({ ...config, keyStore: 'file' }));
      let refused = false;
      let probePath: string | undefined;
      let probeFd: number | undefined;
      const io: typeof fs = {
        ...fs,
        openSync: ((path, ...args) => {
          if (path === lock && !refused) {
            refused = true;
            throw Object.assign(new Error('sharing refusal'), { code: 'EPERM' });
          }
          const fd = fs.openSync(path, ...args);
          if (String(path).endsWith('.tmp') && probePath === undefined) {
            probePath = String(path);
            probeFd = fd;
          }
          return fd;
        }) as typeof fs.openSync,
        closeSync: (fd) => {
          fs.closeSync(fd);
          if (operation === 'close' && fd === probeFd && probeFd !== undefined) {
            probeFd = undefined;
            throw Object.assign(new Error('probe close refused'), { code: 'EBUSY' });
          }
        },
        unlinkSync: (path) => {
          if (operation === 'unlink' && path === probePath)
            throw Object.assign(new Error('probe unlink refused'), { code: 'EBUSY' });
          fs.unlinkSync(path);
        },
      };

      expect(setApplicationKeyStore('keychain', { ...options, fs: io })).toMatchObject({
        keyStore: 'keychain',
      });
      expect(readApplicationConfig(options).keyStore).toBe('keychain');
    },
  );

  it.each(['open', 'write', 'flush', 'publish'])(
    'cleans temporary files on %s failure',
    (stage) => {
      const options = fixture();
      const io = { ...fs };
      const denied = () => {
        throw Object.assign(new Error('detail'), { code: 'EACCES' });
      };
      if (stage === 'open')
        io.openSync = ((path, ...args) =>
          String(path).endsWith('.tmp')
            ? denied()
            : fs.openSync(path, ...args)) as typeof fs.openSync;
      if (stage === 'write') io.writeSync = denied;
      if (stage === 'flush') io.fsyncSync = denied;
      if (stage === 'publish') io.linkSync = denied;
      expect(() => createApplicationConfig(config, { ...options, fs: io })).toThrow(
        'APP_CONFIG_UNWRITABLE',
      );
      expect(fs.readdirSync(resolveDataRoot(options))).toEqual([]);
    },
  );
  it('handles short reads and writes', () => {
    const options = fixture();
    const io = {
      ...fs,
      writeSync: ((fd: number, bytes: Buffer, offset: number, length: number) =>
        fs.writeSync(fd, bytes, offset, Math.min(7, length))) as typeof fs.writeSync,
      readSync: ((fd: number, bytes: Buffer, offset: number, length: number, position: null) =>
        fs.readSync(fd, bytes, offset, Math.min(7, length), position)) as typeof fs.readSync,
    };
    createApplicationConfig(config, { ...options, fs: io });
    expect(readApplicationConfig({ ...options, fs: io })).toEqual(config);
  });
});

describe('fallback candidate selection', () => {
  it('preserves precedence with fallback candidates at each level', () => {
    const fallbackCandidates = [first, second];
    expect(selectApplicationRelay({ fallbackCandidates })).toEqual({
      relay: first,
      source: 'local-default',
    });
    expect(selectApplicationRelay({ fallbackCandidates: [] })).toEqual({
      relay: DEFAULT_PUBLIC_RELAY,
      source: 'default',
    });
    expect(
      selectApplicationRelay({ fallbackCandidates, inviteRelay: 'https://invite.example' }),
    ).toEqual({ relay: 'https://invite.example', source: 'invite' });
    expect(selectApplicationRelay({ fallbackCandidates, configured: second })).toEqual({
      relay: second,
      source: 'configured',
    });
    expect(selectApplicationRelay({ fallbackCandidates, explicit: second })).toEqual({
      relay: second,
      source: 'explicit',
    });
    const transport = new InMemoryRelay();
    expect(
      selectApplicationRelay({ fallbackCandidates, configured: transport, inviteRelay: second }),
    ).toEqual({ relay: transport, source: 'transport' });
    expect(
      selectApplicationRelay({
        fallbackCandidates,
        configured: first,
        explicit: second,
        inviteRelay: first,
        allowAnyRelay: true,
      }),
    ).toEqual({ relay: second, source: 'explicit' });
    expect(() =>
      selectApplicationRelay({ fallbackCandidates, configured: first, inviteRelay: second }),
    ).toThrow('CONFLICTING_RELAY');
    expect(() =>
      selectApplicationRelay({ fallbackCandidates, explicit: first, inviteRelay: second }),
    ).toThrow('CONFLICTING_RELAY');
    expect(() =>
      selectApplicationRelay({ fallbackCandidates, configured: transport, explicit: second }),
    ).toThrow('CONFLICTING_RELAY');
  });
  it('checks the selected route against policy without authorizing other candidates', () => {
    expect(
      selectApplicationRelay({ fallbackCandidates: [first, second], allowedRelayUrls: [first] })
        .relay,
    ).toBe(first);
    expect(() =>
      selectApplicationRelay({ fallbackCandidates: [first, second], allowedRelayUrls: [second] }),
    ).toThrow('CONFLICTING_RELAY');
    expect(() =>
      selectApplicationRelay({
        fallbackCandidates: [first],
        allowedRelayUrls: [],
        allowAnyRelay: true,
      }),
    ).toThrow('CONFLICTING_RELAY');
    expect(
      selectApplicationRelay({
        fallbackCandidates: [first],
        inviteRelay: second,
        allowedRelayUrls: [second],
      }).relay,
    ).toBe(second);
    expect(() => selectApplicationRelay({ fallbackCandidates: ['http://127.0.0.1:8787'] })).toThrow(
      'SSRF_BLOCKED_RELAY_URL',
    );
    expect(
      selectApplicationRelay({
        fallbackCandidates: ['http://127.0.0.1:8787'],
        allowPrivateRelay: true,
      }).relay,
    ).toBe('http://127.0.0.1:8787');
  });
});
