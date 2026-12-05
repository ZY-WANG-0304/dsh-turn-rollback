# `dsh-turn-rollback`

Per-turn Git working-tree and index checkpointing with guarded one-click rollback for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai).

## Features

- **Non-intrusive Git snapshots**: Captures tracked, staged, and untracked files before (`turn/start`) and after (`turn/end`) every agent turn using a temporary `GIT_INDEX_FILE` — never touching your active Git index, commits, or stash.
- **Drift-guarded restore**: Refuses to overwrite out-of-band manual edits, branch switches, `HEAD` changes, or dirty submodules.
- **Native DSH Web UI integration**: Mounts a borderless `28×28` icon button with inline click-to-confirm directly inside `conversation.chat.assistant-actions`, localized in Chinese (`zh`) and English (`en`) via DSH `ctx.locale`.
- **Durable session metadata**: Stores checkpoints as ignorable V4 plugin records (`plugin:dsh-turn-rollback/checkpoint`) and optionally pins Git tree objects under `refs/dsh-turn-rollback/<sessionId>/...`.
- **Works standalone or with `dsh-external-agents`**: Compatible with both native DSH LLM turns and external coding CLI agents (`dsh-external-agents`).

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

### Using together with `dsh-external-agents`

`dsh-external-agents` includes `dsh-turn-rollback` in its bundle patch using the same Cordis row id (`turn-rollback`) and package name (`dsh-turn-rollback`), so both bundles compose cleanly without duplicating services.

## Configuration

Override options in your profile's `cordis.patch.yml`:

```yaml
- id: turn-rollback
  config:
    enabled: true
    pinGitRefs: true
```

## HTTP Endpoints

Mounted on DSH's authenticated `ctx.connection.fetch` router:

- `GET /api/dsh-turn-rollback/checkpoints?sessionId=<id>` — Lists per-turn checkpoints (`turn`, `messageId`, `changed`, `restored`, `canRollback`).
- `POST /api/dsh-turn-rollback/restore` — Body `{ "sessionId": "<id>", "turn": 1 }`; restores the workspace to the pre-turn snapshot.

## Testing

```bash
# Pure Node Git checkpoint unit tests
node --test tests/checkpoint.test.mjs

# DSH Cordis service integration test (against installed DSH runtime)
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  --import ./tests/register-dsh-loader.mjs \
  --test tests/dsh-service.test.mjs
```

## License

MIT
