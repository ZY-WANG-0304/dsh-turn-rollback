# `dsh-turn-rollback`

Per-turn Shadow Git checkpointing and conversation/code Rewind menu for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai).

## Features

- **Shadow Git snapshots (no `.git` required)**: Stores snapshots in an isolated bare Shadow Git repository under `${DSH_HOME:-~/.dsh}/turn-rollback/shadow-repos/<hash>`. Works in plain non-Git directories and Git repos (including superprojects with dirty or newly initialized nested Git repositories/submodules) without ever touching your workspace `.git` or `refs/`. Note: edits inside nested Git repositories / submodules are skipped rather than tracked, and if a turn edits `.gitignore` to newly ignore an already-existing file on disk, restoring across that `.gitignore` transition may fail safely rather than overwriting the newly ignored file.
- **Unified "restore to after turn N" semantics**: Every assistant reply anchors to the state immediately after turn `N` completed (`turn[N].after` for code; `rewindAtSeq` includes `turn[N].after` when recorded before subsequent events and falls back to `turn[N].endSeq`) — aligned with DSH's adjacent Fork button. Supports bidirectional reversible code switching (e.g., Turn 3 → Turn 1 → Turn 3).
- **Low-overhead capture with turn-1 baseline**: Synchronizes an initial `before` baseline before Turn 1 via DSH's native `agent/pre-step` hook, and captures one `after` snapshot at each `turn/end`.
- **Drift-guarded surgical restore**: Applies a binary patch (`git diff --binary` + `git apply`) and refuses to overwrite out-of-band manual edits or branch/`HEAD` switches. Ignored files (`.gitignore`, `node_modules/`, `.env`, build artifacts) are never deleted.
- **Native DSH Rewind menu & draft prefill**: Mounts a borderless `28×28` icon button and native DSH `Menu` popover inside `conversation.chat.assistant-actions` (localized in `zh` and `en`) offering:
  1. **Restore conversation & code** (two-click confirm)
  2. **Restore conversation only (keep current code)**
  3. **Restore code only (keep conversation)** (two-click confirm)
  When restoring conversation, the next rolled-back user message is automatically prefilled into the forked session's composer.
- **Standalone & decoupled**: Works out of the box with both native DSH agent loops and external coding agents (`dsh-external-agents`) via standard DSH hooks (`agent/created`, `session/event`, `agent/pre-step`).

## Installation

### Standalone bundle in a DSH profile

Install `dsh-turn-rollback` into your DSH profile and add it to `dsh.profile.bundles` in the profile's `package.json`:

```json
{
  "dependencies": {
    "dsh-turn-rollback": "^0.1.0"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "dsh-turn-rollback"
      ]
    }
  }
}
```

## Configuration

Override options in your profile's `cordis.patch.yml`:

```yaml
- id: turn-rollback
  config:
    enabled: true
    # Optional custom storage directory for Shadow Git repositories
    # storageDir: /path/to/storage
```

## HTTP Endpoints

Mounted on DSH's authenticated `ctx.connection.fetch` router:

- `GET /api/dsh-turn-rollback/checkpoints?sessionId=<id>` — Lists per-turn rewind metadata (`turn`, `messageId`, `isLatestTurn`, `isCurrentCode`, `canRollback`, `rewindAtSeq`, `canRewindConversation`, `nextUserPrompt`).
- `POST /api/dsh-turn-rollback/restore` — Body `{ "sessionId": "<id>", "turn": 1 }`; restores the workspace to the post-turn snapshot (`turn[N].after`).

## Testing

```bash
# Pure Node Shadow Git checkpoint unit tests
node --test tests/checkpoint.test.mjs

# DSH Cordis service & bundle boot tests (against installed DSH runtime)
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  --import ./tests/register-dsh-loader.mjs \
  --test tests/dsh-service.test.mjs tests/bundle-boot.test.mjs
```

## License

MIT
