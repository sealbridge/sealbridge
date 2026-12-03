// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it, type TestContext } from 'vitest';
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep, win32, posix } from 'node:path';
import { checkHeldWorkspacePath } from '../packages/runtime/src/held-workspace-path.js';

let root: string;
let links: string[];
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'held-path-unit-')));
  links = [];
});
afterEach(() => {
  const base = fs.realpathSync.native(tmpdir());
  const rel = relative(base, resolve(root));
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    throw new Error('Temporary root is outside the dedicated directory');
  for (const link of links) {
    const linkRel = relative(root, resolve(link));
    if (!linkRel || isAbsolute(linkRel) || linkRel === '..' || linkRel.startsWith('..' + sep))
      throw new Error('Link is outside the temporary root');
    fs.unlinkSync(link);
  }
  fs.rmSync(root, { recursive: true, force: true });
});
const check = (workspace: string, destination: string) =>
  checkHeldWorkspacePath(workspace, destination);
function directoryLink(
  target: string,
  alias: string,
  type: 'junction' | 'dir',
  context: TestContext,
) {
  try {
    fs.symlinkSync(target, alias, type);
    links.push(alias);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP')
      context.skip(`${type} creation unavailable on ${process.platform}: ${code}`);
    throw error;
  }
}

type Entry = {
  ino: bigint;
  dev?: bigint;
  real?: string;
  link?: string;
  uid?: number;
  file?: boolean;
};
function fixture(platform: NodeJS.Platform) {
  const p = platform === 'win32' ? win32 : posix;
  const base = platform === 'win32' ? 'C:\\fixture' : '/fixture';
  const entries = new Map<string, Entry>();
  let serial = 100n;
  const add = (path: string, entry: Partial<Entry> = {}): string => {
    const parent = p.dirname(path);
    if (parent !== path && !entries.has(parent)) add(parent);
    entries.set(path, { ino: serial++, ...entry });
    return path;
  };
  const get = (path: string): Entry => {
    const entry = entries.get(path);
    if (!entry) throw Object.assign(new Error('fixture'), { code: 'ENOENT' });
    return entry;
  };
  const stat = (entry: Entry) => ({
    dev: entry.dev ?? 1n,
    ino: entry.ino,
    uid: entry.uid ?? 1000,
    isDirectory: () => !entry.file,
    isSymbolicLink: () => entry.link !== undefined,
  });
  const io = {
    ...fs,
    lstatSync: (path: string) => stat(get(path)),
    statSync: (path: string, options: { bigint: boolean }) => {
      expect(options).toEqual({ bigint: true });
      return stat(get(path));
    },
    realpathSync: (path: string) => get(path).real ?? path,
    readlinkSync: (path: string) => get(path).link,
  } as unknown as typeof fs;
  const work = add(p.join(base, 'work'));
  const data = add(p.join(base, 'data'));
  return { p, base, work, data, entries, add, io };
}

