import assert from 'node:assert/strict';
import test from 'node:test';
// The read model has no Cordis/DSH dependency, so this suite runs under the
// plain `npm test` (no DSH runtime required).
import { readSessionCheckpoints } from '../src/reader.mjs';

/**
 * DSH 0.2.2-rc.4 made `sandboxPolicy.resolve({ session }).workspaceRoot` follow
 * the Session's working directory, so a Session that entered a worktree mid-run
 * keeps earlier Turns in another Shadow Git bucket. Those Turns must not offer a
 * code restore (the drift guard would reject it), while the directory-independent
 * conversation rewind has to stay available.
 */

const PROJECT = '/work/project';
const WORKTREE = '/work/project/.worktrees/feat';

function snapshot(tree, shadowDir) {
  return { engine: 'shadow-git', tree, shadowDir, head: 'head-1', branch: 'main', isGit: true };
}

/** Two completed turns; turn 2 runs in `secondCwd`, defaulting to the project. */
function sessionEvents(secondCwd = PROJECT) {
  const events = [];
  const push = (type, data, extra = {}) => events.push({ type, data, ...extra });
  const turn = (n, text) => {
    push('turn/start', { turn: n });
    push('user/message', {
      id: `user-${n}`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    });
    push('assistant/message', {
      turn: n,
      step: 1,
      message: { id: `msg-${n}`, role: 'assistant', content: [{ type: 'text', text: `reply ${n}` }] },
    });
    push('turn/end', { turn: n, reason: { kind: 'completed' } });
  };
  const checkpoint = (data) => push('plugin:dsh-turn-rollback/checkpoint', data, { ignorable: true });

  turn(1, 'first prompt');
  checkpoint({ turn: 1, phase: 'before', cwd: PROJECT, snapshot: snapshot('tree-base', `${PROJECT}-shadow`) });
  checkpoint({ turn: 1, phase: 'after', cwd: PROJECT, snapshot: snapshot('tree-after-1', `${PROJECT}-shadow`) });
  turn(2, 'second prompt');
  checkpoint({
    turn: 2,
    phase: 'before',
    cwd: secondCwd,
    snapshot: snapshot('tree-after-1', `${secondCwd}-shadow`),
  });
  checkpoint({
    turn: 2,
    phase: 'after',
    cwd: secondCwd,
    snapshot: snapshot('tree-after-2', `${secondCwd}-shadow`),
  });

  return events.map((event, index) => ({ ...event, seq: index, time: 1_700_000_000_000 + index }));
}

function read(events) {
  return readSessionCheckpoints({ id: 'session-1', snapshotEvents: () => events });
}

test('a turn stays restorable while the Session keeps its working directory', () => {
  const [turn1, turn2] = read(sessionEvents());

  assert.equal(turn1.canRollback, true);
  assert.equal(turn1.isCurrentCode, false);
  assert.equal(turn1.canRewindConversation, true);
  assert.equal(turn2.canRollback, false);
  assert.equal(turn2.isCurrentCode, true);
});

test('a turn captured in another directory offers no code restore, only conversation rewind', () => {
  const [turn1, turn2] = read(sessionEvents(WORKTREE));

  assert.equal(turn1.cwd, PROJECT);
  assert.equal(turn1.canRollback, false);
  assert.equal(turn1.isCurrentCode, false);
  assert.equal(turn1.canRewindConversation, true);
  assert.notEqual(turn1.rewindAtSeq, null);
  assert.equal(turn2.canRollback, false);
  assert.equal(turn2.isCurrentCode, true);
});

test('records written before cwd was stored keep their previous behaviour', () => {
  const legacy = sessionEvents().map((event) =>
    event.type === 'plugin:dsh-turn-rollback/checkpoint'
      ? { ...event, data: { ...event.data, cwd: undefined } }
      : event,
  );

  const [turn1] = read(legacy);
  assert.equal(turn1.canRollback, true);
});
