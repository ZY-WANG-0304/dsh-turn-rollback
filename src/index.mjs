/**
 * Cordis service plugin `dsh-turn-rollback`:
 * - Listens to DSH `turn/start` and `turn/end` events across all sessions (both
 *   native LLM turns and external CLI turns).
 * - Records Shadow Git workspace checkpoints into the durable Session log via
 *   `appendPluginRecord(session, 'plugin:dsh-turn-rollback/checkpoint', ...)`
 *   without mutating the workspace's own `.git` directory or requiring a Git repo.
 * - Computes per-turn conversation rewind boundaries (`rewindAtSeq`,
 *   `canRewindConversation`) so the browser half (`./client`) can offer a
 *   3-mode Rewind menu right from `conversation.chat.assistant-actions`.
 * - Exposes authenticated HTTP routes under `ctx.connection.fetch` (when mounted)
 *   so the browser half (`./client`) can query checkpoint availability and trigger
 *   guarded turn rollbacks right from `conversation.chat.assistant-actions`.
 */

import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session';
import {
  captureSnapshot,
  ensureShadowRepo,
  isGitWorktree,
  isSnapshotableDirectory,
  restoreSnapshot,
  sameSnapshot,
} from './checkpoint.mjs';

export {
  captureSnapshot,
  ensureShadowRepo,
  isGitWorktree,
  isSnapshotableDirectory,
  restoreSnapshot,
  sameSnapshot,
} from './checkpoint.mjs';

export const CHECKPOINT_RECORD_TYPE = 'plugin:dsh-turn-rollback/checkpoint';
export const CHECKPOINTS_LIST_PATH = '/api/dsh-turn-rollback/checkpoints';
export const CHECKPOINT_RESTORE_PATH = '/api/dsh-turn-rollback/restore';

function safeRefSegment(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
}

function hasNonEmptyTextBlock(message) {
  const blocks = message?.content;
  if (!Array.isArray(blocks)) return false;
  return blocks.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '');
}

/**
 * Extract per-turn rewind metadata and recorded Shadow Git checkpoints from a
 * DSH Session's durable log.
 *
 * Every completed turn with a closing assistant `messageId` is included even if
 * it made no workspace file changes (`changed: false`), so the UI can still
 * expose "Rewind conversation only" when a prior turn boundary exists.
 *
 * Semantics of `rewindAtSeq`:
 *   - Rolling back turn `N` restores workspace files to turn `N`'s `before`
 *     snapshot (i.e. the state right before turn `N` started / after turn `N-1`).
 *   - Matching that boundary, `rewindAtSeq` is the `seq` of the previous
 *     completed turn's `turn/end` event (`turn < N`), which is guaranteed to be
 *     a clean closed-turn fork boundary for `ctx.sessions.fork({ sessionId, atSeq })`.
 *   - For turn 1 (when no prior completed turn exists), `rewindAtSeq` is `null`
 *     and `canRewindConversation` is `false`.
 * @param {any} session
 */
export function readSessionCheckpoints(session) {
  const byTurn = new Map();
  const closingMessageIdByTurn = new Map();
  const turnEndSeqByTurn = new Map();
  const seenTurns = new Set();
  let lastCompletedTurnEndSeq = null;
  const rewindAtSeqByTurn = new Map();

  for (const event of session.snapshotEvents()) {
    if (event.type === 'turn/start') {
      const turn = event.data?.turn;
      if (typeof turn === 'number') {
        seenTurns.add(turn);
        if (!rewindAtSeqByTurn.has(turn)) {
          rewindAtSeqByTurn.set(turn, lastCompletedTurnEndSeq);
        }
      }
      continue;
    }
    if (event.type === 'turn/end') {
      const turn = event.data?.turn;
      if (typeof turn === 'number') {
        seenTurns.add(turn);
        if (typeof event.seq === 'number') {
          turnEndSeqByTurn.set(turn, event.seq);
          lastCompletedTurnEndSeq = event.seq;
        }
      }
      continue;
    }
    if (event.type === 'assistant/message') {
      const turn = event.data?.turn;
      const message = event.data?.message;
      if (typeof turn === 'number' && typeof message?.id === 'string' && hasNonEmptyTextBlock(message)) {
        seenTurns.add(turn);
        closingMessageIdByTurn.set(turn, message.id);
      }
      continue;
    }
    const record = pluginRecordOf(event);
    if (!record || record.type !== CHECKPOINT_RECORD_TYPE) continue;
    const data = record.data;
    if (!data || typeof data !== 'object' || typeof data.turn !== 'number') continue;
    if (data.phase === 'before' || data.phase === 'after' || data.phase === 'restored') {
      seenTurns.add(data.turn);
      const entry = byTurn.get(data.turn) || { turn: data.turn, cwd: data.cwd };
      entry[data.phase] = data.snapshot;
      if (data.cwd) entry.cwd = data.cwd;
      if (typeof data.changed === 'boolean') entry.changed = data.changed;
      byTurn.set(data.turn, entry);
    }
  }

  const sortedTurns = [...seenTurns].sort((left, right) => left - right);
  const results = [];
  let fallbackPrevTurnEndSeq = null;
  for (const turn of sortedTurns) {
    const existing = byTurn.get(turn) || { turn };
    const rewindAtSeq = rewindAtSeqByTurn.has(turn)
      ? rewindAtSeqByTurn.get(turn)
      : fallbackPrevTurnEndSeq;
    const messageId = closingMessageIdByTurn.get(turn) ?? null;
    const turnEndSeq = turnEndSeqByTurn.get(turn) ?? null;
    if (typeof turnEndSeq === 'number') {
      fallbackPrevTurnEndSeq = turnEndSeq;
    }
    results.push({
      ...existing,
      messageId,
      rewindAtSeq: typeof rewindAtSeq === 'number' ? rewindAtSeq : null,
      canRewindConversation: typeof rewindAtSeq === 'number',
    });
  }
  return results;
}