it.each(['linux', 'darwin', 'win32'] as const)('checks the input contract on %s', (platform) => {
  const f = fixture(platform);
  const invalid = [
    '',
    '.',
    '..',
    'relative',
    f.work + '\0',
    f.work + f.p.sep + '.',
    f.work + f.p.sep + '..',
  ];
  if (platform === 'win32') {
    invalid.push(
      'C:entry',
      '\\entry',
      '\\\\?\\C:\\entry',
      '\\\\.\\C:\\entry',
      '//?/C:/entry',
      '\\\\?\\UNC\\server\\share\\entry',
      '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\entry',
      '\\\\?\\GLOBALROOT\\entry',
      '\\\\?\\C:',
      ...[
        'entry.',
        'entry ',
        'entry:stream',
        'entry::$INDEX_ALLOCATION',
        'CON',
        'NUL.txt',
        'AUX',
        'PRN',
        ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
        ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}.txt`),
      ].map((part) => f.p.join(f.base, part)),
    );
  }
  let calls = 0;
  const io = {
    ...f.io,
    lstatSync: () => {
      calls++;
      throw new Error('Input validation must finish first');
    },
  } as typeof fs;
  for (const value of invalid) {
    expect(() => checkHeldWorkspacePath(value, f.data, io, platform)).toThrow('QUARANTINE_INVALID');
    expect(() => checkHeldWorkspacePath(f.work, value, io, platform)).toThrow('QUARANTINE_INVALID');
  }
  expect(calls).toBe(0);
});

it.each(['linux', 'darwin', 'win32'] as const)(
  'accepts separate ordinary paths on %s',
  (platform) => {
    const f = fixture(platform);
    for (const [a, b] of [
      [f.work, f.data],
      [f.work + f.p.sep, f.data + f.p.sep],
      [f.p.join(f.base, 'adapter'), f.p.join(f.base, 'quarantine', 'owner')],
      [f.p.join(f.work, 'new'), f.p.join(f.data, 'new')],
      [f.p.join(f.work, 'new'), f.p.join(f.work, 'new-other')],
    ])
      expect(() => checkHeldWorkspacePath(a, b, f.io, platform)).not.toThrow();
    if (platform === 'win32') {
      expect(() =>
        checkHeldWorkspacePath(f.work.replaceAll('\\', '/'), f.data, f.io, platform),
      ).not.toThrow();
      const remote = f.add('\\\\server\\share\\folder');
      expect(() => checkHeldWorkspacePath(remote, f.data, f.io, platform)).not.toThrow();
    }
  },
);

it.each(['linux', 'darwin', 'win32'] as const)('retains lexical comparisons on %s', (platform) => {
  const f = fixture(platform);
  let calls = 0;
  const io = {
    ...f.io,
    lstatSync: () => {
      calls++;
      throw new Error('Lexical validation must finish first');
    },
  } as typeof fs;
  for (const [a, b] of [
    [f.work, f.work],
    [f.work, f.p.join(f.work, 'child')],
    [f.p.join(f.work, 'child'), f.work],
  ])
    expect(() => checkHeldWorkspacePath(a, b, io, platform)).toThrow('QUARANTINE_INVALID');
  const upper = f.add(f.p.join(f.base, 'UPPER'));
  const lower = f.add(f.p.join(f.base, 'upper'));
  const action = () => checkHeldWorkspacePath(upper, lower, f.io, platform);
  if (platform === 'linux') expect(action).not.toThrow();
  else expect(action).toThrow('QUARANTINE_INVALID');
  if (platform === 'darwin') {
    expect(() =>
      checkHeldWorkspacePath('/fixture/caf\u00e9', '/fixture/cafe\u0301/child', io, platform),
    ).toThrow('QUARANTINE_INVALID');
  }
  expect(calls).toBe(0);
});

it.each(['linux', 'darwin', 'win32'] as const)(
  'compares directory identities in both directions on %s',
  (platform) => {
    const f = fixture(platform);
    f.entries.get(f.work)!.ino = 9007199254740992n;
    f.entries.get(f.data)!.ino = 9007199254740992n;
    const child = f.add(f.p.join(f.work, 'child'));
    for (const [a, b] of [
      [f.work, f.data],
      [child, f.data],
      [f.data, child],
    ])
      expect(() => checkHeldWorkspacePath(a, b, f.io, platform)).toThrow('QUARANTINE_INVALID');
    f.entries.get(f.data)!.ino = 9007199254740993n;
    expect(() => checkHeldWorkspacePath(f.work, f.data, f.io, platform)).not.toThrow();
    f.entries.get(f.data)!.ino = f.entries.get(f.work)!.ino;
    f.entries.get(f.data)!.dev = 2n;
    expect(() => checkHeldWorkspacePath(f.work, f.data, f.io, platform)).not.toThrow();
  },
);

it.each(['linux', 'darwin', 'win32'] as const)(
  'compares remaining directory components on %s',
  (platform) => {
    const f = fixture(platform);
    f.entries.get(f.data)!.ino = f.entries.get(f.work)!.ino;
    for (const [a, b] of [
      [f.p.join(f.work, 'new'), f.p.join(f.data, 'new')],
      [f.p.join(f.work, 'new'), f.p.join(f.data, 'new', 'child')],
      [f.p.join(f.work, 'new', 'child'), f.p.join(f.data, 'new')],
    ])
      expect(() => checkHeldWorkspacePath(a, b, f.io, platform)).toThrow('QUARANTINE_INVALID');
    expect(() =>
      checkHeldWorkspacePath(
        f.p.join(f.work, 'new'),
        f.p.join(f.data, 'new-other'),
        f.io,
        platform,
      ),
    ).not.toThrow();
    const action = () =>
      checkHeldWorkspacePath(
        f.p.join(f.work, 'NEW'),
        f.p.join(f.data, 'new', 'child'),
        f.io,
        platform,
      );
    expect(action).toThrow('QUARANTINE_INVALID');
    f.add(f.p.join(f.data, 'new', 'child'));
    expect(() =>
      checkHeldWorkspacePath(
        f.p.join(f.work, 'new'),
        f.p.join(f.data, 'new', 'child'),
        f.io,
        platform,
      ),
    ).toThrow('QUARANTINE_INVALID');
  },
);

it('compares missing components conservatively while preserving existing identities', () => {
  const f = fixture('linux');
  for (const [a, b] of [
    ['New', 'new'],
    ['New', 'new/child'],
    ['New/child', 'new'],
  ]) {
    expect(() =>
      checkHeldWorkspacePath(f.p.join(f.work, a), f.p.join(f.work, b), f.io, 'linux'),
    ).toThrow('QUARANTINE_INVALID');
  }
  const upper = f.add(f.p.join(f.work, 'New'));
  expect(() => checkHeldWorkspacePath(upper, f.p.join(f.work, 'new'), f.io, 'linux')).toThrow(
    'QUARANTINE_INVALID',
  );
  expect(() => checkHeldWorkspacePath(f.p.join(f.work, 'new'), upper, f.io, 'linux')).toThrow(
    'QUARANTINE_INVALID',
  );
  const lower = f.add(f.p.join(f.work, 'new'));
  expect(() => checkHeldWorkspacePath(upper, lower, f.io, 'linux')).not.toThrow();
  expect(() =>
    checkHeldWorkspacePath(f.p.join(upper, 'child'), f.p.join(lower, 'child'), f.io, 'linux'),
  ).not.toThrow();
  expect(() =>
    checkHeldWorkspacePath(
      f.p.join(f.work, 'fresh'),
      f.p.join(f.work, 'FRESH-other'),
      f.io,
      'linux',
    ),
  ).not.toThrow();
});

it('checks native first-use spelling without creating entries', () => {
  expect(() => check(join(root, 'New'), join(root, 'new', 'child'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(root, 'new', 'child'), join(root, 'New'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(root, 'New'), join(root, 'new-other'))).not.toThrow();
  expect(fs.readdirSync(root)).toEqual([]);
});

it('compares normalized remaining directory components', () => {
  const f = fixture('darwin');
  f.entries.get(f.data)!.ino = f.entries.get(f.work)!.ino;
  expect(() =>
    checkHeldWorkspacePath(
      f.p.join(f.work, 'caf\u00e9'),
      f.p.join(f.data, 'cafe\u0301', 'child'),
      f.io,
      'darwin',
    ),
  ).toThrow('QUARANTINE_INVALID');
});

it.each(['linux', 'darwin', 'win32'] as const)('checks resolved ancestry on %s', (platform) => {
  const f = fixture(platform);
  const real = f.add(f.p.join(f.data, 'inside'));
  f.entries.get(f.work)!.real = real;
  f.entries.get(f.work)!.ino = f.entries.get(real)!.ino;
  expect(() => checkHeldWorkspacePath(f.work, f.data, f.io, platform)).toThrow(
    'QUARANTINE_INVALID',
  );
  const separate = f.add(f.p.join(f.base, 'separate'));
  expect(() => checkHeldWorkspacePath(f.work, separate, f.io, platform)).not.toThrow();
});

it('rejects unavailable native directory metadata', () => {
  const f = fixture('win32');
  const volume = '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\';
  for (const input of [f.work, f.data]) {
    const real = f.add(win32.join(volume, win32.basename(input)), {
      ino: f.entries.get(input)!.ino,
    });
    f.entries.get(input)!.real = real;
  }
  let unavailableReads = 0;
  const io = {
    ...f.io,
    statSync: (path: string, options: { bigint: true }) => {
      if (path === volume) {
        unavailableReads++;
        throw Object.assign(new Error('fixture'), { code: 'EISDIR' });
      }
      return f.io.statSync(path, options);
    },
  } as typeof fs;
  expect(() => checkHeldWorkspacePath(f.work, f.data, io, 'win32')).toThrow('QUARANTINE_INVALID');
  expect(unavailableReads).toBe(1);
});

it.each(['linux', 'darwin', 'win32'] as const)(
  'applies the storage directory policy on %s',
  (platform) => {
    const f = fixture(platform);
    const target = f.add(f.p.join(f.base, 'target'));
    Object.assign(f.entries.get(f.work)!, {
      link: target,
      real: target,
      ino: f.entries.get(target)!.ino,
    });
    expect(() => checkHeldWorkspacePath(f.work, f.data, f.io, platform)).not.toThrow();
    f.entries.get(f.data)!.link = f.work;
    expect(() => checkHeldWorkspacePath(f.work, f.data, f.io, platform)).toThrow(
      'QUARANTINE_INVALID',
    );
  },
);

it.each(['/var', '/tmp'])('accepts system directory policy case %#', (alias) => {
  const f = fixture('darwin');
  const target = f.add('/private' + alias);
  f.add(alias, { link: target, uid: 0, ino: f.entries.get(target)!.ino, real: target });
  expect(() => checkHeldWorkspacePath(f.work, alias + '/new', f.io, 'darwin')).not.toThrow();
  f.entries.get(alias)!.uid = 1000;
  expect(() => checkHeldWorkspacePath(f.work, alias + '/new', f.io, 'darwin')).toThrow(
    'QUARANTINE_INVALID',
  );
  f.entries.get(alias)!.uid = 0;
  f.entries.get(alias)!.link = '/elsewhere';
  expect(() => checkHeldWorkspacePath(f.work, alias + '/new', f.io, 'darwin')).toThrow(
    'QUARANTINE_INVALID',
  );
});

it.each(['ENOENT', 'EACCES', 'EPERM', 'EIO', 'ELOOP', 'ENOTDIR'])(
  'rejects uncertain resolution case %#',
  (code) => {
    const f = fixture('linux');
    for (const operation of ['lstatSync', 'statSync', 'realpathSync'] as const) {
      const io = {
        ...f.io,
        [operation]: () => {
          throw Object.assign(new Error('fixture'), { code });
        },
      };
      expect(() => checkHeldWorkspacePath(f.work, f.data, io, 'linux')).toThrow(
        'QUARANTINE_INVALID',
      );
    }
  },
);

it.each(['linux', 'darwin', 'win32'] as const)(
  'requires usable directory identities on %s',
  (platform) => {
    for (const side of ['work', 'data'] as const) {
      const f = fixture(platform);
      f.entries.get(f[side])!.ino = 0n;
      expect(() => checkHeldWorkspacePath(f.work, f.data, f.io, platform)).toThrow(
        'QUARANTINE_INVALID',
      );
      f.entries.get(f[side])!.ino = 100n;
      f.entries.get(f[side])!.file = true;
      expect(() => checkHeldWorkspacePath(f.work, f.data, f.io, platform)).toThrow(
        'QUARANTINE_INVALID',
      );
    }
  },
);

it.each(['linux', 'darwin', 'win32'] as const)(
  'requires usable ancestor identities on %s',
  (platform) => {
    const f = fixture(platform);
    f.entries.get(f.base)!.ino = 0n;
    expect(() => checkHeldWorkspacePath(f.work, f.data, f.io, platform)).toThrow(
      'QUARANTINE_INVALID',
    );
  },
);

it('accepts native system directory paths', (context) => {
  if (process.platform !== 'darwin') context.skip('System directory check requires macOS');
  if (!root.startsWith('/private/var/') && !root.startsWith('/private/tmp/'))
    context.skip('The temporary directory does not use a system alias');
  const alias = root.slice('/private'.length);
  expect(() => check(join(root, 'work'), join(alias, 'data'))).not.toThrow();
  expect(() => check(join(alias, 'work'), join(root, 'data'))).not.toThrow();
});

it('accepts separate directories and ordinary first use without writes', () => {
  const work = join(root, 'work'),
    data = join(root, 'data');
  expect(() => check(work, data)).not.toThrow();
  expect(fs.readdirSync(root)).toEqual([]);
  fs.mkdirSync(work);
  fs.mkdirSync(data);
  expect(() => check(work, data)).not.toThrow();
  expect(() => check(join(root, 'adapter'), join(root, 'quarantine', 'owner'))).not.toThrow();
  expect(() => check(work, join(work, 'new'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(work, 'new'), work)).toThrow('QUARANTINE_INVALID');
});

it.for(['junction', 'dir'] as const)(
  'compares native directory identities case %#',
  (type, context) => {
    if (type === 'junction' && process.platform !== 'win32')
      context.skip('Junctions require Windows');
    const target = join(root, 'target'),
      alias = join(root, 'alias');
    fs.mkdirSync(target);
    directoryLink(target, alias, type, context);
    expect(() => check(alias, target)).toThrow('QUARANTINE_INVALID');
    expect(() => check(join(alias, 'new'), join(target, 'new', 'child'))).toThrow(
      'QUARANTINE_INVALID',
    );
    expect(() => check(alias, join(root, 'separate'))).not.toThrow();
    expect(() => check(join(root, 'separate'), alias)).toThrow('QUARANTINE_INVALID');
  },
);

it('rejects unresolved native entries', (context) => {
  const alias = join(root, 'alias');
  directoryLink(
    join(root, 'absent'),
    alias,
    process.platform === 'win32' ? 'junction' : 'dir',
    context,
  );
  expect(() => check(alias, join(root, 'data'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(alias, 'child'), join(root, 'data'))).toThrow('QUARANTINE_INVALID');
});

it('compares native directory spellings', (context) => {
  if (process.platform !== 'win32') context.skip('Native spelling check requires Windows');
  const target = join(root, 'Directory With A Long Name');
  fs.mkdirSync(target);
  const short = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:HELD_PATH_TEST_DIRECTORY).ShortPath',
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, HELD_PATH_TEST_DIRECTORY: target },
      windowsHide: true,
    },
  ).trim();
  if (!short || short.toLowerCase() === target.toLowerCase())
    context.skip('The temporary volume did not assign a short name');
  expect(fs.realpathSync.native(short)).toBe(fs.realpathSync.native(target));
  expect(() => check(short, join(target, 'new'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(target, join(short, 'new'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(short, join(root, 'separate'))).not.toThrow();
  expect(() => check(join(root, 'separate'), join(short, 'new'))).not.toThrow();
});
