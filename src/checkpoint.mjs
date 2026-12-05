/**
 * Per-turn Git tree + index snapshot and guarded rollback engine.
 * Captures both tracked and untracked files in an isolated temporary Git index
 * without mutating the user's real index or HEAD.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function runGit(cwd, args, indexFile) {
  return execFileAsync('git', args, {
    cwd,
    timeout: 60000,
    maxBuffer: 32 * 1024 * 1024,
    env: indexFile ? { ...process.env, GIT_INDEX_FILE: indexFile } : process.env,
  });
}

/**
 * Check whether `cwd` resides inside a Git worktree.
 * @param {string} cwd
 */
export async function isGitWorktree(cwd) {
  try {
    const { stdout } = await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Capture a snapshot of the full working tree + staging index + HEAD + branch.
 * @param {string} cwd
 * @param {string} [ref]
 */
export async function captureSnapshot(cwd, ref) {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-turn-index-'));
  const tempIndex = join(tempDir, 'index');
  try {
    const index = (await runGit(cwd, ['write-tree'])).stdout.trim();
    const branch = (
      await runGit(cwd, ['symbolic-ref', '-q', 'HEAD']).catch(() => ({ stdout: '' }))
    ).stdout.trim();
    const head = (
      await runGit(cwd, ['rev-parse', '--verify', 'HEAD']).catch(() => ({ stdout: '' }))
    ).stdout.trim();
    await runGit(cwd, ['read-tree', index], tempIndex);
    await runGit(cwd, ['add', '-A', '--', '.'], tempIndex);
    const tree = (await runGit(cwd, ['write-tree'], tempIndex)).stdout.trim();
    if (ref) {
      await runGit(cwd, ['update-ref', ref, tree]);
      await runGit(cwd, ['update-ref', `${ref}-index`, index]);
    }
    const status = await runGit(cwd, [
      'status',
      '--porcelain=v2',
      '-z',
      '--untracked-files=normal',
      '--ignore-submodules=none',
    ]);
    const dirtySubmodule = status.stdout
      .split('\0')
      .some((entry) => /^[12] .. S.(?:M.|.U) /.test(entry));
    return { tree, index, head, branch, dirtySubmodule };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function sameSnapshot(first, second) {
  return (
    Boolean(first?.dirtySubmodule) === Boolean(second?.dirtySubmodule) &&
    first?.tree === second?.tree &&
    first?.index === second?.index &&
    first?.branch === second?.branch &&
    first?.head === second?.head
  );
}

/**
 * Safely restore a workspace from `latest` back to `target`, refusing if out-of-band
 * edits, branch/HEAD switches, or submodule pointer changes occurred.
 * @param {string} cwd
 * @param {any} latest
 * @param {any} target
 */
export async function restoreSnapshot(cwd, latest, target) {
  const current = await captureSnapshot(cwd);
  if (
    latest.branch !== target.branch ||
    latest.head !== target.head ||
    !sameSnapshot(current, latest)
  ) {
    throw new Error('Workspace, staging index, or Git branch changed externally; rollback aborted.');
  }
  if (latest.dirtySubmodule || target.dirtySubmodule) {
    throw new Error('Dirty submodule detected; rollback aborted.');
  }
  for (const field of ['tree', 'index']) {
    if (latest[field] === target[field]) continue;
    const diff = await runGit(cwd, [
      'diff-tree',
      '-r',
      '--raw',
      '-z',
      '--ignore-submodules=none',
      latest[field],
      target[field],
    ]);
    if (diff.stdout.split('\0').some((record) => /^:(?:160000 |[0-7]{6} 160000 )/.test(record))) {
      throw new Error('Turn modified a Git submodule pointer; rollback aborted.');
    }
  }
  if (latest.tree === target.tree) {
    if (latest.index !== target.index) {
      await runGit(cwd, ['read-tree', target.index]);
    }
    return;
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-turn-rollback-'));
  try {
    const patchFile = join(tempDir, 'changes.patch');
    const { stdout } = await execFileAsync(
      'git',
      [
        'diff',
        '--binary',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        latest.tree,
        target.tree,
        '--',
      ],
      { cwd, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 },
    );
    await writeFile(patchFile, stdout);
    const applyArgs = ['apply', '--binary', '--whitespace=nowarn'];
    await runGit(cwd, [...applyArgs, patchFile]);
    try {
      if (latest.index !== target.index) {
        await runGit(cwd, ['read-tree', target.index]);
      }
    } catch (error) {
      await runGit(cwd, [...applyArgs, '--reverse', patchFile]);
      throw error;
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
