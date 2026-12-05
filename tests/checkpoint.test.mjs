import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  captureSnapshot,
  isGitWorktree,
  restoreSnapshot,
  sameSnapshot,
} from '../src/checkpoint.mjs';

test('git turn checkpoint captures tracked + untracked edits and safely rolls back or guards drift', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-test-'));
  try {
    assert.equal(await isGitWorktree(repoDir), false);
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'hello.txt'), 'v1\n');
    execFileSync('git', ['add', 'hello.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    assert.equal(await isGitWorktree(repoDir), true);

    const before = await captureSnapshot(repoDir);
    writeFileSync(join(repoDir, 'hello.txt'), 'v2\n');
    writeFileSync(join(repoDir, 'created.txt'), 'new file\n');
    const after = await captureSnapshot(repoDir);
    assert.equal(sameSnapshot(before, after), false);

    writeFileSync(join(repoDir, 'hello.txt'), 'v3-manual\n');
    await assert.rejects(
      () => restoreSnapshot(repoDir, after, before),
      /changed externally/i,
    );

    writeFileSync(join(repoDir, 'hello.txt'), 'v2\n');
    await restoreSnapshot(repoDir, after, before);
    assert.equal(readFileSync(join(repoDir, 'hello.txt'), 'utf8'), 'v1\n');
    const restored = await captureSnapshot(repoDir);
    assert.equal(sameSnapshot(restored, before), true);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
