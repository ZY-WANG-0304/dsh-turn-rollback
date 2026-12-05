import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('TurnRollbackService captures per-turn Shadow Git checkpoints, computes rewindAtSeq, and restores safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-svc-'));
  const repoDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-storage');
  try {
    mkdirSync(repoDir, { recursive: true });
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
    await ctx.plugin(TurnRollbackService, { enabled: true, pinGitRefs: true, storageDir }).await();
    try {
      const sessionId = SessionId('rollback-standalone-1');
      const session = ctx.sessions.create(sessionId, { meta: { cwd: repoDir } });

      // Turn 1: modifies app.js (no prior conversation to rewind to)
      session.append('turn/start', { turn: 1 });
      await ctx.turnRollback.waitForSession(sessionId);
      session.append('step/start', { turn: 1, step: 1 });
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Bump v to 2' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      );
      writeFileSync(join(repoDir, 'app.js'), 'export const v = 2;\n');
      const assistantMsg1 = createAssistantMessage({
        content: [{ type: 'text', text: 'Updated app.js to v = 2.' }],
      });
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: assistantMsg1, stream: { attempt: 1, revision: 1 } },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn: 1, step: 1 });
      const turn1End = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(sessionId);

      // Turn 2: conversation-only (NO code changes) -> canRewindConversation=true, canRollback=false
      session.append('turn/start', { turn: 2 });
      await ctx.turnRollback.waitForSession(sessionId);
      session.append('step/start', { turn: 2, step: 1 });
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Explain what changed' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      );
      const assistantMsg2 = createAssistantMessage({
        content: [{ type: 'text', text: 'v was bumped to 2.' }],
      });
      session.append(
        'assistant/message',
        { turn: 2, step: 1, message: assistantMsg2, stream: { attempt: 1, revision: 1 } },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn: 2, step: 1 });
      const turn2End = session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(sessionId);

      // Turn 3: modifies app.js again -> BOTH canRewindConversation=true AND canRollback=true
      session.append('turn/start', { turn: 3 });
      await ctx.turnRollback.waitForSession(sessionId);
      session.append('step/start', { turn: 3, step: 1 });
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Bump v to 3' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      );
      writeFileSync(join(repoDir, 'app.js'), 'export const v = 3;\n');
      const assistantMsg3 = createAssistantMessage({
        content: [{ type: 'text', text: 'Updated app.js to v = 3.' }],
      });
      session.append(
        'assistant/message',
        { turn: 3, step: 1, message: assistantMsg3, stream: { attempt: 1, revision: 1 } },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn: 3, step: 1 });
      session.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(sessionId);

      // User's repo .git must NOT have refs/dsh-turn-rollback
      const userRepoRefs = execFileSync('git', ['for-each-ref', 'refs/dsh-turn-rollback'], {
        cwd: repoDir,
        encoding: 'utf8',
      });
      assert.equal(userRepoRefs.trim(), '');

      const list = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(list.length, 3);

      assert.equal(list[0].turn, 1);
      assert.equal(list[0].messageId, assistantMsg1.id);
      assert.equal(list[0].changed, true);
      assert.equal(list[0].canRollback, true);
      assert.equal(list[0].canRewindConversation, false);
      assert.equal(list[0].rewindAtSeq, null);
      assert.equal(list[0].restored, false);

      assert.equal(list[1].turn, 2);
      assert.equal(list[1].messageId, assistantMsg2.id);
      assert.equal(list[1].changed, false);
      assert.equal(list[1].canRollback, false);
      assert.equal(list[1].canRewindConversation, true);
      assert.equal(list[1].rewindAtSeq, turn1End.seq);

      assert.equal(list[2].turn, 3);
      assert.equal(list[2].messageId, assistantMsg3.id);
      assert.equal(list[2].changed, true);
      assert.equal(list[2].canRollback, true);
      assert.equal(list[2].canRewindConversation, true);
      assert.equal(list[2].rewindAtSeq, turn2End.seq);

      // Restore turn 3 -> app.js reverts to v = 2
      await ctx.turnRollback.rollbackTurn(sessionId, 3);
      assert.equal(readFileSync(join(repoDir, 'app.js'), 'utf8'), 'export const v = 2;\n');

      const afterRestore = readSessionCheckpoints(session);
      assert.ok(afterRestore[2].restored);
      const listAfter = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(listAfter[2].canRollback, false);
      assert.equal(listAfter[2].restored, true);
      // Conversation rewind metadata remains available after code restore
      assert.equal(listAfter[2].canRewindConversation, true);
      assert.equal(listAfter[2].rewindAtSeq, turn2End.seq);
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('TurnRollbackService synchronizes pre-turn capture via agent/pre-step waterfall without explicit waitForSession', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-prestep-'));
  const workspaceDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-storage');
  try {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'note.txt'), 'before-turn-1\n');

    const ctx = new Context();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, pinGitRefs: false, storageDir }).await();
    try {
      const sessionId = SessionId('rollback-prestep-1');
      const session = ctx.sessions.create(sessionId, { meta: { cwd: workspaceDir } });
      const fakeAgent = { id: sessionId, session };
      const controller = new AbortController();

      // Emit turn/start WITHOUT awaiting waitForSession: before-turn snapshot runs asynchronously.
      session.append('turn/start', { turn: 1 });

      // Dispatch standard DSH agent/pre-step waterfall (step === 1).
      // TurnRollbackService must block next() until the `before` snapshot is safely recorded.
      let beforeReadyDuringFallback = false;
      const decision = await ctx.waterfall(
        'agent/pre-step',
        {
          agent: fakeAgent,
          messages: [],
          turn: 1,
          step: 1,
          signal: controller.signal,
          modelSelection: { provider: 'mock', model: 'mock-1' },
        },
        () => {
          beforeReadyDuringFallback = readSessionCheckpoints(session).some(
            (entry) => entry.turn === 1 && Boolean(entry.before),
          );
          return Promise.resolve({ kind: 'enter', messages: [] });
        },
      );
      assert.equal(decision.kind, 'enter');
      assert.equal(beforeReadyDuringFallback, true, 'before snapshot must complete before agent/pre-step resolves');

      // Mutate file immediately after pre-step resolves — before snapshot must already hold `before-turn-1\n`.
      writeFileSync(join(workspaceDir, 'note.txt'), 'after-turn-1\n');
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

      const checkpoints = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(checkpoints.length, 1);
      assert.equal(checkpoints[0].canRollback, true);

      await ctx.turnRollback.rollbackTurn(sessionId, 1);
      assert.equal(readFileSync(join(workspaceDir, 'note.txt'), 'utf8'), 'before-turn-1\n');
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
