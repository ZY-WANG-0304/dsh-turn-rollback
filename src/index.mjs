/**
 * Cordis service plugin `dsh-turn-rollback`:
 * - Captures an initial Shadow Git baseline before turn 1 (via `turn/start` +
 *   `agent/pre-step`) and a post-turn Shadow Git checkpoint after every `turn/end`
 *   (covering both native LLM turns and external CLI turns).
 * - Records Shadow Git workspace checkpoints into the durable Session log via
 *   `appendPluginRecord(session, 'plugin:dsh-turn-rollback/checkpoint', ...)`
 *   without mutating the workspace's own `.git` directory or requiring a Git repo.
 * - Uses a unified "restore to after turn N" anchor across all turns (aligned
 *   with DSH's adjacent Fork button): `turn[N].after` for workspace code and
 *   `turn[N].after` event seq (falling back to `turn[N].endSeq`) for conversation
 *   fork boundaries, with reversible `currentBaseline` tracking across `after`
 *   and `restored` events.
 * - Exposes authenticated HTTP routes under `ctx.connection.fetch` (when mounted)
 *   so the browser half (`./client`) can query checkpoint availability and trigger
 *   guarded turn rollbacks right from `conversation.chat.assistant-actions`.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session';
import {
  captureSnapshot,
  isSnapshotableDirectory,
  restoreSnapshot,
  sameSnapshot,
} from './checkpoint.mjs';

export const CHECKPOINT_RECORD_TYPE = 'plugin:dsh-turn-rollback/checkpoint';
export const CHECKPOINTS_LIST_PATH = '/api/dsh-turn-rollback/checkpoints';
export const CHECKPOINT_RESTORE_PATH = '/api/dsh-turn-rollback/restore';

function canonicalLockKey(cwd) {
  if (!cwd) return '';
  const resolved = resolve(String(cwd));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function hasNonEmptyTextBlock(message) {
  const blocks = message?.content;
  if (!Array.isArray(blocks)) return false;
  return blocks.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '');
}

function extractUserPromptText(message) {
  const blocks = message?.content;
  if (!Array.isArray(blocks)) return null;
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  const joined = parts.join('\n').trim();
  return joined.length > 0 ? joined : null;
}

/**
 * Extract per-turn rewind metadata and recorded Shadow Git checkpoints from a
 * DSH Session's durable log.
 *
 * Unified anchor semantics (consistent across turn 1, middle turns, and latest turn):
 *   - Turn N represents the state immediately AFTER turn N completed:
 *     - Workspace code target: `turn[N].after`.
 *     - Conversation fork boundary (`rewindAtSeq`): turn N's post-turn `after`
 *       checkpoint `seq` when recorded immediately after `turn/end` before any
 *       subsequent non-checkpoint event (so forked child sessions inherit the exact
 *       `turn[N].after` snapshot without leaking later events), falling back to
 *       turn N's `turn/end` `seq`.
 *   - `currentBaseline` is the snapshot of the latest chronological checkpoint
 *     record whose `phase` is `'after'` or `'restored'`.
 *   - `isLatestTurn` is true iff `turn === maxCompletedTurn`.
 *   - `isCurrentCode` is true iff `entry.after` matches `currentBaseline`.
 *   - `canRollback` is true iff `entry.after` exists, `currentBaseline` exists,
 *     and `!sameSnapshot(entry.after, currentBaseline)`.
 *   - `canRewindConversation` is true iff `!isLatestTurn && typeof rewindAtSeq === 'number'`.
 * @param {any} session
 */
