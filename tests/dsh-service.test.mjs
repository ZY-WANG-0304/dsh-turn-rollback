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
import SessionStore from '@deepseek-ai/dsh-session-store';
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted';
import { SessionId } from '@deepseek-ai/dsh-session';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import * as SqlitePersistence from '@deepseek-ai/dsh-session-persistence-sqlite';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPromptRegistry from '@deepseek-ai/dsh-system-prompt';
import ToolRegistry from '@deepseek-ai/dsh-tools';
import TurnRollbackService, {
  CHECKPOINT_RECORD_TYPE,
  CHECKPOINTS_LIST_PATH,
  CHECKPOINT_RESTORE_PATH,
  readSessionCheckpoints,
  loadSessionRecordApi,
  checkpointRecordOf,
  SESSION_RECORD_MODULES,
} from '../src/index.mjs';

/**
 * DSH 0.3.0: session construction consumes writable Session data. A prepared
 * Session is store-owned but read-only until it is entered and announced, so
 * tests publish it through the same lifecycle AgentLoop uses.
 * @param {any} ctx
 * @param {any} sessionId
 * @param {{ cwd: string }} meta
 */
async function createPublishedSession(ctx, sessionId, meta) {
  const session = ctx.sessions.prepare(await ctx.sessionData.create(sessionId, meta), { mode: 'create' });
  ctx.sessions.enter(session);
  ctx.sessions.announce(session);
  return session;
}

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
    await ctx.plugin(PersistedSessionDataService).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: repoDir }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir }).await();
    try {
      const sessionId = SessionId('rollback-standalone-1');
      const session = await createPublishedSession(ctx, sessionId, { cwd: repoDir });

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
    await ctx.plugin(PersistedSessionDataService).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir }).await();
    try {
      const sessionId = SessionId('rollback-prestep-1');
      const session = await createPublishedSession(ctx, sessionId, { cwd: workspaceDir });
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

test('JSONL: fork, resume with drift protection, and re-fork', () => verifyForks(JsonlPersistence));
test('SQLite: fork, resume with drift protection, and re-fork', () => verifyForks(SqlitePersistence));

async function verifyForks(persistence) {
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
    await ctx.plugin(persistence, { root: sessionsDir }).await();
    await ctx.plugin(PersistedSessionDataService).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(LlmRuntime).await();
    await ctx.plugin(SystemPromptRegistry, { personaPrefix: 'Test' }).await();
    await ctx.plugin(ToolRegistry).await();
    await ctx.plugin(AgentRegistry).await();
    // 0.3.0 ignores the deprecated `agents` startup config; agents are created
    // through `ctx.agents` and need the persisted Session-data provider mounted.
    await ctx.plugin(AgentLoop).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir }).await();
    try {
      const createForkViaAgentCreated = async (sourceId, boundarySeq, childId) => {
        const source = ctx.sessions.get(sourceId);
        const child = await source.readonlyView().fork(childId, { at: boundarySeq });
        return ctx.agents.createFromData(child, {
          mode: 'create', // Required by 0.3. In 0.4 createFromData always starts a new session.
          agentOptions: { provider: 'mock', model: 'mock-1' },
        });
      };

      const parentId = SessionId('fork-parent-1');
      const parent = await createPublishedSession(ctx, parentId, { cwd: workspaceDir });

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
      const grandchild = await createForkViaAgentCreated(
        childOfficialForkId, childOfficialList[0].rewindAtSeq, SessionId('fork-grandchild'),
      );
      const grandchildSession = grandchild.agent.session;
      const events = grandchildSession.snapshotEvents();
      const endSeedMarkers = events.filter(
        (ev) => ev.type === 'session/end-seed' && ev.data?.inherited === true,
      );
      assert.equal(endSeedMarkers.length, 1);
      const inherited = events.filter((ev) => ev.seq < endSeedMarkers[0].seq);
      assert.equal(inherited.at(-1)?.type, 'turn/end', 'the seed must include the completed first turn');
      assert.deepEqual(inherited, childOfficialFork.snapshotEvents().filter((ev) => ev.seq <= turn1End.seq));
      assert.ok(parentEntries[0].before?.tree);
      assert.equal(readSessionCheckpoints(grandchildSession)[0].before?.tree, parentEntries[0].before.tree);

      // The cut excludes the after snapshot. The grandchild re-anchors it to the live v1-alt.
      grandchildSession.append('turn/start', { turn: 2 });
      writeFileSync(join(workspaceDir, 'counter.txt'), 'grandchild-edit\n');
      grandchildSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(grandchildSession.id);
      await ctx.turnRollback.rollbackTurn(grandchildSession.id, 1);
      assert.equal(readFileSync(join(workspaceDir, 'counter.txt'), 'utf8'), 'v1-alt\n');
      await grandchild.dispose();

      await ctx.turnRollback.rollbackTurn(childOfficialForkId, 1);
      assert.equal(readFileSync(join(workspaceDir, 'counter.txt'), 'utf8'), 'v1\n');
      await childOfficialForkHandle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('TurnRollbackService exposes autoArchiveSourceOnRewind config via checkpoints endpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-cfg-'));
  const workspaceDir = join(root, 'workspace');
  const storageDir = join(root, 'shadow-storage');
  try {
    mkdirSync(workspaceDir, { recursive: true });

    const runWithConfig = async (configOverride, expectedFlag, expectedDiagnostics = null) => {
      const routes = new Map();
      const ctx = new Context();
      await ctx.plugin(SessionStore).await();
      await ctx.plugin(PersistedSessionDataService).await();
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
        await createPublishedSession(ctx, sessionId, { cwd: workspaceDir });
        const listRoute = routes.get(CHECKPOINTS_LIST_PATH);
        assert.ok(listRoute, 'checkpoints list route should be registered');
        const response = await listRoute.fetch(
          new Request(`http://127.0.0.1${CHECKPOINTS_LIST_PATH}?sessionId=${encodeURIComponent(sessionId)}`),
        );
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.checkpoints, []);
        assert.deepEqual(body.config, { autoArchiveSourceOnRewind: expectedFlag });
        if (expectedDiagnostics) {
          // A plugin disabled by configuration must still say so: the routes are
          // registered before every early return, so the browser half is never
          // left guessing why nothing is offered.
          assert.ok(listRoute, 'routes must exist even when the plugin is disabled');
          assert.equal(body.diagnostics.available, expectedDiagnostics.available);
          assert.match(body.diagnostics.reason, expectedDiagnostics.reason);
          await assert.rejects(
            () => ctx.turnRollback.rollbackTurn(sessionId, 1),
            /unavailable/i,
          );
        } else {
          assert.equal(body.diagnostics.available, true);
        }
      } finally {
        await ctx.fiber.dispose();
      }
    };

    await runWithConfig({}, false);
    await runWithConfig({ autoArchiveSourceOnRewind: true }, true);
    await runWithConfig({ enabled: false }, false, {
      available: false,
      reason: /disabled by configuration/,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('session record API is resolved dynamically and the local reader matches DSH plugin records', async () => {
  const { appendPluginRecord, pluginRecordOf } = await import('@deepseek-ai/dsh-session-store');

  // 1. The write API resolves without a static import, and a miss reports why.
  const resolved = await loadSessionRecordApi();
  assert.equal(resolved.specifier, SESSION_RECORD_MODULES[0]);
  assert.equal(typeof resolved.appendPluginRecord, 'function');
  const missing = await loadSessionRecordApi(['@deepseek-ai/definitely-not-installed']);
  assert.match(missing.error, /definitely-not-installed/);

  // 2. Mirroring a record keeps the read path independent of the helper's home.
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-records-'));
  const workspaceDir = join(root, 'workspace');
  try {
    mkdirSync(workspaceDir, { recursive: true });
    const ctx = new Context();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(PersistedSessionDataService).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir: join(root, 'shadow-storage') }).await();
    try {
      assert.equal(ctx.turnRollback.diagnostics.available, true);
      assert.equal(ctx.turnRollback.diagnostics.recordModule, SESSION_RECORD_MODULES[0]);

      const sessionId = SessionId('records-1');
      const session = await createPublishedSession(ctx, sessionId, { cwd: workspaceDir });
      const seq = appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
        turn: 1,
        phase: 'after',
        cwd: workspaceDir,
        snapshot: { tree: 'tree-a', files: {} },
      });
      const event = session.snapshotEvents().find((entry) => entry.seq === seq);
      assert.deepEqual(
        checkpointRecordOf(event),
        pluginRecordOf(event),
        'local reader must agree with the DSH helper it replaced',
      );

      // 3. The canary reports a record that exists but does not index back to the
      // turn it was written for — what a record-format change looks like.
      // (The separate "written but unreadable" branch needs a Session-format
      // change and is not simulated here.)
      const mismatchedSeq = ctx.turnRollback.appendCheckpoint(session, {
        turn: 3,
        phase: 'after',
        cwd: workspaceDir,
        snapshot: { tree: 'tree-b', files: {} },
      });
      ctx.turnRollback.verifyTurnCaptured(session, 2, mismatchedSeq);
      let warnings = ctx.turnRollback.diagnosticsView().warnings;
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].kind, 'checkpoint-unreadable');
      assert.match(warnings[0].message, /no readable checkpoint/);

      // 4. A malformed turn event shape is reported instead of silently ignored.
      ctx.turnRollback.handleSessionEvent(session, { type: 'turn/end', seq: 999, data: {} });
      warnings = ctx.turnRollback.diagnosticsView().warnings;
      assert.equal(warnings.length, 2);
      assert.equal(warnings[1].kind, 'turn-end-shape');

      // 5. The route payload carries the same health so a break is visible.
      assert.equal(ctx.turnRollback.diagnosticsView().available, true);
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('service disables itself with a visible reason when the plugin-record API is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-disabled-'));
  const workspaceDir = join(root, 'workspace');
  // Simulate a DSH build that moved the record API again: no candidate resolves.
  const savedCandidates = SESSION_RECORD_MODULES.splice(0, SESSION_RECORD_MODULES.length);
  try {
    mkdirSync(workspaceDir, { recursive: true });
    const routes = new Map();
    const ctx = new Context();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(PersistedSessionDataService).await();
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }).await();
    ctx.provide('connection', {
      fetch: {
        register(route) {
          routes.set(route.path, route);
        },
      },
    });
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir: join(root, 'shadow-storage') }).await();
    try {
      // The plugin stays mounted (DSH keeps running) but says why it does nothing.
      assert.equal(ctx.turnRollback.diagnostics.available, false);
      assert.match(ctx.turnRollback.diagnostics.reason, /plugin-record API unavailable/);

      const listRoute = routes.get(CHECKPOINTS_LIST_PATH);
      assert.ok(listRoute, 'routes still register so the browser half can explain itself');
      const sessionId = SessionId('disabled-1');
      const response = await listRoute.fetch(
        new Request(`http://127.0.0.1${CHECKPOINTS_LIST_PATH}?sessionId=${encodeURIComponent(sessionId)}`),
      );
      const body = await response.json();
      assert.deepEqual(body.checkpoints, []);
      assert.equal(body.diagnostics.available, false);
      assert.match(body.diagnostics.reason, /unavailable/i);

      // Restoration refuses before touching the working tree.
      await assert.rejects(() => ctx.turnRollback.rollbackTurn(sessionId, 1), /unavailable/i);
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    SESSION_RECORD_MODULES.push(...savedCandidates);
    rmSync(root, { recursive: true, force: true });
  }
});

