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
it('compares equal paths, descendants, siblings and missing suffixes', () => {
  expect(() => check(root, root)).toThrow('QUARANTINE_INVALID');
  expect(() => check(root, join(root, 'missing', 'child'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(root, 'missing', 'child'), root)).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(root, 'work'), join(root, 'work-other'))).not.toThrow();
  expect(() => check(join(root, 'work', 'new'), join(root, 'data', 'new'))).not.toThrow();
  expect(fs.readdirSync(root)).toEqual([]);
});
it('compares directory components in filesystem order', (context) => {
  const workspace = join(root, 'work'),
    target = join(workspace, 'deep');
  const alias = join(root, 'aliases', 'entry');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(join(root, 'aliases'));
  directoryLink(target, alias, process.platform === 'win32' ? 'junction' : 'dir', context);
  const parent = alias + sep + '..';
  expect(() => check(workspace, parent + sep + 'new')).toThrow('QUARANTINE_INVALID');
  expect(() => check(parent, join(workspace, 'new'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(parent + sep + 'child', workspace)).toThrow('QUARANTINE_INVALID');
  expect(() => check(parent, join(root, 'separate'))).not.toThrow();
  expect(() => check(join(root, 'separate'), parent)).not.toThrow();
});
it('requires existing directory components before parent references', () => {
  const separate = join(root, 'separate');
  const missingParent = join(root, 'missing') + sep + '..' + sep + 'other';
  expect(() => check(separate, missingParent)).toThrow('QUARANTINE_INVALID');
  expect(() => check(missingParent, separate)).toThrow('QUARANTINE_INVALID');
  const file = join(root, 'file');
  fs.writeFileSync(file, 'unit fixture');
  expect(() => check(separate, file + sep + '..' + sep + 'other')).toThrow('QUARANTINE_INVALID');
  fs.mkdirSync(join(root, 'existing'));
  expect(() => check(separate, join(root, 'existing') + sep + '..' + sep + 'other')).not.toThrow();
});
it('accepts separate relative directory paths', () => {
  const workspace = join(root, 'work'),
    destination = join(root, 'data');
  fs.mkdirSync(workspace);
  fs.mkdirSync(destination);
  expect(() =>
    check(relative(process.cwd(), workspace), relative(process.cwd(), destination)),
  ).not.toThrow();
});
it.each(['win32', 'linux'] as const)(
  'applies parent components after resolved entries on %s',
  (platform) => {
    const p = platform === 'win32' ? win32 : posix;
    const base = platform === 'win32' ? 'C:\\fixture' : '/fixture';
    const workspace = p.join(base, 'work'),
      alias = p.join(base, 'aliases', 'entry');
    const target = p.join(workspace, 'deep');
    const directories = new Set([
      p.parse(base).root,
      base,
      workspace,
      target,
      p.dirname(alias),
      alias,
    ]);
    const io = {
      ...fs,
      lstatSync: (path: string) => {
        if (!directories.has(path)) throw Object.assign(new Error('fixture'), { code: 'ENOENT' });
        return { isDirectory: () => true };
      },
      realpathSync: (path: string) => (path === alias ? target : path),
      statSync: (path: string) => {
        expect(path).not.toBe(alias);
        return { isDirectory: () => directories.has(path) };
      },
    } as unknown as typeof fs;
    const parent = alias + p.sep + '..';
    expect(() => checkHeldWorkspacePath(workspace, parent + p.sep + 'new', io, platform)).toThrow(
      'QUARANTINE_INVALID',
    );
    expect(() => checkHeldWorkspacePath(parent, p.join(workspace, 'new'), io, platform)).toThrow(
      'QUARANTINE_INVALID',
    );
    expect(() => checkHeldWorkspacePath(parent, p.join(base, 'other'), io, platform)).not.toThrow();
    expect(() =>
      checkHeldWorkspacePath(
        p.join(base, 'other'),
        p.join(base, 'missing') + p.sep + '..' + p.sep + 'next',
        io,
        platform,
      ),
    ).toThrow('QUARANTINE_INVALID');
  },
);
it.each(['entry.', 'entry ', '.. ', '. ', '...', '.. .'])(
  'checks Windows component spelling before normalization: %s',
  (part) => {
    let calls = 0;
    const io = {
      ...fs,
      lstatSync: () => {
        calls++;
        throw new Error('fixture');
      },
    } as typeof fs;
    for (const base of [
      'C:\\fixture',
      '\\\\?\\C:\\fixture',
      '\\\\server\\share\\fixture',
      '\\\\?\\UNC\\server\\share\\fixture',
    ]) {
      const value = base + '\\' + part + '\\..\\next';
      expect(() => checkHeldWorkspacePath('C:\\separate', value, io, 'win32')).toThrow(
        'QUARANTINE_INVALID',
      );
      expect(() => checkHeldWorkspacePath(value, 'C:\\separate', io, 'win32')).toThrow(
        'QUARANTINE_INVALID',
      );
    }
    expect(calls).toBe(0);
  },
);
it('keeps exact dot components and Windows roots distinct from directory names', () => {
  const io = {
    ...fs,
    lstatSync: () => ({ isDirectory: () => true }),
    realpathSync: (path: string) => path,
    statSync: () => ({ isDirectory: () => true }),
  } as unknown as typeof fs;
  expect(() =>
    checkHeldWorkspacePath('C:\\fixture\\work', 'C:\\fixture\\existing\\.\\..\\other', io, 'win32'),
  ).not.toThrow();
  expect(() =>
    checkHeldWorkspacePath('C:\\fixture\\work', '\\\\server\\share.\\other', io, 'win32'),
  ).not.toThrow();
});
it('compares directory aliases and retains lexical rejection', (context) => {
  const target = join(root, 'target'),
    alias = join(root, 'alias');
  fs.mkdirSync(target);
  directoryLink(target, alias, process.platform === 'win32' ? 'junction' : 'dir', context);
  expect(() => check(alias, target)).toThrow('QUARANTINE_INVALID');
  expect(() => check(target, join(alias, 'new', 'child'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(alias, 'new'), join(target, 'new', 'child'))).toThrow(
    'QUARANTINE_INVALID',
  );
  expect(() => check(alias, join(root, 'separate'))).not.toThrow();
  expect(() => check(root, join(alias, 'new'))).toThrow('QUARANTINE_INVALID');
});
it('rejects unresolved directory entries', (context) => {
  const alias = join(root, 'alias');
  directoryLink(
    join(root, 'absent'),
    alias,
    process.platform === 'win32' ? 'junction' : 'dir',
    context,
  );
  expect(() => check(alias, join(root, 'data'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(root, 'work'), join(alias, 'child'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(root, 'work'), alias + sep + '..' + sep + 'other')).toThrow(
    'QUARANTINE_INVALID',
  );
});
it('keeps lexical containment when a directory link resolves elsewhere', (context) => {
  const workspace = join(root, 'work'),
    target = join(root, 'separate');
  fs.mkdirSync(workspace);
  fs.mkdirSync(target);
  const alias = join(workspace, 'alias');
  directoryLink(target, alias, process.platform === 'win32' ? 'junction' : 'dir', context);
  expect(() => check(workspace, join(alias, 'new'))).toThrow('QUARANTINE_INVALID');
});
it.each(['win32', 'linux'] as const)(
  'reconstructs only missing trailing components on %s',
  (platform) => {
    const p = platform === 'win32' ? win32 : posix;
    const base = platform === 'win32' ? 'C:\\fixture' : '/fixture';
    const workspace = p.join(base, 'work'),
      destination = p.join(base, 'data');
    const io = {
      ...fs,
      lstatSync: (path: string) => {
        if (![p.parse(base).root, base, workspace, destination].includes(path))
          throw Object.assign(new Error('fixture'), { code: 'ENOENT' });
        return { isDirectory: () => true };
      },
      realpathSync: (path: string) =>
        path === workspace || path === destination ? p.join(base, 'actual') : path,
      statSync: () => ({ isDirectory: () => true }),
    } as unknown as typeof fs;
    expect(() =>
      checkHeldWorkspacePath(
        p.join(workspace, 'new'),
        p.join(destination, 'new', 'child'),
        io,
        platform,
      ),
    ).toThrow('QUARANTINE_INVALID');
    expect(() =>
      checkHeldWorkspacePath(p.join(workspace, 'new'), p.join(destination, 'other'), io, platform),
    ).not.toThrow();
  },
);
it('rejects non-directory parents', () => {
  const file = join(root, 'file');
  fs.writeFileSync(file, 'unit fixture');
  expect(() => check(join(root, 'work'), join(file, 'child'))).toThrow('QUARANTINE_INVALID');
});
it('compares symbolic directory paths', (context) => {
  const target = join(root, 'target'),
    alias = join(root, 'alias');
  fs.mkdirSync(target);
  directoryLink(target, alias, 'dir', context);
  expect(() => check(alias, join(target, 'new'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(join(root, 'separate'), alias)).not.toThrow();
});
it('compares native Windows path spellings', (context) => {
  if (process.platform !== 'win32') context.skip('Windows path spellings require Windows');
  const target = join(root, 'Directory With A Long Name');
  fs.mkdirSync(target);
  expect(() => check(win32.toNamespacedPath(target), join(target.toUpperCase(), 'new'))).toThrow(
    'QUARANTINE_INVALID',
  );
  expect(() => check(win32.toNamespacedPath(target), join(root, 'separate'))).not.toThrow();
});
it('compares native Windows short directory names', (context) => {
  if (process.platform !== 'win32') context.skip('Windows short names require Windows');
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
    context.skip('The temporary volume did not assign an 8.3 name to the new directory');
  expect(fs.realpathSync.native(short)).toBe(fs.realpathSync.native(target));
  expect(() => check(short, join(target, 'new'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(target, join(short, 'new'))).toThrow('QUARANTINE_INVALID');
  expect(() => check(short, join(root, 'separate'))).not.toThrow();
});
it.each(['ENOENT', 'EACCES', 'EPERM', 'EIO', 'ELOOP'])(
  'rejects unresolved existing entries: %s',
  (code) => {
    const io = {
      ...fs,
      lstatSync: () => ({ isDirectory: () => true }),
      realpathSync: () => {
        throw Object.assign(new Error('fixture'), { code });
      },
    } as unknown as typeof fs;
    expect(() => checkHeldWorkspacePath(join(root, 'work'), join(root, 'data'), io)).toThrow(
      'QUARANTINE_INVALID',
    );
  },
);
it.each(['EACCES', 'EPERM', 'EIO', 'ELOOP', 'ENOTDIR'])(
  'rejects uncertain resolution: %s',
  (code) => {
    const io = {
      ...fs,
      lstatSync: () => {
        throw Object.assign(new Error('fixture'), { code });
      },
    } as typeof fs;
    expect(() => checkHeldWorkspacePath(join(root, 'work'), join(root, 'data'), io)).toThrow(
      'QUARANTINE_INVALID',
    );
  },
);
it.each(['win32', 'linux'] as const)('compares resolved synthetic paths on %s', (platform) => {
  const p = platform === 'win32' ? win32 : posix;
  const base = platform === 'win32' ? 'C:\\fixture' : '/fixture';
  const workspace = p.join(base, 'work');
  const destination = p.join(base, 'data');
  const io = {
    ...fs,
    lstatSync: () => ({ isDirectory: () => true }),
    realpathSync: (path: string) =>
      path === workspace
        ? p.join(base, 'actual')
        : path === destination
          ? p.join(base, 'actual', 'child')
          : path,
    statSync: () => ({ isDirectory: () => true }),
  } as unknown as typeof fs;
  expect(() => checkHeldWorkspacePath(workspace, destination, io, platform)).toThrow(
    'QUARANTINE_INVALID',
  );
});
it('compares Windows namespace and case variants with synthetic paths', () => {
  const io = {
    ...fs,
    lstatSync: () => {
      throw new Error('Lexical check must finish first');
    },
  } as typeof fs;
  for (const [workspace, destination] of [
    ['C:\\Fixture', '\\\\?\\c:\\fixture\\child'],
    ['\\\\server\\share\\work', '\\\\?\\UNC\\SERVER\\share\\work\\child'],
    ['C:\\Fixture', '\\\\.\\C:\\fixture'],
  ])
    expect(() => checkHeldWorkspacePath(workspace, destination, io, 'win32')).toThrow(
      'QUARANTINE_INVALID',
    );
});