export function readSessionCheckpointsState(session) {
  const byTurn = new Map();
  const closingMessageIdByTurn = new Map();
  const turnEndSeqByTurn = new Map();
  const turnAfterSeqByTurn = new Map();
  const postEndCutoffSeqByTurn = new Map();
  const seenTurns = new Set();
  /** @type {Array<{ seq: number; prompt: string | null }>} */
  const realUserMessages = [];
  let currentBaseline = null;
  let maxCompletedTurn = null;
  let pendingAfterTurn = null;

  for (const event of session.snapshotEvents()) {
    if (event.type === 'turn/start') {
      const turn = event.data?.turn;
      if (typeof turn === 'number') {
        seenTurns.add(turn);
      }
      if (pendingAfterTurn !== null && typeof event.seq === 'number') {
        postEndCutoffSeqByTurn.set(pendingAfterTurn, event.seq);
        pendingAfterTurn = null;
      }
      continue;
    }
    if (event.type === 'turn/end') {
      const turn = event.data?.turn;
      if (typeof turn === 'number') {
        seenTurns.add(turn);
        if (typeof event.seq === 'number') {
          turnEndSeqByTurn.set(turn, event.seq);
          pendingAfterTurn = turn;
          if (maxCompletedTurn === null || turn > maxCompletedTurn) {
            maxCompletedTurn = turn;
          }
        }
      }
      continue;
    }
    if (event.type === 'session/end-seed') {
      if (pendingAfterTurn !== null && typeof event.seq === 'number') {
        postEndCutoffSeqByTurn.set(pendingAfterTurn, event.seq);
        pendingAfterTurn = null;
      }
      continue;
    }
    if (event.type === 'user/message') {
      if (pendingAfterTurn !== null && typeof event.seq === 'number') {
        postEndCutoffSeqByTurn.set(pendingAfterTurn, event.seq);
        pendingAfterTurn = null;
      }
      const message = event.data;
      if (message?.source?.kind === 'user' && typeof event.seq === 'number') {
        realUserMessages.push({
          seq: event.seq,
          prompt: extractUserPromptText(message),
        });
      }
      continue;
    }
    if (event.type === 'assistant/message') {
      if (pendingAfterTurn !== null && typeof event.seq === 'number') {
        postEndCutoffSeqByTurn.set(pendingAfterTurn, event.seq);
        pendingAfterTurn = null;
      }
      const turn = event.data?.turn;
      const message = event.data?.message;
      if (typeof turn === 'number' && typeof message?.id === 'string' && hasNonEmptyTextBlock(message)) {
        seenTurns.add(turn);
        closingMessageIdByTurn.set(turn, message.id);
      }
      continue;
    }
    const record = pluginRecordOf(event);
    if (!record || record.type !== CHECKPOINT_RECORD_TYPE) {
      if (pendingAfterTurn !== null && typeof event.seq === 'number') {
        postEndCutoffSeqByTurn.set(pendingAfterTurn, event.seq);
        pendingAfterTurn = null;
      }
      continue;
    }
    const data = record.data;
    if (!data || typeof data !== 'object' || typeof data.turn !== 'number') continue;
    if (data.phase === 'before' || data.phase === 'after' || data.phase === 'restored') {
      if (data.turn > 0) {
        seenTurns.add(data.turn);
        const entry = byTurn.get(data.turn) || { turn: data.turn, cwd: data.cwd };
        entry[data.phase] = data.snapshot;
        if (data.cwd) entry.cwd = data.cwd;
        byTurn.set(data.turn, entry);
        if (data.phase === 'after' && typeof event.seq === 'number') {
          const turnEndSeq = turnEndSeqByTurn.get(data.turn);
          const cutoffSeq = postEndCutoffSeqByTurn.get(data.turn);
          if (
            typeof turnEndSeq === 'number' &&
            event.seq > turnEndSeq &&
            (cutoffSeq === undefined || event.seq < cutoffSeq)
          ) {
            turnAfterSeqByTurn.set(data.turn, event.seq);
            if (pendingAfterTurn === data.turn) {
              pendingAfterTurn = null;
            }
          }
        }
      }
      if ((data.phase === 'after' || data.phase === 'restored') && data.snapshot) {
        currentBaseline = data.snapshot;
      }
    }
  }

  const sortedTurns = [...seenTurns].sort((left, right) => left - right);
  if (maxCompletedTurn === null) {
    for (const turn of sortedTurns) {
      const existing = byTurn.get(turn);
      if (existing?.after) {
        if (maxCompletedTurn === null || turn > maxCompletedTurn) {
          maxCompletedTurn = turn;
        }
      }
    }
  }

  const entries = [];
  for (const turn of sortedTurns) {
    const existing = byTurn.get(turn) || { turn };
    const turnEndSeq = turnEndSeqByTurn.get(turn) ?? null;
    const turnAfterSeq = turnAfterSeqByTurn.get(turn) ?? null;
    const rewindAtSeq =
      typeof turnAfterSeq === 'number'
        ? turnAfterSeq
        : typeof turnEndSeq === 'number'
          ? turnEndSeq
          : null;
    const messageId = closingMessageIdByTurn.get(turn) ?? null;
    const isLatestTurn = maxCompletedTurn !== null && turn === maxCompletedTurn;
    const isCurrentCode = Boolean(
      existing.after && currentBaseline && sameSnapshot(existing.after, currentBaseline),
    );
    const canRollback = Boolean(
      existing.after && currentBaseline && !sameSnapshot(existing.after, currentBaseline),
    );
    const canRewindConversation = Boolean(!isLatestTurn && typeof rewindAtSeq === 'number');
    let nextUserPrompt = null;
    if (typeof rewindAtSeq === 'number') {
      const nextUserMsg = realUserMessages.find((item) => item.seq > rewindAtSeq);
      if (nextUserMsg && typeof nextUserMsg.prompt === 'string' && nextUserMsg.prompt.length > 0) {
        nextUserPrompt = nextUserMsg.prompt;
      }
    }
    entries.push({
      ...existing,
      messageId,
      rewindAtSeq,
      isLatestTurn,
      isCurrentCode,
      canRollback,
      canRewindConversation,
      nextUserPrompt,
    });
  }
  return { entries, currentBaseline, maxCompletedTurn };
}