test('code restore follows the Session workspace, not the recorded one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-livecwd-'));
  const A = join(root, 'A');
  const B = join(root, 'B');
  const storageDir = join(root, 'shadow-storage');
  try {
    for (const dir of [A, B]) {
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
      writeFileSync(join(dir, 'app.js'), 'v1\n');
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
    }

    // DSH resolves a Session's working root through the working-directory
    // service first, so this fake is the real switch a `cd` performs.
    let liveCwd = A;
    const ctx = new Context();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(PersistedSessionDataService).await();
    // SandboxPolicyService waits for `sessionProjections`, so without it the
    // policy never activates and `resolveCwd` silently falls back to header.cwd.
    await ctx.plugin(SessionProjectionRegistry).await();
    ctx.provide('workingDirectory', { get: () => liveCwd });
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: A }).await();
    await ctx.plugin(TurnRollbackService, { enabled: true, storageDir }).await();
    try {
      const sessionId = SessionId('live-cwd-1');
      const session = await createPublishedSession(ctx, sessionId, { cwd: A });

      session.append('turn/start', { turn: 1 });
      await ctx.turnRollback.waitForSession(sessionId);
      writeFileSync(join(A, 'app.js'), 'v2\n');
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(sessionId);

      session.append('turn/start', { turn: 2 });
      await ctx.turnRollback.waitForSession(sessionId);
      writeFileSync(join(A, 'app.js'), 'v3\n');
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
      await ctx.turnRollback.waitForSession(sessionId);

      // The write side must really record the capture directory, otherwise the
      // comparison below silently passes for every Turn.
      assert.equal(readSessionCheckpoints(session)[0].cwd, A);

      const inA = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(inA[0].canRollback, true);
      assert.equal(inA[0].codeRestoreScope, 'current-workspace');

      // The Session moves to B before any turn completes there: the later
      // records still name A, so only a live comparison can catch this window.
      liveCwd = B;
      const inB = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(inB[0].canRollback, false, 'a Turn captured in A must not offer a code restore from B');
      assert.equal(inB[0].isCurrentCode, false);
      assert.equal(inB[0].codeRestoreScope, 'other-workspace');
      assert.equal(inB[0].canRewindConversation, true, 'conversation rewind stays available');

      const beforeRefusal = readFileSync(join(A, 'app.js'), 'utf8');
      await assert.rejects(
        () => ctx.turnRollback.rollbackTurn(sessionId, 1),
        /captured in .*A.* but this session now works in .*B/s,
      );
      assert.equal(
        readFileSync(join(A, 'app.js'), 'utf8'),
        beforeRefusal,
        'a refused restore must not touch the checkout the Session has left',
      );

      // Returning to A restores the ordinary behaviour.
      liveCwd = A;
      const backInA = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(backInA[0].canRollback, true);
      assert.equal(backInA[0].codeRestoreScope, 'current-workspace');
      await ctx.turnRollback.rollbackTurn(sessionId, 1);
      assert.equal(readFileSync(join(A, 'app.js'), 'utf8'), 'v2\n');
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
