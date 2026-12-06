/**
 * Per-turn Shadow Git workspace snapshot and guarded rollback engine.
 *
 * Uses a dedicated hidden bare Shadow Git repository stored outside the user's
 * workspace (`<storageDir>/shadow-repos/<sha256(realpath(cwd))>`) so:
 *   - Non-Git directories are supported seamlessly.
 *   - Git repositories (including monorepos/superprojects with dirty submodules)
 *     never have their `.git` directory or `refs/` mutated.
 *   - Ignored files (from `.gitignore` and default heavy/VCS exclusions like
 *     `.git/`, `node_modules/`, `.DS_Store`) are never captured or deleted on rollback.
 *   - Nested Git repositories / submodules are skipped cleanly (including newly
 *     initialized nested repos with no commits yet) so edits inside submodules
 *     never crash or pollute parent workspace snapshots.
 *   - Rollback applies a surgical binary patch computed from the Shadow Git tree
 *     diff (`latest.tree -> target.tree`), guarded against out-of-band external edits.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** @type {Map<string, Promise<void>>} */
const shadowRepoInitPromises = new Map();

const SHADOW_EXCLUDE_CONTENT = [
  '# Managed by dsh-turn-rollback Shadow Git',
  '.git/',
  '**/.git/',
  '**/.git',
  'node_modules/',
  '**/node_modules/',
  '.DS_Store',
  '**/.DS_Store',
  '',
].join('\n');

function resolveDefaultStorageDir() {
  const envHome = process.env.DSH_HOME;
  const dshHome =
    typeof envHome === 'string' && envHome.trim().length > 0
      ? resolve(envHome.trim())
      : join(homedir(), '.dsh');
  return join(dshHome, 'turn-rollback');
}