/**
 * @param {any} session
 */
export function readSessionCheckpoints(session) {
  return readSessionCheckpointsState(session).entries;
}

export class TurnRollbackService extends Service {
  static inject = ['sessions'];

  static Config = z.object({
    enabled: z.boolean().default(true),
    storageDir: z.string().default(''),
    autoArchiveSourceOnRewind: z.boolean().default(false),
  });

  constructor(ctx, config) {
    super(ctx, 'turnRollback');
    this.config = config;
    /** @type {Map<string, Promise<void>>} */
    this.sessionChains = new Map();
    /** @type {Map<string, Promise<void>>} */
    this.workspaceLocks = new Map();
    /** @type {Set<string>} */
    this.turnOneBeforeCaptured = new Set();
  }

  enqueue(sessionId, task) {
    const previous = this.sessionChains.get(sessionId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run
      .then(
        () => {},
        (error) => {
          this.ctx.logger?.warn(`turn-rollback[${sessionId}]: ${error?.message || error}`);
        },
      )
      .finally(() => {
        if (this.sessionChains.get(sessionId) === settled) {
          this.sessionChains.delete(sessionId);
        }
      });
    this.sessionChains.set(sessionId, settled);
    return settled;
  }

  enqueueExclusive(sessionId, task) {
    const previous = this.sessionChains.get(sessionId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.sessionChains.get(sessionId) === settled) {
          this.sessionChains.delete(sessionId);
        }
      });
    this.sessionChains.set(sessionId, settled);
    return run;
  }

  withWorkspaceLock(cwd, task) {
    const key = canonicalLockKey(cwd);
    const previous = this.workspaceLocks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.workspaceLocks.get(key) === settled) {
          this.workspaceLocks.delete(key);
        }
      });
    this.workspaceLocks.set(key, settled);
    return run;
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

  async captureInitialBeforeTurn(session) {
    if (this.turnOneBeforeCaptured.has(session.id)) return;
    const { entries } = readSessionCheckpointsState(session);
    if (entries.some((entry) => entry.turn === 1 && entry.before)) {
      this.turnOneBeforeCaptured.add(session.id);
      return;
    }
    const cwd = this.resolveCwd(session);
    if (!(await isSnapshotableDirectory(cwd))) return;
    const snapshot = await captureSnapshot(cwd, {
      storageDir: this.config.storageDir,
    });
    try {
      appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
        turn: 1,
        phase: 'before',
        cwd,
        snapshot,
      });
      this.turnOneBeforeCaptured.add(session.id);
    } catch {
      // Session may have been disposed before async git finished
    }
  }

  async captureAfterTurn(session, turn) {
    const cwd = this.resolveCwd(session);
    if (!(await isSnapshotableDirectory(cwd))) return;
    const snapshot = await captureSnapshot(cwd, {
      storageDir: this.config.storageDir,
    });
    try {
      appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
        turn,
        phase: 'after',
        cwd,
        snapshot,
      });
    } catch {
      // Session disposed
    }
  }

  /**
   * Align a newly created seeded (forked) session's baseline with the live workspace:
   * - When forked via Rewind ("Restore conversation only"), `turn[N].after` is
   *   already inherited in the seed; if disk holds newer code, record a `turn: 0`
   *   `restored` baseline so the child can roll back to `turn[N].after` or earlier
   *   turns without hitting the drift guard.
   * - When forked via DSH's official Fork button (sliced at `turn[N].endSeq`,
   *   excluding `turn[N].after`), re-anchor the boundary turn's `after` snapshot.
   */
  async initializeSeededSession(session) {
    if (!session?.header?.isSeeded) return;
    const { entries, currentBaseline, maxCompletedTurn } = readSessionCheckpointsState(session);
    const boundaryEntry =
      maxCompletedTurn !== null ? entries.find((entry) => entry.turn === maxCompletedTurn) : null;
    const missingBoundaryAfter = Boolean(boundaryEntry && !boundaryEntry.after);

    const cwd = this.resolveCwd(session);
    if (!(await isSnapshotableDirectory(cwd))) return;
    const liveSnapshot = await captureSnapshot(cwd, {
      storageDir: this.config.storageDir,
    });

    try {
      if (missingBoundaryAfter) {
        appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
          turn: maxCompletedTurn,
          phase: 'after',
          cwd,
          snapshot: liveSnapshot,
        });
      } else if (!currentBaseline || !sameSnapshot(currentBaseline, liveSnapshot)) {
        appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
          turn: 0,
          phase: 'restored',
          cwd,
          snapshot: liveSnapshot,
        });
      }
    } catch {
      // Session disposed before async git finished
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
    const { entries } = readSessionCheckpointsState(session);
    return entries.map((entry) => ({
      turn: entry.turn,
      messageId: entry.messageId ?? null,
      isLatestTurn: Boolean(entry.isLatestTurn),
      isCurrentCode: Boolean(entry.isCurrentCode),
      canRollback: Boolean(entry.canRollback),
      rewindAtSeq: typeof entry.rewindAtSeq === 'number' ? entry.rewindAtSeq : null,
      canRewindConversation: Boolean(entry.canRewindConversation),
      nextUserPrompt: typeof entry.nextUserPrompt === 'string' && entry.nextUserPrompt.length > 0
        ? entry.nextUserPrompt
        : null,
    }));
  }

  /**
   * Restore the workspace of `sessionId` to the state captured at the end of `turn` (`turn[N].after`).
   * @param {string} sessionId
   * @param {number} turn
   */
  async rollbackTurn(sessionId, turn) {
    return this.enqueueExclusive(sessionId, async () => {
      const session = this.ctx.sessions.get(sessionId);
      if (!session) throw new Error(`Session "${sessionId}" is not active.`);
      const agent = this.ctx.get?.('agents')?.get(sessionId);
      if (agent && agent.status === 'running') {
        throw new Error('Cannot rollback while the agent is still running a turn.');
      }
      const { entries, currentBaseline } = readSessionCheckpointsState(session);
      const targetEntry = entries.find((entry) => entry.turn === turn);
      if (!targetEntry?.after) {
        throw new Error(`No post-turn checkpoint recorded for turn ${turn}.`);
      }
      if (!currentBaseline) {
        throw new Error('No post-turn baseline snapshot available to verify workspace integrity.');
      }
      const cwd = targetEntry.cwd || this.resolveCwd(session);
      return this.withWorkspaceLock(cwd, async () => {
        await restoreSnapshot(cwd, currentBaseline, targetEntry.after, {
          storageDir: this.config.storageDir,
        });
        appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, {
          turn,
          phase: 'restored',
          cwd,
          snapshot: targetEntry.after,
        });
        return { ok: true, turn, cwd };
      });
    });
  }

  async [Service.init]() {
    if (!this.config.enabled) return;

    // Use DSH's serial `agent/created` event (`source === 'startup'` for fresh
    // creates including forks vs `source === 'resume'` for persisted loads) so
    // resuming a previously forked session never overwrites `currentBaseline` and
    // silently disables the external-edit drift guard.
    this.ctx.on('agent/created', async ({ agent, source }) => {
      const session = agent?.session;
      if (source === 'startup' && session?.header?.isSeeded === true) {
        await this.enqueue(session.id, () => this.initializeSeededSession(session));
      }
    });

    this.ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') {
        const turn = event.data.turn;
        if (turn === 1) {
          void this.enqueue(session.id, () => this.captureInitialBeforeTurn(session));
        }
      } else if (event.type === 'turn/end') {
        const turn = event.data.turn;
        void this.enqueue(session.id, () => this.captureAfterTurn(session, turn));
      }
    });

    // Synchronize via DSH's standard `agent/pre-step` waterfall hook:
    // - Turn 1: ensure the initial `before` baseline finishes before step 1 runs.
    // - Intermediate turns: await any pending `after` snapshot from the previous
    //   turn so the next turn never races ahead and mutates files mid-snapshot.
    this.ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
      const session = agent?.session;
      if (step === 1 && session && !signal?.aborted) {
        if (turn === 1 && !this.turnOneBeforeCaptured.has(session.id)) {
          await this.enqueue(session.id, () => this.captureInitialBeforeTurn(session));
        } else {
          await this.waitForSession(session.id);
        }
      }
      return next();
    });

    this.ctx.on('session/disposed', (session) => {
      this.turnOneBeforeCaptured.delete(session.id);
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
          return Response.json(
            {
              checkpoints,
              config: {
                autoArchiveSourceOnRewind: Boolean(this.config.autoArchiveSourceOnRewind),
              },
            },
            { headers: { 'cache-control': 'no-store' } },
          );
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
