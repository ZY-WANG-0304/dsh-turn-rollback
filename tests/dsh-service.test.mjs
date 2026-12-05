import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import TurnRollbackService, {
  CHECKPOINT_RECORD_TYPE,
  CHECKPOINTS_LIST_PATH,
  CHECKPOINT_RESTORE_PATH,
  readSessionCheckpoints,
} from '../src/index.mjs';

test('TurnRollbackService captures per-turn Git checkpoints, maps closing assistant messageId, and restores safely', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-svc-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'app.js'), 'export const v = 1;\n');
    execFileSync('git', ['add', 'app.js'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    assert.equal(CHECKPOINT_RECORD_TYPE, 'plugin:dsh-turn-rollback/checkpoint');
    assert.equal(CHECKPOINTS_LIST_PATH, '/api/dsh-turn-rollback/checkpoints');
    assert.equal(CHECKPOINT_RESTORE_PATH, '/api/dsh-turn-rollback/restore');

    const ctx = new Context();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: repoDir }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, pinGitRefs: true }).await();
    try {
      const sessionId = SessionId('rollback-standalone-1');
      const session = ctx.sessions.create(sessionId, { meta: { cwd: repoDir } });

      session.append('turn/start', { turn: 1 });
      await ctx.turnRollback.waitForSession(sessionId);
      session.append('step/start', { turn: 1, step: 1 });
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Bump v to 2' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      );
      writeFileSync(join(repoDir, 'app.js'), 'export const v = 2;\n');
      const assistantMsg = createAssistantMessage({
        content: [{ type: 'text', text: 'Updated app.js to v = 2.' }],
      });
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: assistantMsg, stream: { attempt: 1, revision: 1 } },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn: 1, step: 1 });
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(sessionId);

      const refs = execFileSync('git', ['for-each-ref', 'refs/dsh-turn-rollback'], {
        cwd: repoDir,
        encoding: 'utf8',
      });
      assert.match(refs, /refs\/dsh-turn-rollback\/rollback-standalone-1\/turn-1-before/);
      assert.match(refs, /refs\/dsh-turn-rollback\/rollback-standalone-1\/turn-1-after/);

      const list = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(list.length, 1);
      assert.equal(list[0].turn, 1);
      assert.equal(list[0].messageId, assistantMsg.id);
      assert.equal(list[0].changed, true);
      assert.equal(list[0].canRollback, true);
      assert.equal(list[0].restored, false);

      await ctx.turnRollback.rollbackTurn(sessionId, 1);
      assert.equal(readFileSync(join(repoDir, 'app.js'), 'utf8'), 'export const v = 1;\n');

      const afterRestore = readSessionCheckpoints(session);
      assert.ok(afterRestore[0].restored);
      const listAfter = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(listAfter[0].canRollback, false);
      assert.equal(listAfter[0].restored, true);
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
