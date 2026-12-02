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
  const normalize = (value: string): string => {
    if (platform === 'win32') {
      value = value.replaceAll('/', '\\');
      if (/^\\\\[?.]\\UNC\\/i.test(value)) value = '\\\\' + value.slice(8);
      else if (/^\\\\[?.]\\[a-z]:\\/i.test(value)) value = value.slice(4);
    }
    return paths.resolve(value);
  };
  const inside = (parent: string, child: string): boolean => {
    const rel = paths.relative(parent, child);
    return !rel || (!paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + paths.sep));
  };
  const actual = (value: string): string => {
    const tail: string[] = [];
    let current = value;
    for (;;) {
      // lstat distinguishes an absent suffix from an existing dangling link.
      let stat: fs.Stats;
      try {
        stat = io.lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return invalid();
        const parent = paths.dirname(current);
        if (parent === current) return invalid();
        tail.unshift(paths.basename(current));
        current = parent;
        continue;
      }
      try {
        // Native resolution expands Windows short names as well as junctions.
        const real = (io.realpathSync.native ?? io.realpathSync)(current);
        if (!(stat.isDirectory() || (stat.isSymbolicLink() && io.statSync(current).isDirectory())))
          return invalid();
        return paths.join(normalize(real), ...tail);
      } catch {
        return invalid();
      }
    }
  };
  // Keep lexical rejection even when a link points outside the workspace.
  const parent = normalize(workspace),
    child = normalize(directory);
  if (
    inside(parent, child) ||
    inside(actual(paths.resolve(workspace)), actual(paths.resolve(directory)))
  )
    invalid();
}
