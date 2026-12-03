// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs';
import { posix, win32 } from 'node:path';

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
  const spelling = (value: string): string => {
    if (platform === 'win32') {
      value = value.replaceAll('/', '\\');
      if (/^\\\\[?.]\\UNC\\/i.test(value)) value = '\\\\' + value.slice(8);
      else if (/^\\\\[?.]\\[a-z]:\\/i.test(value)) value = value.slice(4);
    }
    return value;
  };
  const components = (value: string): string[] =>
    value.slice(paths.parse(value).root.length).split(paths.sep).filter(Boolean);
  const validate = (value: string): void => {
    if (
      platform === 'win32' &&
      components(value).some((part) => part !== '.' && part !== '..' && /[ .]$/.test(part))
    )
      invalid();
  };
  const inside = (parent: string, child: string): boolean => {
    const rel = paths.relative(parent, child);
    return !rel || (!paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + paths.sep));
  };
  const overlaps = (a: string, b: string): boolean => inside(a, b) || inside(b, a);
  const actual = (value: string): string => {
    const root = paths.parse(value).root;
    // Resolve only the starting root/current directory, never the input suffix.
    // Drive-relative and root-relative Windows paths keep the native cwd rules.
    const base = paths.resolve(root || '.');
    const parts = [...components(base), ...components(value)];
    let current = paths.parse(base).root;
    let missing = false;
    const existing = (candidate: string): string | undefined => {
      try {
        io.lstatSync(candidate);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return invalid();
        return undefined;
      }
      try {
        // Native resolution expands Windows short names as well as junctions.
        const real = (io.realpathSync.native ?? io.realpathSync)(candidate);
        if (!io.statSync(real).isDirectory()) return invalid();
        return spelling(real);
      } catch {
        return invalid();
      }
    };
    current = existing(current) ?? invalid();
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') {
        // A missing directory cannot establish what a following parent means.
        if (missing) invalid();
        current = paths.dirname(current);
        continue;
      }
      const candidate = paths.join(current, part);
      if (missing) current = candidate;
      else {
        const real = existing(candidate);
        missing = real === undefined;
        current = real ?? candidate;
      }
    }
    return current;
  };
  // Keep lexical rejection even when a link points outside the workspace.
  const parent = spelling(workspace),
    child = spelling(directory);
  validate(parent);
  validate(child);
  if (
    overlaps(paths.resolve(parent), paths.resolve(child)) ||
    overlaps(actual(parent), actual(child))
  )
    invalid();
}