export class TurnRollbackService extends Service {
  static inject = ['sessions'];

  static Config = z.object({
    enabled: z.boolean().default(true),
    pinGitRefs: z.boolean().default(true),
    storageDir: z.string().default(''),
  });

  constructor(ctx, config) {
    super(ctx, 'turnRollback');
    this.config = config;
    /** @type {Map<string, Promise<void>>} */
    this.sessionChains = new Map();
    /** @type {Map<string, Map<number, any>>} */
    this.beforeBySession = new Map();
  }

  enqueue(sessionId, task) {
    const previous = this.sessionChains.get(sessionId) ?? Promise.resolve();
    const next = previous
      .then(task, task)
      .catch((error) => {
        this.ctx.logger?.warn(`turn-rollback[${sessionId}]: ${error?.message || error}`);
      })
      .finally(() => {
        if (this.sessionChains.get(sessionId) === next) {
          this.sessionChains.delete(sessionId);
        }
      });
    this.sessionChains.set(sessionId, next);
    return next;
  }

  resolveCwd(session) {
    const sandboxPolicy = this.ctx.get?.('sandboxPolicy');
    if (sandboxPolicy) {
      try {
        return sandboxPolicy.resolve({ session }).workspaceRoot;
      } catch {}
    }
    return session?.header?.cwd || process.cwd();
  }

  async waitForSession(sessionId) {
    await (this.sessionChains.get(sessionId) ?? Promise.resolve());
  }

