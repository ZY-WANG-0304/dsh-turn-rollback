/**
 * Pure read model for `dsh-turn-rollback`: Turn anchors, checkpoint records and
 * workspace-directory comparison, derived from a Session's durable log.
 *
 * Deliberately free of Cordis and DSH-runtime imports: the read path is what
 * decides whether a code restore is offered, so it must be testable with plain
 * `node --test` (see tests/cross-directory.test.mjs) and must not depend on a
 * plugin lifecycle to be reasoned about.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { sameSnapshot } from './checkpoint.mjs';

/** Plugin-record type this plugin owns. */
export const CHECKPOINT_RECORD_TYPE = 'plugin:dsh-turn-rollback/checkpoint';

/**
 * Read one committed checkpoint record.
 *
 * DSH's own `pluginRecordOf` decides the same two facts: the event is an
 * ignorable plugin record, and its type is the one we own. Because the type is
 * our constant, this local reader is equivalent — and it keeps the read path
 * working even when DSH relocates the read helper again.
 * @param {any} event
 */
export function checkpointRecordOf(event) {
  if (!event || event.ignorable !== true) return null;
  if (event.type !== CHECKPOINT_RECORD_TYPE) return null;
  return { type: event.type, seq: event.seq, time: event.time, data: event.data };
}
export function canonicalLockKey(cwd) {
  if (!cwd) return '';
  const resolved = resolve(String(cwd));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Whether two recorded workspace directories denote the same Shadow Git bucket.
 * A plugin record written before `cwd` was stored carries none, so an unknown
 * side is treated as "same" and never suppresses an otherwise valid rollback —
 * otherwise every pre-`cwd` Session would silently lose code restore.
 *
 * This is a historical-consistency check between records only. The decision that
 * guards an actual file write compares the Turn's capture directory with the
 * Session's live workspace (see `sameWorkspaceAsLiveSession` in `index.mjs`),
 * and that one fails closed.
 * @param {string | null | undefined} first
 * @param {string | null | undefined} second
 */
function sameWorkspaceDirectory(first, second) {
  if (!first || !second) return true;
  return canonicalLockKey(first) === canonicalLockKey(second);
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
 *   - `isCurrentCode` is true iff `entry.after` matches `currentBaseline` inside the
 *     same workspace directory.
 *   - `canRollback` is true iff `entry.after` exists, `currentBaseline` exists, both
 *     were captured in the same workspace directory, and
 *     `!sameSnapshot(entry.after, currentBaseline)`. A Turn captured in a directory
 *     the Session has since left stays restorable as conversation only.
 *   - `canRewindConversation` is true iff `!isLatestTurn && typeof rewindAtSeq === 'number'`.
 * @param {any} session
 */
export function readSessionCheckpointsState(session) {
  const byTurn = new Map();
  const closingMessageIdByTurn = new Map();
  const turnEndSeqByTurn = new Map();
  const turnAfterSeqByTurn = new Map();
  const postEndCutoffSeqByTurn = new Map();
  const afterCwdByTurn = new Map();
  const seenTurns = new Set();
  /** @type {Array<{ seq: number; prompt: string | null }>} */
  const realUserMessages = [];
  let currentBaseline = null;
  let currentBaselineCwd = null;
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
    const record = checkpointRecordOf(event);
    if (!record) {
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
        if (data.cwd) {
          entry.cwd = data.cwd;
          // The bucket of `entry.after` is what a code restore targets, so keep it
          // apart from `entry.cwd`, which any later `restored` record may overwrite.
          if (data.phase === 'after') afterCwdByTurn.set(data.turn, data.cwd);
        }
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
        currentBaselineCwd = data.cwd ?? null;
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
    // The directory `entry.after` was captured in, kept apart from `entry.cwd`,
    // which any later `restored` record may overwrite.
    const afterCwd = existing.after ? afterCwdByTurn.get(turn) ?? existing.cwd ?? null : null;
    const isLatestTurn = maxCompletedTurn !== null && turn === maxCompletedTurn;
    // A Turn is only restorable inside the workspace it was captured in: DSH
    // 0.2.2-rc.4 made `sandboxPolicy.resolve({ session }).workspaceRoot` follow the
    // Session's current working directory, so a Session that entered a worktree
    // mid-run keeps its earlier Turns in another Shadow Git bucket. Offering a code
    // restore there would rewrite a checkout the Session no longer works in, and the
    // drift guard would reject it with a misleading "changed externally" error.
    const sameWorkspaceAsBaseline = sameWorkspaceDirectory(
      afterCwdByTurn.get(turn) ?? existing.cwd ?? null,
      currentBaselineCwd,
    );
    const isCurrentCode = Boolean(
      existing.after &&
        currentBaseline &&
        sameWorkspaceAsBaseline &&
        sameSnapshot(existing.after, currentBaseline),
    );
    const canRollback = Boolean(
      existing.after &&
        currentBaseline &&
        sameWorkspaceAsBaseline &&
        !sameSnapshot(existing.after, currentBaseline),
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
      afterCwd,
    });
  }
  return { entries, currentBaseline, currentBaselineCwd, maxCompletedTurn };
}

/**
 * @param {any} session
 */
export function readSessionCheckpoints(session) {
  return readSessionCheckpointsState(session).entries;
}
