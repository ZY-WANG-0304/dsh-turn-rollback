import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy';
import SessionStore, { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session';
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPromptRegistry from '@deepseek-ai/dsh-system-prompt';
import ToolRegistry from '@deepseek-ai/dsh-tools';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import TurnRollbackService, {
  CHECKPOINT_RECORD_TYPE,
  CHECKPOINTS_LIST_PATH,
  CHECKPOINT_RESTORE_PATH,
  readSessionCheckpoints,
} from '../src/index.mjs';

test('TurnRollbackService uses unified restore-to-after-turn-N semantics with bidirectional code restore and ignored-file safety', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-svc-'));
  const repoDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-storage');
  try {
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    writeFileSync(join(repoDir, '.gitignore'), '.env\nnode_modules/\n');
    writeFileSync(join(repoDir, '.env'), 'SECRET=keep\n');
    mkdirSync(join(repoDir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(repoDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 42;\n');
    writeFileSync(join(repoDir, 'app.js'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.gitignore', 'app.js'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    assert.equal(CHECKPOINT_RECORD_TYPE, 'plugin:dsh-turn-rollback/checkpoint');
    assert.equal(CHECKPOINTS_LIST_PATH, '/api/dsh-turn-rollback/checkpoints');
    assert.equal(CHECKPOINT_RESTORE_PATH, '/api/dsh-turn-rollback/restore');

    const ctx = new Context();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: repoDir }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir }).await();
    try {
      const sessionId = SessionId('rollback-standalone-1');
      const session = ctx.sessions.create(sessionId, { meta: { cwd: repoDir } });

      // Turn 1: modifies app.js -> v = 2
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

      // After Turn 1 only: Turn 1 is latest turn & current code -> hidden (both false)
      const listAfterTurn1 = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(listAfterTurn1.length, 1);
      assert.equal(listAfterTurn1[0].isLatestTurn, true);
      assert.equal(listAfterTurn1[0].isCurrentCode, true);
      assert.equal(listAfterTurn1[0].canRollback, false);
      assert.equal(listAfterTurn1[0].canRewindConversation, false);
      const turn1AfterEvent = session.snapshotEvents().findLast(
        (ev) => ev.type === CHECKPOINT_RECORD_TYPE && ev.data?.turn === 1 && ev.data?.phase === 'after',
      );
      assert.equal(listAfterTurn1[0].rewindAtSeq, turn1AfterEvent.seq);
      assert.ok(listAfterTurn1[0].rewindAtSeq > turn1End.seq);
      assert.equal(listAfterTurn1[0].nextUserPrompt, null);

      // Turn 2: conversation-only (NO code changes)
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

      // After Turn 2 (conversation-only follow-up):
      // - Turn 1: historical turn with same code as current -> canRollback=false, canRewindConversation=true
      // - Turn 2: latest turn & current code -> hidden (both false)
      const listAfterTurn2 = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(listAfterTurn2.length, 2);
      assert.equal(listAfterTurn2[0].isLatestTurn, false);
      assert.equal(listAfterTurn2[0].isCurrentCode, true);
      assert.equal(listAfterTurn2[0].canRollback, false);
      assert.equal(listAfterTurn2[0].canRewindConversation, true);
      assert.equal(listAfterTurn2[0].rewindAtSeq, turn1AfterEvent.seq);
      assert.equal(listAfterTurn2[0].nextUserPrompt, 'Explain what changed');
      assert.equal(listAfterTurn2[1].isLatestTurn, true);
      assert.equal(listAfterTurn2[1].isCurrentCode, true);
      assert.equal(listAfterTurn2[1].canRollback, false);
      assert.equal(listAfterTurn2[1].canRewindConversation, false);
      const turn2AfterEvent = session.snapshotEvents().findLast(
        (ev) => ev.type === CHECKPOINT_RECORD_TYPE && ev.data?.turn === 2 && ev.data?.phase === 'after',
      );
      assert.equal(listAfterTurn2[1].rewindAtSeq, turn2AfterEvent.seq);
      assert.ok(listAfterTurn2[1].rewindAtSeq > turn2End.seq);
      assert.equal(listAfterTurn2[1].nextUserPrompt, null);

      // Turn 3: modifies app.js -> v = 3 AND adds extra.js
      session.append('turn/start', { turn: 3 });
      await ctx.turnRollback.waitForSession(sessionId);
      session.append('step/start', { turn: 3, step: 1 });
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Bump v to 3' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      );
      writeFileSync(join(repoDir, 'app.js'), 'export const v = 3;\n');
      writeFileSync(join(repoDir, 'extra.js'), 'export const extra = true;\n');
      const assistantMsg3 = createAssistantMessage({
        content: [{ type: 'text', text: 'Updated app.js to v = 3.' }],
      });
      session.append(
        'assistant/message',
        { turn: 3, step: 1, message: assistantMsg3, stream: { attempt: 1, revision: 1 } },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn: 3, step: 1 });
      const turn3End = session.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(sessionId);

      // User's repo .git must NOT have refs/dsh-turn-rollback
      const userRepoRefs = execFileSync('git', ['for-each-ref', 'refs/dsh-turn-rollback'], {
        cwd: repoDir,
        encoding: 'utf8',
      });
      assert.equal(userRepoRefs.trim(), '');

      const turn3AfterEvent = session.snapshotEvents().findLast(
        (ev) => ev.type === CHECKPOINT_RECORD_TYPE && ev.data?.turn === 3 && ev.data?.phase === 'after',
      );
      const list = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(list.length, 3);

      // Turn 1: historical turn, code differs from Turn 3 -> both enabled
      assert.equal(list[0].turn, 1);
      assert.equal(list[0].messageId, assistantMsg1.id);
      assert.equal(list[0].isLatestTurn, false);
      assert.equal(list[0].isCurrentCode, false);
      assert.equal(list[0].canRollback, true);
      assert.equal(list[0].canRewindConversation, true);
      assert.equal(list[0].rewindAtSeq, turn1AfterEvent.seq);
      assert.equal(list[0].nextUserPrompt, 'Explain what changed');

      // Turn 2: historical turn (same tree as Turn 1), differs from Turn 3 -> both enabled
      assert.equal(list[1].turn, 2);
      assert.equal(list[1].messageId, assistantMsg2.id);
      assert.equal(list[1].isLatestTurn, false);
      assert.equal(list[1].isCurrentCode, false);
      assert.equal(list[1].canRollback, true);
      assert.equal(list[1].canRewindConversation, true);
      assert.equal(list[1].rewindAtSeq, turn2AfterEvent.seq);
      assert.equal(list[1].nextUserPrompt, 'Bump v to 3');

      // Turn 3: latest turn & current code -> hidden (both false)
      assert.equal(list[2].turn, 3);
      assert.equal(list[2].messageId, assistantMsg3.id);
      assert.equal(list[2].isLatestTurn, true);
      assert.equal(list[2].isCurrentCode, true);
      assert.equal(list[2].canRollback, false);
      assert.equal(list[2].canRewindConversation, false);
      assert.equal(list[2].rewindAtSeq, turn3AfterEvent.seq);
      assert.ok(list[2].rewindAtSeq > turn3End.seq);
      assert.equal(list[2].nextUserPrompt, null);

      // Bidirectional code restore #1: Turn 3 -> Turn 1 (disk reverts to end of Turn 1: v = 2, extra.js removed)
      await ctx.turnRollback.rollbackTurn(sessionId, 1);
      assert.equal(readFileSync(join(repoDir, 'app.js'), 'utf8'), 'export const v = 2;\n');
      assert.equal(existsSync(join(repoDir, 'extra.js')), false);
      // Ignored files remain intact
      assert.equal(readFileSync(join(repoDir, '.env'), 'utf8'), 'SECRET=keep\n');
      assert.equal(readFileSync(join(repoDir, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'module.exports = 42;\n');

      const afterRestoreTo1 = readSessionCheckpoints(session);
      assert.ok(afterRestoreTo1[0].restored);
      const listAtTurn1Code = await ctx.turnRollback.listCheckpoints(sessionId);
      // Turn 1 & Turn 2 match current baseline -> canRollback=false, canRewindConversation=true
      assert.equal(listAtTurn1Code[0].canRollback, false);
      assert.equal(listAtTurn1Code[0].isCurrentCode, true);
      assert.equal(listAtTurn1Code[0].canRewindConversation, true);
      assert.equal(listAtTurn1Code[1].canRollback, false);
      assert.equal(listAtTurn1Code[1].isCurrentCode, true);
      assert.equal(listAtTurn1Code[1].canRewindConversation, true);
      // Turn 3 (latest turn) now differs from current baseline -> canRollback=true, canRewindConversation=false
      assert.equal(listAtTurn1Code[2].isLatestTurn, true);
      assert.equal(listAtTurn1Code[2].isCurrentCode, false);
      assert.equal(listAtTurn1Code[2].canRollback, true);
      assert.equal(listAtTurn1Code[2].canRewindConversation, false);

      // Bidirectional code restore #2: back to Turn 3 (disk restores v = 3 AND extra.js, ignored files intact)
      await ctx.turnRollback.rollbackTurn(sessionId, 3);
      assert.equal(readFileSync(join(repoDir, 'app.js'), 'utf8'), 'export const v = 3;\n');
      assert.equal(readFileSync(join(repoDir, 'extra.js'), 'utf8'), 'export const extra = true;\n');
      assert.equal(readFileSync(join(repoDir, '.env'), 'utf8'), 'SECRET=keep\n');
      assert.equal(readFileSync(join(repoDir, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'module.exports = 42;\n');

      const listBackAtTurn3 = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(listBackAtTurn3[0].canRollback, true);
      assert.equal(listBackAtTurn3[0].isCurrentCode, false);
      assert.equal(listBackAtTurn3[2].canRollback, false);
      assert.equal(listBackAtTurn3[2].isCurrentCode, true);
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
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir }).await();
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
      await ctx.turnRollback.waitForSession(sessionId);

      // Turn 2 also mutates note.txt so Turn 1's post-turn snapshot (`after-turn-1\n`) can be restored.
      session.append('turn/start', { turn: 2 });
      const decision2 = await ctx.waterfall(
        'agent/pre-step',
        {
          agent: fakeAgent,
          messages: [],
          turn: 2,
          step: 1,
          signal: controller.signal,
          modelSelection: { provider: 'mock', model: 'mock-1' },
        },
        () => Promise.resolve({ kind: 'enter', messages: [] }),
      );
      assert.equal(decision2.kind, 'enter');
      writeFileSync(join(workspaceDir, 'note.txt'), 'after-turn-2\n');
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });

      const checkpoints = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(checkpoints.length, 2);
      assert.equal(checkpoints[0].canRollback, true);
      assert.equal(checkpoints[1].canRollback, false);

      // Verify turn 1 recorded initial `before` baseline while turn 2 skipped redundant `before`
      const rawEntries = readSessionCheckpoints(session);
      assert.ok(rawEntries[0].before, 'turn 1 should retain initial before baseline');
      assert.equal(rawEntries[1].before, undefined, 'intermediate turn should skip before snapshot');

      await ctx.turnRollback.rollbackTurn(sessionId, 1);
      assert.equal(readFileSync(join(workspaceDir, 'note.txt'), 'utf8'), 'after-turn-1\n');
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('TurnRollbackService handles fresh forks, resumed forks (drift guard intact), and re-fork seed cutoffs via agent/created', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-fork-'));
  const workspaceDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-storage');
  const sessionsDir = join(root, 'sessions');
  try {
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'counter.txt'), 'v0\n');

    const ctx = new Context();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(JsonlPersistence, { root: sessionsDir }).await();
    await ctx.plugin(LlmRuntime).await();
    await ctx.plugin(SystemPromptRegistry, { personaPrefix: 'Test' }).await();
    await ctx.plugin(ToolRegistry).await();
    await ctx.plugin(NativeToolExecutor).await();
    await ctx.plugin(AgentRegistry).await();
    await ctx.plugin(AgentLoop, { agents: [] }).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir }).await();
    try {
      const createForkViaAgentCreated = async (sourceId, boundarySeq, childId) => {
        const source = ctx.sessions.get(sourceId);
        const seed = buildForkSeed(source.snapshotEvents(), boundarySeq);
        const handle = await ctx.agents.create({
          sessionId: childId,
          seed,
          inheritedEventCount: SessionLogOffset(boundarySeq + 1),
          meta: { cwd: workspaceDir, isSeeded: true },
          agentOptions: { provider: 'mock', model: 'mock-1' },
        });
        return handle;
      };

      const parentId = SessionId('fork-parent-1');
      const parent = ctx.sessions.create(parentId, { meta: { cwd: workspaceDir } });

      // Turn 1: v0 -> v1
      parent.append('turn/start', { turn: 1 });
      await ctx.turnRollback.waitForSession(parentId);
      writeFileSync(join(workspaceDir, 'counter.txt'), 'v1\n');
      const turn1End = parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(parentId);

      // Turn 2: v1 -> v2
      parent.append('turn/start', { turn: 2 });
      writeFileSync(join(workspaceDir, 'counter.txt'), 'v2\n');
      const turn2End = parent.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(parentId);

      // Turn 3: v2 -> v3
      parent.append('turn/start', { turn: 3 });
      writeFileSync(join(workspaceDir, 'counter.txt'), 'v3\n');
      parent.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(parentId);

      const parentList = await ctx.turnRollback.listCheckpoints(parentId);
      const parentEntries = readSessionCheckpoints(parent);
      const turn1RewindSeq = parentList[0].rewindAtSeq;
      const turn2RewindSeq = parentList[1].rewindAtSeq;
      assert.ok(turn1RewindSeq > turn1End.seq, 'Turn 1 rewindAtSeq should include its after checkpoint');
      assert.ok(turn2RewindSeq > turn2End.seq, 'Turn 2 rewindAtSeq should include its after checkpoint');

      // Case A: "Restore conversation only" at Turn 2 (disk stays at v3).
      // Forking at Turn 2's `rewindAtSeq` preserves Turn 2's TRUE `v2` snapshot
      // while `agent/created` (`source: 'startup'`) aligns the child's live baseline to `v3`!
      const childConvOnlyId = SessionId('fork-child-conv-only');
      const childConvOnlyHandle = await createForkViaAgentCreated(parentId, turn2RewindSeq, childConvOnlyId);
      const childConvOnly = childConvOnlyHandle.agent.session;
      const childConvOnlyList = await ctx.turnRollback.listCheckpoints(childConvOnlyId);
      const childConvOnlyEntries = readSessionCheckpoints(childConvOnly);
      assert.equal(childConvOnlyList.length, 2);
      assert.equal(
        childConvOnlyEntries[1].after?.tree,
        parentEntries[1].after?.tree,
        'child Turn 2 after must preserve true v2 snapshot instead of live v3',
      );
      assert.equal(childConvOnlyList[0].turn, 1);
      assert.equal(childConvOnlyList[0].canRollback, true);
      assert.equal(childConvOnlyList[1].turn, 2);
      assert.equal(childConvOnlyList[1].isLatestTurn, true);
      assert.equal(childConvOnlyList[1].isCurrentCode, false);
      assert.equal(childConvOnlyList[1].canRollback, true);

      // In the child session, restoring code to Turn 2 brings disk back to TRUE v2 (not v3)
      await ctx.turnRollback.rollbackTurn(childConvOnlyId, 2);
      assert.equal(readFileSync(join(workspaceDir, 'counter.txt'), 'utf8'), 'v2\n');

      // And continuing to roll back to Turn 1 inside the forked child brings disk to v1
      await ctx.turnRollback.rollbackTurn(childConvOnlyId, 1);
      assert.equal(readFileSync(join(workspaceDir, 'counter.txt'), 'utf8'), 'v1\n');
      await childConvOnlyHandle.dispose();

      // Case B: "Restore conversation & code" at Turn 2 (restore disk to v2 first, then fork at Turn 2 rewindAtSeq).
      writeFileSync(join(workspaceDir, 'counter.txt'), 'v3\n');
      await ctx.turnRollback.rollbackTurn(parentId, 2);
      assert.equal(readFileSync(join(workspaceDir, 'counter.txt'), 'utf8'), 'v2\n');

      const childBothId = SessionId('fork-child-both');
      const childBothHandle = await createForkViaAgentCreated(parentId, turn2RewindSeq, childBothId);
      const childBothListBefore = await ctx.turnRollback.listCheckpoints(childBothId);
      assert.equal(childBothListBefore.length, 2);
      assert.equal(childBothListBefore[0].canRollback, true);
      assert.equal(childBothListBefore[1].isCurrentCode, true);
      assert.equal(childBothListBefore[1].canRollback, false);

      // Case B2: Dispose childBoth with ZERO new turns, edit files manually offline, then
      // resume via real `ctx.agents.resume(...)` (`agent/created` with `source: 'resume'`).
      // Drift guard MUST stay intact and refuse to clobber the manual edit!
      await childBothHandle.dispose();
      writeFileSync(join(workspaceDir, 'counter.txt'), 'v2-manual-offline-edit\n');
      const resumedHandle = await ctx.agents.resume({
        resumeSessionId: childBothId,
        agentOptions: { provider: 'mock', model: 'mock-1' },
      });
      assert.equal(resumedHandle.agent.session.header.isSeeded, true);
      await assert.rejects(
        () => ctx.turnRollback.rollbackTurn(childBothId, 1),
        /changed externally/i,
      );
      assert.equal(readFileSync(join(workspaceDir, 'counter.txt'), 'utf8'), 'v2-manual-offline-edit\n');

      // Restore disk back to v2 and verify rollback on the resumed forked session succeeds
      writeFileSync(join(workspaceDir, 'counter.txt'), 'v2\n');
      await ctx.turnRollback.rollbackTurn(childBothId, 1);
      assert.equal(readFileSync(join(workspaceDir, 'counter.txt'), 'utf8'), 'v1\n');
      await resumedHandle.dispose();

      // Case C: Official Fork button fallback (slices at turn1End.seq, excluding turn 1's after checkpoint):
      // 1) Re-anchors boundary Turn 1 so subsequent turns on the child can roll back to Turn 1.
      // 2) Re-forking back to Turn 1 MUST NOT cross `session/end-seed` (rewindAtSeq falls back to turn1End.seq).
      const childOfficialForkId = SessionId('fork-child-official');
      const childOfficialForkHandle = await createForkViaAgentCreated(parentId, turn1End.seq, childOfficialForkId);
      const childOfficialFork = childOfficialForkHandle.agent.session;

      childOfficialFork.append('turn/start', { turn: 2 });
      writeFileSync(join(workspaceDir, 'counter.txt'), 'v1-alt\n');
      childOfficialFork.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(childOfficialForkId);

      const childOfficialList = await ctx.turnRollback.listCheckpoints(childOfficialForkId);
      assert.equal(childOfficialList.length, 2);
      assert.equal(childOfficialList[0].turn, 1);
      assert.equal(childOfficialList[0].canRollback, true);
      const officialEndSeed = childOfficialFork.snapshotEvents().find((ev) => ev.type === 'session/end-seed');
      assert.ok(officialEndSeed, 'forked session should have session/end-seed');
      assert.equal(
        childOfficialList[0].rewindAtSeq,
        turn1End.seq,
        'rewindAtSeq must not cross session/end-seed when re-forking an official fork',
      );
      assert.ok(childOfficialList[0].rewindAtSeq < officialEndSeed.seq);
      const grandchildSeed = buildForkSeed(childOfficialFork.snapshotEvents(), childOfficialList[0].rewindAtSeq);
      const endSeedMarkers = grandchildSeed.filter(
        (ev) => ev.type === 'session/end-seed' && ev.data?.inherited === true,
      );
      assert.equal(endSeedMarkers.length, 1);

      await ctx.turnRollback.rollbackTurn(childOfficialForkId, 1);
      assert.equal(readFileSync(join(workspaceDir, 'counter.txt'), 'utf8'), 'v1\n');
      await childOfficialForkHandle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('TurnRollbackService exposes autoArchiveSourceOnRewind config via checkpoints endpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-cfg-'));
  const workspaceDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-storage');
  try {
    mkdirSync(workspaceDir, { recursive: true });

    const runWithConfig = async (configOverride, expectedFlag) => {
      const routes = new Map();
      const ctx = new Context();
      await ctx.plugin(SessionStore).await();
      await ctx.plugin(SessionProjectionRegistry).await();
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }).await();
      ctx.provide('connection', {
        fetch: {
          register(route) {
            routes.set(route.path, route);
          },
        },
      });
      await ctx.plugin(TurnRollbackService, { enabled: true, storageDir, ...configOverride }).await();
      try {
        assert.equal(ctx.turnRollback.config.autoArchiveSourceOnRewind, expectedFlag);
        const sessionId = SessionId(`cfg-test-${String(expectedFlag)}`);
        ctx.sessions.create(sessionId, { meta: { cwd: workspaceDir } });
        const listRoute = routes.get(CHECKPOINTS_LIST_PATH);
        assert.ok(listRoute, 'checkpoints list route should be registered');
        const response = await listRoute.fetch(
          new Request(`http://127.0.0.1${CHECKPOINTS_LIST_PATH}?sessionId=${encodeURIComponent(sessionId)}`),
        );
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.checkpoints, []);
        assert.deepEqual(body.config, { autoArchiveSourceOnRewind: expectedFlag });
      } finally {
        await ctx.fiber.dispose();
      }
    };

    await runWithConfig({}, false);
    await runWithConfig({ autoArchiveSourceOnRewind: true }, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