  async captureBeforeTurn(session, turn) {
    if (this.beforeBySession.get(session.id)?.has(turn)) return;
    const cwd = this.resolveCwd(session);
    if (!(await isSnapshotableDirectory(cwd))) return;
    const ref = this.config.pinGitRefs
      ? `refs/dsh-turn-rollback/${safeRefSegment(session.id)}/turn-${turn}-before`
      : undefined;
    const snapshot = await captureSnapshot(cwd, {
      ref,
      storageDir: this.config.storageDir,
    });
    let turns = this.beforeBySession.get(session.id);
    if (!turns) {
      turns = new Map();
      this.beforeBySession.set(session.id, turns);
    }
    turns.set(turn, { cwd, snapshot });
    try {
      appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
        turn,
        phase: 'before',
        cwd,
        snapshot,
      });
    } catch {
      // Session may have been disposed before async git finished
    }
  }

  async captureAfterTurn(session, turn) {
    const beforeEntry = this.beforeBySession.get(session.id)?.get(turn);
    const cwd = beforeEntry?.cwd ?? this.resolveCwd(session);
    if (!(await isSnapshotableDirectory(cwd))) return;
    const ref = this.config.pinGitRefs
      ? `refs/dsh-turn-rollback/${safeRefSegment(session.id)}/turn-${turn}-after`
      : undefined;
    const snapshot = await captureSnapshot(cwd, {
      ref,
      storageDir: this.config.storageDir,
    });
    const changed = beforeEntry ? !sameSnapshot(beforeEntry.snapshot, snapshot) : true;
    try {
      appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
        turn,
        phase: 'after',
        cwd,
        changed,
        snapshot,
      });
    } catch {
      // Session disposed
    }
  }

  /**
   * List rollback-eligible turns for a session.
   * @param {string} sessionId
   */
  async listCheckpoints(sessionId) {
    await this.waitForSession(sessionId);
    const session = this.ctx.sessions.get(sessionId);
    if (!session) return [];
    const entries = readSessionCheckpoints(session);
    return entries.map((entry) => ({
      turn: entry.turn,
      messageId: entry.messageId ?? null,
      changed: Boolean(entry.changed),
      restored: Boolean(entry.restored),
      canRollback: Boolean(entry.before && entry.after && entry.changed && !entry.restored),
      rewindAtSeq: typeof entry.rewindAtSeq === 'number' ? entry.rewindAtSeq : null,
      canRewindConversation: Boolean(entry.canRewindConversation),
    }));
  }

  /**
   * Roll back the workspace of `sessionId` to the state captured right before `turn`.
   * @param {string} sessionId
   * @param {number} turn
   */
  async rollbackTurn(sessionId, turn) {
    await this.waitForSession(sessionId);
    const session = this.ctx.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" is not active.`);
    const agent = this.ctx.get?.('agents')?.get(sessionId);
    if (agent && agent.status === 'running') {
      throw new Error('Cannot rollback while the agent is still running a turn.');
    }
    const entries = readSessionCheckpoints(session);
    const targetEntry = entries.find((entry) => entry.turn === turn);
    if (!targetEntry?.before) {
      throw new Error(`No pre-turn checkpoint recorded for turn ${turn}.`);
    }
    const latestWithAfter = [...entries].reverse().find((entry) => entry.after);
    const latestSnapshot = latestWithAfter?.after ?? targetEntry.after;
    if (!latestSnapshot) {
      throw new Error('No post-turn baseline snapshot available to verify workspace integrity.');
    }
    const cwd = targetEntry.cwd || this.resolveCwd(session);
    await restoreSnapshot(cwd, latestSnapshot, targetEntry.before, {
      storageDir: this.config.storageDir,
    });
    appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
      turn,
      phase: 'restored',
      cwd,
      snapshot: targetEntry.before,
    });
    return { ok: true, turn, cwd };
  }

  async [Service.init]() {
    if (!this.config.enabled) return;

    this.ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') {
        const turn = event.data.turn;
        void this.enqueue(session.id, () => this.captureBeforeTurn(session, turn));
      } else if (event.type === 'turn/end') {
        const turn = event.data.turn;
        void this.enqueue(session.id, () => this.captureAfterTurn(session, turn));
      }
    });

    // Synchronize via DSH's standard `agent/pre-step` waterfall hook so neither native
    // nor external agent loops race ahead of the pre-turn `before` snapshot capture.
    this.ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
      const session = agent?.session;
      if (step === 1 && session && !signal?.aborted) {
        if (typeof turn === 'number' && !this.beforeBySession.get(session.id)?.has(turn)) {
          await this.enqueue(session.id, () => this.captureBeforeTurn(session, turn));
        } else {
          await this.waitForSession(session.id);
        }
      }
      return next();
    });

    this.ctx.on('session/disposed', (session) => {
      this.beforeBySession.delete(session.id);
    });

    this.ctx.inject(['connection'], (connCtx) => {
      connCtx.connection.fetch.register({
        path: CHECKPOINTS_LIST_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url);
          const sessionId = url.searchParams.get('sessionId') || '';
          if (!sessionId) {
            return Response.json({ error: 'Missing sessionId' }, { status: 400 });
          }
          const checkpoints = await this.listCheckpoints(sessionId);
          return Response.json({ checkpoints }, { headers: { 'cache-control': 'no-store' } });
        },
      });

      connCtx.connection.fetch.register({
        path: CHECKPOINT_RESTORE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const body = await request.json();
            const sessionId = String(body?.sessionId || '');
            const turn = Number(body?.turn);
            if (!sessionId || !Number.isSafeInteger(turn) || turn <= 0) {
              return Response.json({ error: 'Invalid sessionId or turn' }, { status: 400 });
            }
            const result = await this.rollbackTurn(sessionId, turn);
            return Response.json(result, { headers: { 'cache-control': 'no-store' } });
          } catch (error) {
            return Response.json(
              { error: error instanceof Error ? error.message : String(error) },
              { status: 409 },
            );
          }
        },
      });
    });
  }
}

export default TurnRollbackService;