async function canonicalCwd(cwd) {
  const resolved = resolve(cwd);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

function runGit(cwd, args, extraEnv) {
  return execFileAsync('git', args, {
    cwd,
    timeout: 60000,
    maxBuffer: 32 * 1024 * 1024,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
}

function runShadowGit(shadowDir, workTree, args, indexFile) {
  const env = indexFile ? { GIT_INDEX_FILE: indexFile } : undefined;
  return runGit(
    workTree,
    [`--git-dir=${shadowDir}`, `--work-tree=${workTree}`, ...args],
    env,
  );
}

function runShadowGitWithStdin(shadowDir, workTree, args, input, indexFile) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      'git',
      [`--git-dir=${shadowDir}`, `--work-tree=${workTree}`, ...args],
      {
        cwd: workTree,
        env: indexFile ? { ...process.env, GIT_INDEX_FILE: indexFile } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const stderrChunks = [];
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      rejectPromise(new Error(`git ${args[0] || ''} timed out`));
    }, 60000);
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise();
      } else {
        const message = Buffer.concat(stderrChunks).toString('utf8').trim();
        rejectPromise(new Error(message || `git ${args[0] || ''} exited with code ${code}`));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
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
 * Check whether `cwd` is an existing directory eligible for Shadow Git snapshots.
 * @param {string} cwd
 */
export async function isSnapshotableDirectory(cwd) {
  if (!cwd || typeof cwd !== 'string') return false;
  try {
    const info = await stat(cwd);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve and lazily initialize the hidden bare Shadow Git directory for `cwd`.
 * @param {string} cwd
 * @param {string} [storageDir]
 */
export async function ensureShadowRepo(cwd, storageDir) {
  const canonical = await canonicalCwd(cwd);
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  const baseDir = resolve(storageDir || resolveDefaultStorageDir());
  const shadowDir = join(baseDir, 'shadow-repos', hash);

  const inFlight = shadowRepoInitPromises.get(shadowDir);
  if (inFlight) {
    await inFlight;
    return { shadowDir, workTree: canonical };
  }

  const initPromise = (async () => {
    await mkdir(shadowDir, { recursive: true });
    if (!existsSync(join(shadowDir, 'HEAD'))) {
      await execFileAsync('git', ['init', '--bare', shadowDir], {
        timeout: 30000,
        maxBuffer: 4 * 1024 * 1024,
      });
      await runGit(canonical, [`--git-dir=${shadowDir}`, 'config', 'core.autocrlf', 'false']).catch(() => {});
      await runGit(canonical, [`--git-dir=${shadowDir}`, 'config', 'core.quotepath', 'false']).catch(() => {});
      await runGit(canonical, [`--git-dir=${shadowDir}`, 'config', 'gc.auto', '0']).catch(() => {});
    }
    const infoDir = join(shadowDir, 'info');
    await mkdir(infoDir, { recursive: true });
    await writeFile(join(infoDir, 'exclude'), SHADOW_EXCLUDE_CONTENT, 'utf8');
  })().finally(() => {
    if (shadowRepoInitPromises.get(shadowDir) === initPromise) {
      shadowRepoInitPromises.delete(shadowDir);
    }
  });
  shadowRepoInitPromises.set(shadowDir, initPromise);
  await initPromise;
  return { shadowDir, workTree: canonical };
}

/**
 * Write the current non-ignored workspace files into a Shadow Git tree object
 * using a disposable index. Nested Git repositories / submodules (reported with
 * trailing `/` by `git ls-files --others`) are skipped so uncommitted nested
 * repos never fail snapshotting.
 * @param {string} shadowDir
 * @param {string} workTree
 */
async function writeWorkingTree(shadowDir, workTree) {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-turn-index-'));
  const tempIndex = join(tempDir, 'index');
  try {
    const { stdout } = await runShadowGit(
      shadowDir,
      workTree,
      ['ls-files', '--others', '--exclude-standard', '-z'],
      tempIndex,
    );
    const filePaths = stdout
      .split('\0')
      .filter((entry) => entry.length > 0 && !entry.endsWith('/'));
    if (filePaths.length > 0) {
      const payload = `${filePaths.join('\0')}\0`;
      await runShadowGitWithStdin(
        shadowDir,
        workTree,
        ['update-index', '--add', '-z', '--stdin'],
        payload,
        tempIndex,
      );
    }
    return (await runShadowGit(shadowDir, workTree, ['write-tree'], tempIndex)).stdout.trim();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function readRealGitMetadata(workTree) {
  if (!(await isGitWorktree(workTree))) {
    return { isGit: false, head: '', branch: '' };
  }
  const branch = (
    await runGit(workTree, ['symbolic-ref', '-q', 'HEAD']).catch(() => ({ stdout: '' }))
  ).stdout.trim();
  const head = (
    await runGit(workTree, ['rev-parse', '--verify', 'HEAD']).catch(() => ({ stdout: '' }))
  ).stdout.trim();
  return { isGit: true, head, branch };
}

/**
 * Capture a Shadow Git snapshot of the workspace working tree without mutating
 * the workspace's own `.git` directory or staging index.
 * @param {string} cwd
 * @param {{ storageDir?: string }} [options]
 */
export async function captureSnapshot(cwd, options = {}) {
  const { shadowDir, workTree } = await ensureShadowRepo(cwd, options.storageDir);
  const [tree, gitMeta] = await Promise.all([
    writeWorkingTree(shadowDir, workTree),
    readRealGitMetadata(workTree),
  ]);
  return {
    engine: 'shadow-git',
    tree,
    shadowDir,
    head: gitMeta.head,
    branch: gitMeta.branch,
    isGit: gitMeta.isGit,
  };
}

export function sameSnapshot(first, second) {
  return (
    first?.tree === second?.tree &&
    (first?.branch ?? '') === (second?.branch ?? '') &&
    (first?.head ?? '') === (second?.head ?? '')
  );
}

/**
 * Safely restore a workspace from `latest` back to `target` using a surgical
 * Shadow Git binary patch, refusing if out-of-band edits or branch/HEAD switches
 * occurred. Never deletes ignored files such as `node_modules` or `.env`.
 * @param {string} cwd
 * @param {any} latest
 * @param {any} target
 * @param {{ storageDir?: string }} [options]
 */
export async function restoreSnapshot(cwd, latest, target, options = {}) {
  const workTree = await canonicalCwd(cwd);
  const shadowDir =
    latest?.shadowDir ||
    target?.shadowDir ||
    (await ensureShadowRepo(workTree, options.storageDir)).shadowDir;

  if (!existsSync(join(shadowDir, 'HEAD'))) {
    throw new Error('Turn rollback snapshot storage is missing or was removed; rollback aborted.');
  }

  const [currentTree, gitMeta] = await Promise.all([
    writeWorkingTree(shadowDir, workTree),
    readRealGitMetadata(workTree),
  ]);
  const current = {
    engine: 'shadow-git',
    tree: currentTree,
    shadowDir,
    head: gitMeta.head,
    branch: gitMeta.branch,
    isGit: gitMeta.isGit,
  };

  if ((latest.branch ?? '') !== (target.branch ?? '') || (latest.head ?? '') !== (target.head ?? '')) {
    throw new Error('Git branch or HEAD changed between turns; rollback aborted.');
  }
  if (!sameSnapshot(current, latest)) {
    throw new Error('Workspace or Git HEAD changed externally since the last turn; rollback aborted.');
  }
  if (latest.tree === target.tree) return;

  const diffTree = await runShadowGit(shadowDir, workTree, [
    'diff-tree',
    '-r',
    '--raw',
    '-z',
    latest.tree,
    target.tree,
  ]);
  if (diffTree.stdout.split('\0').some((record) => /^:(?:160000 |[0-7]{6} 160000 )/.test(record))) {
    throw new Error('Turn modified a Git submodule pointer; rollback aborted.');
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-turn-rollback-'));
  try {
    const patchFile = join(tempDir, 'changes.patch');
    const { stdout } = await execFileAsync(
      'git',
      [
        `--git-dir=${shadowDir}`,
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
      { cwd: workTree, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 },
    );
    if (stdout.length === 0) return;
    await writeFile(patchFile, stdout);
    await runShadowGit(shadowDir, workTree, ['apply', '--binary', '--whitespace=nowarn', patchFile]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
