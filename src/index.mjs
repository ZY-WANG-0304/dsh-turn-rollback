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
 * - Reads anchors and records through `./reader.mjs`, which stays free of Cordis
 *   and DSH-runtime imports so the read model is testable without a harness.
 * - Exposes authenticated HTTP routes under `ctx.connection.fetch` (when mounted)
 *   so the browser half (`./client`) can query checkpoint availability and trigger
 *   guarded turn rollbacks right from `conversation.chat.assistant-actions`.
 */

import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {
  captureSnapshot,
  isSnapshotableDirectory,
  restoreSnapshot,
  sameSnapshot,
} from './checkpoint.mjs';

import {
  CHECKPOINT_RECORD_TYPE,
  canonicalLockKey,
  checkpointRecordOf,
  readSessionCheckpoints,
  readSessionCheckpointsState,
} from './reader.mjs';

export {
  CHECKPOINT_RECORD_TYPE,
  checkpointRecordOf,
  readSessionCheckpoints,
  readSessionCheckpointsState,
};

export const CHECKPOINTS_LIST_PATH = '/api/dsh-turn-rollback/checkpoints';
export const CHECKPOINT_RESTORE_PATH = '/api/dsh-turn-rollback/restore';

/**
 * Candidate packages that export `appendPluginRecord`, in preference order.
 *
 * DSH moved this API from `@deepseek-ai/dsh-session` to
 * `@deepseek-ai/dsh-session-store` in 0.3.0, so a static import breaks the whole
 * entry at module-instantiation time (the `SyntaxError` never reaches our code).
 * The write API is therefore resolved at `Service.init` instead: a future move
 * downgrades to a logged, self-disabled plugin rather than a failed entry.
 *
 * A list rather than a single specifier: when DSH moves the API again, add the
 * new home next to the old one and both DSH lines keep working. The 0.2.x
 * location (`@deepseek-ai/dsh-session`) is deliberately absent — `engines.dsh`
 * no longer admits that line, and a fallback that cannot resolve would only
 * look like support.
 */
export const SESSION_RECORD_MODULES = ['@deepseek-ai/dsh-session-store'];

/**
 * Resolve the plugin-record writer without a static import.
 * @param {readonly string[]} candidates - package specifiers to try, in order.
 * @returns {Promise<{ appendPluginRecord?: (session: any, type: string, data: any) => number, specifier?: string, error?: string }>}
 */
export async function loadSessionRecordApi(candidates = SESSION_RECORD_MODULES) {
  const tried = [];
  for (const specifier of candidates) {
    try {
      const mod = await import(specifier);
      if (typeof mod.appendPluginRecord === 'function') {
        return { appendPluginRecord: mod.appendPluginRecord, specifier };
      }
      tried.push(`${specifier}: no appendPluginRecord export`);
    } catch (error) {
      tried.push(`${specifier}: ${error?.code || error?.message || 'unavailable'}`);
    }
  }
  return {
    error: tried.length > 0 ? tried.join('; ') : 'no candidate module was configured',
  };
}



/**
 * Compare a Turn's capture directory with the Session's current workspace.
 *
 * Unlike {@link sameWorkspaceDirectory}, a missing side answers `false`: this
 * decision guards a real file write, so a Turn whose bucket cannot be proven is
 * never offered for a code restore. Fail-open here is how a workspace switch
 * silently turns into a restore into the checkout the Session has left.
 * @param {string | null | undefined} capturedCwd
 * @param {string | null | undefined} liveCwd
 */
function sameWorkspaceAsLiveSession(capturedCwd, liveCwd) {
  if (!capturedCwd || !liveCwd) return false;
  return canonicalLockKey(capturedCwd) === canonicalLockKey(liveCwd);
}




