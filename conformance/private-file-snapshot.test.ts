import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generateKeyPair } from '../packages/core/src/index.js';
import { InviteStore } from '../packages/runtime/src/invite-store.js';
import { ProtocolPeerStore } from '../packages/runtime/src/protocol-peer-store.js';
import { HeldRequestStore } from '../packages/runtime/src/held-request-store.js';
import { DeliveryStore } from '../packages/runtime/src/delivery-store.js';
import { readPrivateFile } from '../packages/runtime-local/src/local-identity.js';
import {
  readApplicationConfig,
  setApplicationKeyStore,
} from '../packages/runtime/src/application-config.js';

const roots: string[] = [];
// Attempt-count assertions must not depend on CI scheduling delays.
beforeEach(() => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'snapshot-')));
  roots.push(root);
  const path = join(root, 'config.json');
  fs.writeFileSync(
    path,
    JSON.stringify({ version: 1, relays: ['https://relay.example'], keyStore: 'file' }),
    { mode: 0o600 },
  );
  return { root, path, options: { env: { SEALBRIDGE_DATA_DIR: root } } };
}
// Adjacent IDs deliberately collapse to the same Number. No real file is replaced.
function snapshots(path: string, changes: number, field: 'dev' | 'ino' = 'ino', unsafe = false) {
  let opened = 0,
    closed = 0,
    reads = 0;
  const descriptors = new Set<number>();
  const io = {
    ...fs,
    lstatSync: ((file: fs.PathLike, options?: fs.StatOptions) => {
      const stat = fs.lstatSync(file, options as { bigint: true });
      if (String(file) === path)
        Object.assign(stat, { [field]: options?.bigint ? 2n ** 60n : Number(2n ** 60n) });
      return stat;
    }) as typeof fs.lstatSync,
    openSync: ((file, ...args) => {
      const fd = fs.openSync(file, ...args);
      if (String(file) === path) {
        opened++;
        descriptors.add(fd);
      }
      return fd;
    }) as typeof fs.openSync,
    fstatSync: ((fd: number, options?: fs.StatOptions) => {
      const stat = fs.fstatSync(fd, options as { bigint: true });
      if (descriptors.has(fd)) {
        const id = 2n ** 60n + (opened <= changes ? 1n : 0n);
        Object.assign(stat, { [field]: options?.bigint ? id : Number(id) });
        if (unsafe) stat.isFile = () => false;
      }
      return stat;
    }) as typeof fs.fstatSync,
    readSync: ((...args: Parameters<typeof fs.readSync>) => {
      reads++;
      return fs.readSync(...args);
    }) as typeof fs.readSync,
    closeSync: (fd: number) => {
      if (descriptors.delete(fd)) closed++;
      fs.closeSync(fd);
    },
  };
  return { io, counts: () => ({ opened, closed, reads }) };
}
describe.each(['private', 'config'] as const)('%s snapshot reads', (kind) => {
  function reader(f: ReturnType<typeof fixture>, io: typeof fs) {
    return kind === 'private'
      ? readPrivateFile(f.path, io, 65536)
      : readApplicationConfig({ ...f.options, fs: io });
  }
  it.each(['dev', 'ino'] as const)(
    'retries a precise %s mismatch before reading bytes',
    (field) => {
      const f = fixture(),
        mock = snapshots(f.path, 1, field);
      expect(reader(f, mock.io)).toBeDefined();
      expect(mock.counts().opened).toBe(2);
      expect(mock.counts().closed).toBe(2);
      expect(mock.counts().reads).toBe(2);
    },
  );
  it('bounds continuing replacement and reports BUSY without reading bytes', () => {
    const f = fixture(),
      mock = snapshots(f.path, Infinity);
    expect(() => reader(f, mock.io)).toThrow(
      kind === 'private' ? 'IDENTITY_BUSY' : 'APP_CONFIG_BUSY',
    );
    expect(mock.counts().opened).toBeGreaterThan(1);
    expect(mock.counts().opened).toBe(4);
    expect(mock.counts().closed).toBe(mock.counts().opened);
    expect(mock.counts().reads).toBe(0);
  });
  it('stops at the elapsed-time bound even before exhausting attempts', () => {
    vi.mocked(performance.now).mockReturnValueOnce(0).mockReturnValue(1000);
    const f = fixture(),
      mock = snapshots(f.path, Infinity);
    expect(() => reader(f, mock.io)).toThrow(
      kind === 'private' ? 'IDENTITY_BUSY' : 'APP_CONFIG_BUSY',
    );
    expect(mock.counts().opened).toBe(1);
    expect(mock.counts().closed).toBe(1);
    expect(mock.counts().reads).toBe(0);
  });
  it('rejects unsafe descriptors before considering a retry', () => {
    const f = fixture(),
      mock = snapshots(f.path, Infinity, 'ino', true);
    expect(() => reader(f, mock.io)).toThrow(
      kind === 'private' ? 'IDENTITY_INVALID' : 'APP_CONFIG_INVALID',
    );
    expect(mock.counts().opened).toBe(1);
    expect(mock.counts().reads).toBe(0);
  });
  it('does not retry a permission failure or treat it as corruption', () => {
    const f = fixture();
    let opened = 0;
    const io = {
      ...fs,
      openSync: ((file, ...args) => {
        if (String(file) === f.path) {
          opened++;
          throw Object.assign(new Error(), { code: 'EACCES' });
        }
        return fs.openSync(file, ...args);
      }) as typeof fs.openSync,
    };
    expect(() => reader(f, io)).toThrow(
      kind === 'private' ? 'IDENTITY_UNREADABLE' : 'APP_CONFIG_UNREADABLE',
    );
    expect(opened).toBe(1);
  });
  it('never turns a file lost after a replacement into first-use absence', () => {
    const f = fixture(),
      mock = snapshots(f.path, 1);
    const io = {
      ...mock.io,
      lstatSync: ((file, ...args) => {
        if (String(file) === f.path && mock.counts().closed > 0)
          throw Object.assign(new Error(), { code: 'ENOENT' });
        return mock.io.lstatSync(file, ...args);
      }) as typeof fs.lstatSync,
    };
    expect(() => reader(f, io)).toThrow(kind === 'private' ? 'IDENTITY_BUSY' : 'APP_CONFIG_BUSY');
    expect(mock.counts().reads).toBe(0);
  });
  it('rechecks links before reopening after replacement', () => {
    const f = fixture(),
      mock = snapshots(f.path, 1);
    const io = {
      ...mock.io,
      lstatSync: ((file, ...args) => {
        const stat = mock.io.lstatSync(file, ...args);
        if (stat && String(file) === f.path && mock.counts().closed > 0)
          stat.isSymbolicLink = () => true;
        return stat;
      }) as typeof fs.lstatSync,
    };
    expect(() => reader(f, io)).toThrow(
      kind === 'private' ? 'IDENTITY_INVALID' : 'APP_CONFIG_INVALID',
    );
    expect(mock.counts().opened).toBe(1);
    expect(mock.counts().reads).toBe(0);
  });
});
it('reports malformed config after a retry as INVALID, not BUSY', () => {
  const f = fixture(),
    mock = snapshots(f.path, 1);
  fs.writeFileSync(f.path, '{');
  expect(() => readApplicationConfig({ ...f.options, fs: mock.io })).toThrow('APP_CONFIG_INVALID');
  expect(mock.counts().opened).toBe(2);
});
describe('dependent store error propagation', () => {
  it.each(['invite', 'protocol', 'held', 'delivery'] as const)(
    'preserves %s contention separately from invalid bytes',
    (kind) => {
      const f = fixture(),
        owner = generateKeyPair();
      const id = '11111111-1111-4111-8111-111111111111';
      const path =
        kind === 'invite'
          ? new InviteStore(owner, f.options).path
          : kind === 'protocol'
            ? new ProtocolPeerStore(owner, f.options).path
            : kind === 'held'
              ? join(new HeldRequestStore(owner, f.options).directory, id + '.json')
              : new DeliveryStore(owner, f.options).path('messages', id);
      fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path, '{', { mode: 0o600 });
      const mock = snapshots(path, Infinity);
      const read = (io: typeof fs) => {
        const options = { ...f.options, fs: io };
        if (kind === 'invite') return new InviteStore(owner, options).list();
        if (kind === 'protocol') return new ProtocolPeerStore(owner, options).snapshot();
        if (kind === 'held') return new HeldRequestStore(owner, options).list();
        return new DeliveryStore(owner, options).getMessage(id);
      };
      const prefix = {
        invite: 'INVITE_STORE',
        protocol: 'PROTOCOL_STORE',
        held: 'QUARANTINE',
        delivery: 'OUTBOX_STORE',
      }[kind];
      expect(() => read(mock.io)).toThrow(prefix + '_BUSY');
      expect(() => read(fs)).toThrow(prefix + '_INVALID');
      expect(mock.counts().reads).toBe(0);
    },
  );
});
describe.skipIf(process.platform !== 'win32')('Windows config publication', () => {
  it.each(['EPERM', 'EACCES', 'EBUSY'])('retries transient %s', (code) => {
    const f = fixture();
    let attempts = 0;
    const io = {
      ...fs,
      renameSync: ((...args) => {
        if (++attempts < 3) throw Object.assign(new Error(), { code });
        return fs.renameSync(...args);
      }) as typeof fs.renameSync,
    };
    expect(setApplicationKeyStore('keychain', { ...f.options, fs: io }).keyStore).toBe('keychain');
    expect(attempts).toBe(3);
    expect(fs.readdirSync(f.root)).toEqual(['config.json']);
  });
  it.each(['EPERM', 'EACCES'])('reports persistent %s as UNWRITABLE and cleans up', (code) => {
    const f = fixture();
    let attempts = 0;
    const io = {
      ...fs,
      renameSync: () => {
        attempts++;
        throw Object.assign(new Error(), { code });
      },
    };
    expect(() => setApplicationKeyStore('keychain', { ...f.options, fs: io })).toThrow(
      'APP_CONFIG_UNWRITABLE',
    );
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThanOrEqual(8);
    expect(readApplicationConfig(f.options).keyStore).toBe('file');
    expect(fs.readdirSync(f.root)).toEqual(['config.json']);
  });
  it('revalidates content before retrying publication', () => {
    const f = fixture();
    let attempts = 0;
    const io = {
      ...fs,
      renameSync: () => {
        attempts++;
        fs.writeFileSync(
          f.path,
          JSON.stringify({ version: 1, relays: ['https://new.example'], keyStore: 'file' }),
        );
        throw Object.assign(new Error(), { code: 'EPERM' });
      },
    };
    expect(() => setApplicationKeyStore('keychain', { ...f.options, fs: io })).toThrow(
      'APP_CONFIG_BUSY',
    );
    expect(attempts).toBe(1);
    expect(readApplicationConfig(f.options).relays).toEqual(['https://new.example']);
  });
});
