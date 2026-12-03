// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs';
import { posix, win32 } from 'node:path';
import { checkPath } from './local-identity.js';

/** Constructor-time separation check, not protection against later filesystem changes. */
export function checkHeldWorkspacePath(
  workspace: string,
  directory: string,
  io: typeof fs = fs,
  platform: NodeJS.Platform = process.platform,
): void {
  const paths = platform === 'win32' ? win32 : posix;
  const invalid = (): never => {
    throw new Error('QUARANTINE_INVALID');
  };
  const components = (value: string): string[] =>
    value.slice(paths.parse(value).root.length).split(paths.sep).filter(Boolean);
  const input = (value: string): string => {
    if (!value || value.includes('\0')) invalid();
    if (platform === 'win32') {
      value = value.replaceAll('/', '\\');
      if (/^\\\\[?.]\\/.test(value) || !/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+(?:\\|$))/i.test(value))
        invalid();
      const names = value
        .replace(/^[a-z]:/i, '')
        .split('\\')
        .filter(Boolean);
      if (
        names.some(
          (part) =>
            /[ .]$/.test(part) ||
            part.includes(':') ||
            /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
        )
      )
        invalid();
    } else if (!paths.isAbsolute(value)) invalid();
    if (components(value).some((part) => part === '.' || part === '..')) invalid();
    const normalized = paths.normalize(value);
    const root = paths.parse(normalized).root;
    return normalized.length > root.length && normalized.endsWith(paths.sep)
      ? normalized.slice(0, -1)
      : normalized;
  };
  const folded = (value: string): string =>
    platform === 'darwin'
      ? value.normalize('NFC').toLowerCase()
      : platform === 'win32'
        ? value.toLowerCase()
        : value;
  type Ancestor = { dev: bigint; ino: bigint; tail: string[]; missing: number };
  const prefix = (a: Ancestor, b: Ancestor): boolean =>
    a.tail.length <= b.tail.length &&
    a.tail.every((part, index) => {
      const left = folded(part),
        right = folded(b.tail[index]);
      // Missing components have no identity yet; compare their spelling conservatively.
      return index >= a.tail.length - a.missing || index >= b.tail.length - b.missing
        ? left.toLowerCase() === right.toLowerCase()
        : left === right;
    });
  const overlaps = (a: Ancestor, b: Ancestor): boolean => prefix(a, b) || prefix(b, a);
  const lexicalInside = (parent: string, child: string): boolean => {
    const rel = paths.relative(folded(parent), folded(child));
    return !rel || (!paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + paths.sep));
  };
  const parent = input(workspace),
    child = input(directory);
  if (lexicalInside(parent, child) || lexicalInside(child, parent)) invalid();

  const inspect = (value: string): Ancestor[] => {
    let current = value;
    const tail: string[] = [];
    // A missing suffix is permitted, but an existing entry must resolve to a directory.
    for (;;) {
      try {
        io.lstatSync(current, { bigint: true });
        break;
      } catch (error) {
        const next = paths.dirname(current);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || next === current) invalid();
        tail.unshift(paths.basename(current));
        current = next;
      }
    }
    const result: Ancestor[] = [];
    const collect = (start: string): void => {
      let cursor = start;
      const suffix = [...tail];
      for (;;) {
        const stat = io.statSync(cursor, { bigint: true });
        if (
          !stat.isDirectory() ||
          typeof stat.dev !== 'bigint' ||
          typeof stat.ino !== 'bigint' ||
          stat.ino === 0n
        )
          invalid();
        result.push({ dev: stat.dev, ino: stat.ino, tail: [...suffix], missing: tail.length });
        const next = paths.dirname(cursor);
        if (next === cursor) break;
        suffix.unshift(paths.basename(cursor));
        cursor = next;
      }
    };
    // Keep both the supplied ancestry and the resolved ancestry, including mount roots.
    collect(current);
    const real = (io.realpathSync.native ?? io.realpathSync)(current);
    if (real !== current) collect(real);
    return result;
  };
  try {
    checkPath(child, io, platform);
    const workspaceAncestors = inspect(parent);
    const directoryAncestors = inspect(child);
    for (const a of workspaceAncestors)
      for (const b of directoryAncestors)
        if (a.dev === b.dev && a.ino === b.ino && overlaps(a, b)) invalid();
  } catch {
    invalid();
  }
}