/**
 * Lifecycle boundary: an in-flight `restoreSnapshot` is not awaited or cancelled
 * when the plugin unloads. Its workspace lock belongs to this instance, so a
 * reload starts with a clean lock and the previous restore settles (or fails) on
 * its own. DSH unloads a plugin between turns, so this window is a reload, not a
 * running Session.
 */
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
    /** @type {{ appendPluginRecord: Function, specifier: string } | null} */
    this.recordApi = null;
    /**
     * Operator-facing health of this plugin, served with the checkpoints payload
     * and logged once per problem. A DSH change that makes checkpointing silently
     * impossible must be visible, not inferred from an empty menu.
     */
    this.diagnostics = {
      available: false,
      reason: 'not initialized',
      recordModule: null,
      checkpointsWritten: 0,
      warnings: [],
    };
    /** @type {Set<string>} */
    this.warnedKeys = new Set();
  }

  /**
   * Record one checkpoint through the resolved write API.
   *
   * This is the one place that writes plugin records, so it also carries the
   * semantic canary: a write that throws on a *live* session, or one the reader
   * cannot see afterwards, means DSH changed record semantics and checkpointing
   * is silently dead. Both cases are logged once instead of being swallowed.
   * @param {any} session
   * @param {any} payload
   * @returns {number}
   */
  appendCheckpoint(session, payload) {
    if (!this.recordApi) {
      throw new Error('plugin-record API is unavailable; turn-rollback is disabled');
    }
    const seq = this.recordApi.appendPluginRecord(session, CHECKPOINT_RECORD_TYPE, payload);
    this.diagnostics.checkpointsWritten += 1;
    // Read back just this event: a full-log snapshot copies the whole log and is
    // deprecated by DSH, and one event is all this check needs.
    const [written] = session.snapshotEvents?.(seq, seq + 1) ?? [];
    const visible = checkpointRecordOf(written) !== null;
    if (!visible) {
      this.warnOnce(
        session,
        'invisible',
        `checkpoint for turn ${payload?.turn} was written at seq ${seq} but is not readable as a plugin record; the Session format may have changed`,
      );
    }
    return seq;
  }

  /**
   * Distinguish a disposed Session (expected, silent) from a rejected record
   * (a DSH contract change that would otherwise disable checkpointing silently).
   * @param {any} session
   * @param {unknown} error
   */
  noteAppendFailure(session, error) {
    const stillLive = Boolean(session?.id && this.ctx.sessions?.get?.(session.id));
    if (!stillLive) return;
    // DSH rejects appends during its own lifecycles (before `session/created`
    // completes, during another append's publication). Those are expected
    // timing, not a broken record contract, and must not occupy the once-only
    // warning slot that a real break needs.
    const message = error instanceof Error ? error.message : String(error);
    if (
      /cannot append outside a SessionStore|cannot append before session\/created|cannot append reenter/i.test(
        message,
      )
    ) {
      return;
    }
    this.warnOnce(
      session,
      'append',
      `checkpoint append failed on a live session: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  /**
   * Log one diagnostic per session and kind, and keep it for the HTTP payload.
   * @param {any} session
   * @param {string} kind
   * @param {string} message
   */
  warnOnce(session, kind, message) {
    const key = `${session?.id ?? 'unknown'}:${kind}`;
    if (this.warnedKeys.has(key)) return;
    this.warnedKeys.add(key);
    const entry = {
      kind,
      sessionId: session?.id ?? null,
      message,
      time: new Date().toISOString(),
    };
    this.diagnostics.warnings.push(entry);
    if (this.diagnostics.warnings.length > 20) this.diagnostics.warnings.shift();
    this.ctx.logger?.warn(`turn-rollback[${session?.id ?? '?'}]: ${message}`);
  }

  /** Compact health snapshot served with the checkpoints payload. */
  diagnosticsView() {
    return {
      available: this.diagnostics.available,
      reason: this.diagnostics.reason,
      recordModule: this.diagnostics.recordModule,
      checkpointsWritten: this.diagnostics.checkpointsWritten,
      warnings: this.diagnostics.warnings.slice(-5),
    };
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
      this.appendCheckpoint(session, {
        turn: 1,
        phase: 'before',
        cwd,
        snapshot,
      });
      this.turnOneBeforeCaptured.add(session.id);
    } catch (error) {
      this.noteAppendFailure(session, error);
    }
  }

  /**
   * @param {any} session
   * @param {number} turn
   * @returns {Promise<'recorded' | 'skipped' | 'failed'>} outcome for the canary
   */
  async captureAfterTurn(session, turn) {
    const cwd = this.resolveCwd(session);
    // A workspace the plugin deliberately does not snapshot (no Git, or a
    // directory it may not read) must not read as a contract failure.
    if (!(await isSnapshotableDirectory(cwd))) return { outcome: 'skipped' };
    const snapshot = await captureSnapshot(cwd, {
      storageDir: this.config.storageDir,
    });
    try {
      const seq = this.appendCheckpoint(session, {
        turn,
        phase: 'after',
        cwd,
        snapshot,
      });
      return { outcome: 'recorded', seq };
    } catch (error) {
      this.noteAppendFailure(session, error);
      return { outcome: 'failed' };
    }
  }

  /**
   * Post-hoc canary: after a snapshot was taken, the turn must be readable from
   * the log. A DSH event-shape or record-format change would otherwise leave the
   * plugin writing records nobody can find — silent exactly where this plugin's
   * whole value lives.
   * @param {any} session
   * @param {number} turn
   */
  verifyTurnCaptured(session, turn, seq) {
    const [written] = typeof seq === 'number' ? (session.snapshotEvents?.(seq, seq + 1) ?? []) : [];
    const record = checkpointRecordOf(written);
    if (record && record.data?.turn === turn && record.data?.phase === 'after') return;
    // One key per session: a persistent break would otherwise log once per Turn
    // and push the first (most useful) entry out of the bounded warning list.
    this.warnOnce(
      session,
      'checkpoint-unreadable',
      `turn ${turn} ended and a snapshot was taken, but no readable checkpoint was recorded for it; the Session event or record format may have changed`,
    );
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
        this.appendCheckpoint(session, {
          turn: maxCompletedTurn,
          phase: 'after',
          cwd,
          snapshot: liveSnapshot,
        });
      } else if (!currentBaseline || !sameSnapshot(currentBaseline, liveSnapshot)) {
        this.appendCheckpoint(session, {
          turn: 0,
          phase: 'restored',
          cwd,
          snapshot: liveSnapshot,
        });
      }
    } catch (error) {
      this.noteAppendFailure(session, error);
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
    // The authoritative question is not "do these records agree with each
    // other" but "was this Turn captured in the directory the Session works in
    // right now". A Session that entered a worktree keeps its earlier Turns in
    // the old bucket until the new one completes a Turn, so record-only checks
    // stay green across that whole window.
    const liveCwd = this.resolveCwd(session);
    const { entries } = readSessionCheckpointsState(session);
    return entries.map((entry) => {
      const hasAfter = Boolean(entry.after);
      const sameWorkspace =
        hasAfter && sameWorkspaceAsLiveSession(entry.afterCwd ?? entry.cwd ?? null, liveCwd);
      const codeRestoreScope = !hasAfter
        ? 'unavailable'
        : sameWorkspace
          ? 'current-workspace'
          : 'other-workspace';
      return {
        turn: entry.turn,
        messageId: entry.messageId ?? null,
        isLatestTurn: Boolean(entry.isLatestTurn),
        isCurrentCode: Boolean(entry.isCurrentCode && sameWorkspace),
        canRollback: Boolean(entry.canRollback && sameWorkspace),
        codeRestoreScope,
        rewindAtSeq: typeof entry.rewindAtSeq === 'number' ? entry.rewindAtSeq : null,
        canRewindConversation: Boolean(entry.canRewindConversation),
        nextUserPrompt: typeof entry.nextUserPrompt === 'string' && entry.nextUserPrompt.length > 0
          ? entry.nextUserPrompt
          : null,
      };
    });
  }

  /**
   * Restore the workspace of `sessionId` to the state captured at the end of `turn` (`turn[N].after`).
   * @param {string} sessionId
   * @param {number} turn
   */
  async rollbackTurn(sessionId, turn) {
    return this.enqueueExclusive(sessionId, async () => {
      if (!this.recordApi) {
        throw new Error(`turn-rollback is unavailable: ${this.diagnostics.reason}`);
      }
      const session = this.ctx.sessions.get(sessionId);
      if (!session) throw new Error(`Session "${sessionId}" is not active.`);
      const agent = this.ctx.get?.('agents')?.get(sessionId);
      if (agent && agent.status === 'running') {
        throw new Error('Cannot rollback while the agent is still running a turn.');
      }
      const { entries, currentBaseline, currentBaselineCwd } = readSessionCheckpointsState(session);
      const targetEntry = entries.find((entry) => entry.turn === turn);
      if (!targetEntry?.after) {
        throw new Error(`No post-turn checkpoint recorded for turn ${turn}.`);
      }
      if (!currentBaseline) {
        throw new Error('No post-turn baseline snapshot available to verify workspace integrity.');
      }
      // A code restore rewrites files, so it needs all three buckets to agree:
      // the Turn's capture directory, the baseline's, and where the Session
      // works now. The UI hides the action, but this route is reachable directly.
      const cwd = targetEntry.afterCwd ?? targetEntry.cwd ?? null;
      const liveCwd = this.resolveCwd(session);
      if (!sameWorkspaceAsLiveSession(cwd, liveCwd)) {
        throw new Error(
          `Turn ${turn} was captured in ${cwd ?? 'an unknown workspace'}, but this session now works in ${liveCwd}; restoring its code would rewrite a checkout the session has left.`,
        );
      }
      if (!sameWorkspaceAsLiveSession(currentBaselineCwd, cwd)) {
        throw new Error(
          `The latest checkpoint was captured in ${currentBaselineCwd ?? 'an unknown workspace'}, so turn ${turn} cannot be verified against it.`,
        );
      }
      return this.withWorkspaceLock(cwd, async () => {
        await restoreSnapshot(cwd, currentBaseline, targetEntry.after, {
          storageDir: this.config.storageDir,
        });
        // The files are already restored here: a rejected baseline record must
        // not turn a successful restore into a failed request, or the user is
        // left with new files and a baseline that claims otherwise.
        try {
          this.appendCheckpoint(session, {
            turn,
            phase: 'restored',
            cwd,
            snapshot: targetEntry.after,
          });
          return { ok: true, turn, cwd, baselineRecorded: true };
        } catch (error) {
          this.noteAppendFailure(session, error);
          return {
            ok: true,
            turn,
            cwd,
            baselineRecorded: false,
            warning: `Files were restored, but the new baseline could not be recorded: ${
              error instanceof Error ? error.message : String(error)
            }`,
          };
        }
      });
    });
  }

  async [Service.init]() {
    // Serve the routes before any early return: a plugin that is disabled or
    // degraded must still be able to say why, instead of disappearing and
    // leaving the browser half to render nothing with no explanation.
    this.registerRoutes();

    if (!this.config.enabled) {
      this.diagnostics.reason = 'disabled by configuration';
      return;
    }

    // Resolve the record writer before binding anything: a DSH release that
    // relocates it must degrade to a logged, self-disabled plugin instead of a
    // failed entry (a static import fails before any of this code can run).
    const loaded = await loadSessionRecordApi();
    if (loaded.error !== undefined) {
      this.diagnostics.available = false;
      this.diagnostics.reason = `plugin-record API unavailable (${loaded.error})`;
      this.ctx.logger?.warn(`turn-rollback: disabled — ${this.diagnostics.reason}`);
      return;
    }
    this.recordApi = loaded;
    this.diagnostics.available = true;
    this.diagnostics.reason = '';
    this.diagnostics.recordModule = loaded.specifier ?? null;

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

    this.ctx.on('session/event', (session, event) => this.handleSessionEvent(session, event));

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
  }

  /**
   * React to one committed Session event.
   *
   * Kept off the event bus so the shapes it depends on are testable, and so a
   * payload change is reported by `warnOnce` instead of silently indexing
   * undefined turns.
   * @param {any} session
   * @param {any} event
   */
  handleSessionEvent(session, event) {
    if (event?.type === 'turn/start') {
      const turn = event.data?.turn;
      if (typeof turn !== 'number') {
        this.warnOnce(
          session,
          'turn-start-shape',
          'turn/start carried no numeric turn; the baseline capture cannot be indexed',
        );
        return;
      }
      if (turn === 1) {
        void this.enqueue(session.id, () => this.captureInitialBeforeTurn(session));
      }
      return;
    }
    if (event?.type === 'turn/end') {
      const turn = event.data?.turn;
      if (typeof turn !== 'number') {
        this.warnOnce(
          session,
          'turn-end-shape',
          'turn/end carried no numeric turn; the post-turn checkpoint cannot be indexed',
        );
        return;
      }
      void this.enqueue(session.id, async () => {
        const captured = await this.captureAfterTurn(session, turn);
        if (captured.outcome === 'recorded') this.verifyTurnCaptured(session, turn, captured.seq);
      });
    }
  }

  /**
   * Serve the read/restore routes. Registered in every state — including a
   * self-disabled one — so the browser half can explain why nothing is offered.
   */
  registerRoutes() {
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
              diagnostics: this.diagnosticsView(),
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
