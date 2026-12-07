import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  captureSnapshot,
  ensureShadowRepo,
  isGitWorktree,
  isSnapshotableDirectory,
  pruneStaleShadowRepos,
  restoreSnapshot,
  sameSnapshot,
} from '../src/checkpoint.mjs';

test('shadow git checkpoint works on non-git directories, preserves ignored files, and guards external drift', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-nongit-'));
  const workDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-store');
  try {
    mkdirSync(workDir, { recursive: true });
    assert.equal(await isGitWorktree(workDir), false);
    assert.equal(await isSnapshotableDirectory(workDir), true);

    writeFileSync(join(workDir, '.gitignore'), '.env\ndist/\n');
    writeFileSync(join(workDir, 'hello.txt'), 'v1\n');
    writeFileSync(join(workDir, '.env'), 'SECRET=keep-me\n');
    mkdirSync(join(workDir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(workDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    mkdirSync(join(workDir, 'dist'), { recursive: true });
    writeFileSync(join(workDir, 'dist', 'bundle.js'), 'console.log(1);\n');

    const before = await captureSnapshot(workDir, { storageDir });
    assert.equal(before.engine, 'shadow-git');
    assert.equal(before.isGit, false);
    assert.equal(existsSync(join(workDir, '.git')), false);

    writeFileSync(join(workDir, 'hello.txt'), 'v2\n');
    writeFileSync(join(workDir, 'created.txt'), 'new file\n');
    const after = await captureSnapshot(workDir, { storageDir });
    assert.equal(sameSnapshot(before, after), false);

    // Out-of-band manual edit must trigger drift guard
    writeFileSync(join(workDir, 'hello.txt'), 'v3-manual\n');
    await assert.rejects(
      () => restoreSnapshot(workDir, after, before, { storageDir }),
      /changed externally/i,
    );

    // Revert manual drift and execute rollback
    writeFileSync(join(workDir, 'hello.txt'), 'v2\n');
    await restoreSnapshot(workDir, after, before, { storageDir });
    assert.equal(readFileSync(join(workDir, 'hello.txt'), 'utf8'), 'v1\n');
    assert.equal(existsSync(join(workDir, 'created.txt')), false);
    // Ignored files and node_modules must remain untouched!
    assert.equal(readFileSync(join(workDir, '.env'), 'utf8'), 'SECRET=keep-me\n');
    assert.equal(readFileSync(join(workDir, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'module.exports = 1;\n');
    assert.equal(readFileSync(join(workDir, 'dist', 'bundle.js'), 'utf8'), 'console.log(1);\n');
    const restored = await captureSnapshot(workDir, { storageDir });
    assert.equal(sameSnapshot(restored, before), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shadow git checkpoint handles git repos with dirty nested submodules without polluting .git refs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-submod-'));
  const subRepo = join(root, 'sub-origin');
  const superRepo = join(root, 'super');
  const storageDir = join(root, 'shadow-store');
  try {
    mkdirSync(subRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: subRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: subRepo });
    writeFileSync(join(subRepo, 'lib.txt'), 'sub-v1\n');
    execFileSync('git', ['add', 'lib.txt'], { cwd: subRepo });
    execFileSync('git', ['commit', '-m', 'sub init'], { cwd: subRepo });

    mkdirSync(superRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: superRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: superRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: superRepo });
    writeFileSync(join(superRepo, 'root.txt'), 'root-v1\n');
    execFileSync('git', ['add', 'root.txt'], { cwd: superRepo });
    execFileSync('git', ['commit', '-m', 'super init'], { cwd: superRepo });
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'sub'], {
      cwd: superRepo,
    });
    execFileSync('git', ['commit', '-m', 'add submodule'], { cwd: superRepo });

    // Make the submodule dirty before the turn starts
    writeFileSync(join(superRepo, 'sub', 'dirty.txt'), 'uncommitted inside submodule\n');

    const before = await captureSnapshot(superRepo, { storageDir });
    writeFileSync(join(superRepo, 'root.txt'), 'root-v2\n');
    const after = await captureSnapshot(superRepo, { storageDir });
    assert.equal(sameSnapshot(before, after), false);

    // Target repo .git must NOT be polluted with refs/dsh-turn-rollback
    const pollutedRefs = execFileSync('git', ['for-each-ref', 'refs/dsh-turn-rollback'], {
      cwd: superRepo,
      encoding: 'utf8',
    });
    assert.equal(pollutedRefs.trim(), '');

    // Rollback succeeds despite dirty submodule and restores root.txt
    await restoreSnapshot(superRepo, after, before, { storageDir });
    assert.equal(readFileSync(join(superRepo, 'root.txt'), 'utf8'), 'root-v1\n');
    assert.equal(readFileSync(join(superRepo, 'sub', 'dirty.txt'), 'utf8'), 'uncommitted inside submodule\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shadow git checkpoint skips newly initialized empty nested git repos without failing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-empty-nested-'));
  const workDir = join(root, 'workspace');
  const nestedDir = join(workDir, 'scratch-repo');
  const storageDir = join(root, 'shadow-store');
  try {
    mkdirSync(nestedDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: nestedDir });
    writeFileSync(join(nestedDir, 'uncommitted.txt'), 'nested-draft\n');
    writeFileSync(join(workDir, 'app.txt'), 'v1\n');

    const snap1 = await captureSnapshot(workDir, { storageDir });
    writeFileSync(join(workDir, 'app.txt'), 'v2\n');
    const snap2 = await captureSnapshot(workDir, { storageDir });
    assert.equal(sameSnapshot(snap1, snap2), false);

    await restoreSnapshot(workDir, snap2, snap1, { storageDir });
    assert.equal(readFileSync(join(workDir, 'app.txt'), 'utf8'), 'v1\n');
    assert.equal(readFileSync(join(nestedDir, 'uncommitted.txt'), 'utf8'), 'nested-draft\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent ensureShadowRepo and captureSnapshot calls share initialization safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-concurrent-'));
  const workDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-store');
  try {
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, 'a.txt'), 'hello\n');

    const results = await Promise.all([
      ensureShadowRepo(workDir, storageDir),
      ensureShadowRepo(workDir, storageDir),
      captureSnapshot(workDir, { storageDir }),
      captureSnapshot(workDir, { storageDir }),
    ]);
    assert.equal(results[0].shadowDir, results[1].shadowDir);
    assert.equal(sameSnapshot(results[2], results[3]), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restoreSnapshot reports a clear error when shadow repo storage is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-missing-shadow-'));
  const workDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-store');
  try {
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, 'a.txt'), 'v1\n');
    const s1 = await captureSnapshot(workDir, { storageDir });
    writeFileSync(join(workDir, 'a.txt'), 'v2\n');
    const s2 = await captureSnapshot(workDir, { storageDir });

    rmSync(s1.shadowDir, { recursive: true, force: true });
    await assert.rejects(
      () => restoreSnapshot(workDir, s2, s1, { storageDir }),
      /snapshot storage is missing/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('captureSnapshot auto-rebuilds corrupted shadow repo and ignores cache/dot-build artifacts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-recover-'));
  const workDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-store');
  try {
    mkdirSync(join(workDir, '.build'), { recursive: true });
    mkdirSync(join(workDir, '.cache'), { recursive: true });
    writeFileSync(join(workDir, 'a.txt'), 'v1\n');
    writeFileSync(join(workDir, '.build', 'bundle.dmg'), 'binary-artifact\n');
    writeFileSync(join(workDir, '.cache', 'tmp.bin'), 'cache-artifact\n');
    const first = await captureSnapshot(workDir, { storageDir });

    // Corrupt the shadow repo HEAD and objects to simulate broken state after external cleanup
    writeFileSync(join(first.shadowDir, 'HEAD'), 'corrupted-head\n');
    rmSync(join(first.shadowDir, 'objects'), { recursive: true, force: true });

    // Cleaning .build/.cache artifacts + capturing again should self-heal instead of throwing
    rmSync(join(workDir, '.build'), { recursive: true, force: true });
    rmSync(join(workDir, '.cache'), { recursive: true, force: true });
    const recovered = await captureSnapshot(workDir, { storageDir });
    assert.equal(recovered.tree, first.tree);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('captureSnapshot tracks build/dist/release unless ignored by .gitignore', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-build-dir-'));
  const workDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-store');
  try {
    mkdirSync(join(workDir, 'build'), { recursive: true });
    writeFileSync(join(workDir, 'build', 'config.txt'), 'v1\n');
    const first = await captureSnapshot(workDir, { storageDir });

    writeFileSync(join(workDir, 'build', 'config.txt'), 'v2\n');
    const second = await captureSnapshot(workDir, { storageDir });
    assert.notEqual(second.tree, first.tree);

    await restoreSnapshot(workDir, second, first, { storageDir });
    assert.equal(readFileSync(join(workDir, 'build', 'config.txt'), 'utf8'), 'v1\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pruneStaleShadowRepos removes expired shadow dirs while keeping recently captured aged repos', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-prune-'));
  const workDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-store');
  const staleDir = join(storageDir, 'shadow-repos', 'stale-repo');
  try {
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, 'a.txt'), 'v1\n');
    const initial = await captureSnapshot(workDir, { storageDir });

    mkdirSync(staleDir, { recursive: true });
    const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    utimesSync(staleDir, oldDate, oldDate);
    utimesSync(initial.shadowDir, oldDate, oldDate);

    // Capturing a new snapshot refreshes activity timestamp so active repos older than 14 days are preserved
    writeFileSync(join(workDir, 'a.txt'), 'v2\n');
    await captureSnapshot(workDir, { storageDir });

    const removed = await pruneStaleShadowRepos(storageDir, '', 14 * 24 * 60 * 60 * 1000);
    assert.equal(removed, 1);
    assert.equal(existsSync(staleDir), false);
    assert.equal(existsSync(initial.shadowDir), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
