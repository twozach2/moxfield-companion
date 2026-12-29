import fs from 'node:fs';
import path from 'node:path';
import { invalidInput } from '@moxfield-companion/domain';

/**
 * Expose a directory (typically the frozen focal runtime resources) under a
 * second path without copying it.
 *
 * Creating a real directory symlink requires privileges on Windows (Developer
 * Mode or an elevated token), so the Windows strategy uses a junction reparse
 * point instead: junctions need no privileges, resolve through stat/realpath
 * like a symlink for directory traversal, and removing the link path never
 * touches the target. POSIX keeps a plain directory symlink.
 *
 * The link path itself must not exist yet; a preexisting entry is refused so
 * an unexpected file or directory is never silently replaced. The target must
 * be an existing directory so a broken link cannot be created silently.
 */
export function linkDirectory(target: string, link: string): void {
  let targetStat: fs.Stats;
  try {
    targetStat = fs.statSync(target);
  } catch {
    throw invalidInput(`cannot link directory: target "${target}" is unreadable`);
  }
  if (!targetStat.isDirectory()) {
    throw invalidInput(`cannot link directory: target "${target}" is not a directory`);
  }
  if (fs.existsSync(link) || linkEntryExists(link)) {
    throw invalidInput(`cannot link directory: link path "${link}" already exists`);
  }
  if (process.platform === 'win32') {
    // Junction targets must be absolute; a trailing separator would be baked
    // into the reparse point.
    fs.symlinkSync(path.resolve(target), link, 'junction');
  } else {
    fs.symlinkSync(target, link, 'dir');
  }
}

/**
 * Detect a dangling junction/symlink, which fs.existsSync misses because it
 * follows the reparse point.
 */
function linkEntryExists(link: string): boolean {
  try {
    fs.lstatSync(link);
    return true;
  } catch {
    return false;
  }
}
