# Turn Rewind (`dsh-turn-rollback`)

Per-turn workspace checkpointing and one-click conversation & code rewind for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai).

Turn Rewind automatically captures an isolated Shadow Git snapshot at the end of every agent turn, and adds a native **Rewind** menu to each assistant message so you can safely jump back—or forward—across turns without touching your repository's `.git` history.

## Highlights

- **Rewind conversation, code, or both** — Every assistant reply anchors to the exact state right after that turn completed. Choose **Restore conversation & code**, **Restore conversation only**, or **Restore code only** directly from the assistant action bar.
- **Reversible bidirectional switching** — Switching code back to Turn 1 does not destroy later snapshots; you can jump forward to Turn 3 again at any time.
- **Works with or without Git** — Snapshots live in an isolated Shadow Git repository under `${DSH_HOME:-~/.dsh}/turn-rollback/shadow-repos/<hash>`, leaving your workspace `.git`, branches, and `refs/` completely untouched.
- **Drift-guarded surgical restore** — Restores via binary patches (`git diff --binary` + `git apply`), refuses to overwrite out-of-band manual edits or branch/`HEAD` switches, and preserves ignored files (`.gitignore`, `node_modules/`, `.env`, build outputs).
- **Composer draft prefill** — When rewinding a conversation, the next rolled-back user prompt is automatically prefilled into the forked session's input box so you can refine and resend immediately.
- **Drop-in compatibility** — Works with both native DSH agent loops and external coding agents (`dsh-external-agents`) via standard DSH lifecycle hooks, with built-in English and Chinese (`en` / `zh`) UI localization.

## Installation

Install `dsh-turn-rollback` in your DSH profile and register it under `dsh.profile.bundles` in the profile's `package.json`:

```json
{
  "dependencies": {
    "dsh-turn-rollback": "^0.3.0"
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

## Compatibility

| Plugin | DeepSeek Harness |
| --- | --- |
| `0.3.x` | `0.3.0-rc.1` – `0.3.x` (`engines.dsh: >=0.3.0-rc.1 <0.4.0-0`) |
| `0.2.0` | `0.2.2-rc.3` – `0.2.x` |

The ranges below are what each release *declares* (`engines.dsh`), not a claim of end-to-end coverage of every build in it.

DSH changes APIs inside a minor release line, so the plugin gates on the line instead of mirroring DSH's version numbers. A newer line (for example `0.4.0`) is refused until it is revalidated and a plugin release widens the range; a refusal is a version gate, not a crash — the plugin is not activated and DSH keeps running.

`0.2.0` keeps working on DSH 0.2.x and stays on npm. It passes the version gate on DSH 0.3.x and then fails while loading (the plugin-record API moved), so use `0.3.x` on DSH `0.3.x`.

## Usage

1. Run your coding session as usual. Turn Rewind captures an initial baseline before Turn 1 and a snapshot after each completed turn.
2. Click the **Rewind** button in any assistant message's action bar (`conversation.chat.assistant-actions`).
3. Pick a restore mode:
   - **Restore conversation & code** *(two-click confirmation)* — Forks the conversation to the end of that turn and restores workspace files.
   - **Restore conversation only** — Forks the conversation while keeping your current workspace files.
   - **Restore code only** *(two-click confirmation)* — Restores workspace files while keeping the current conversation intact.

## Configuration

Customize plugin options in your profile's `cordis.patch.yml`:

```yaml
- id: turn-rollback
  config:
    enabled: true
    # Automatically archive the source session after a conversation rewind forks into a new session
    autoArchiveSourceOnRewind: false
    # Optional custom directory for Shadow Git snapshot storage
    # storageDir: /path/to/storage
```

## Notes & Limitations

- Edits inside nested Git repositories or submodules are skipped rather than tracked in the outer workspace snapshot.
- If a turn modifies `.gitignore` to newly ignore a file that already exists on disk, restoring across that `.gitignore` transition fails safely instead of overwriting the newly ignored file.
- Code restore follows the Session's **current** workspace. A Turn captured in a directory the Session has since left (for example after `enter_worktree`) keeps conversation rewind and loses the code action, both in the menu (`codeRestoreScope: "other-workspace"`) and in the restore route, which refuses instead of rewriting the old checkout.
- `engines.dsh` is bounded per DSH release line (`>=0.3.0-rc.1 <0.4.0-0`), because DSH changes APIs inside a minor. A newer DSH line is refused at install time until the plugin is revalidated; `npm run compat:check` is that revalidation.

## Known boundaries

- **Code restore is workspace-scoped** (see above): a Turn captured in another workspace is conversation-only, and `POST /restore` refuses it instead of rewriting the checkout the Session has left.
- **The DSH line gate is coarse.** A newer release line is refused even when no API actually broke; revalidating and widening `engines.dsh` is a one-line release, not a code change.
- **Degraded modes are visible, not silent.** If the plugin-record API moves or is missing, the host half stays mounted with `diagnostics.available: false` and a reason on `GET /checkpoints`; the browser half warns once and never leaves a control that cannot act.
- **Test split.** `npm test` runs the pure logic (Shadow Git engine + read model) with no DSH runtime; `npm run test:integration` boots the bundle and drives the service against an installed DSH runtime through `DSH_MODULES_DIR`.

## HTTP API

Exposed on DSH's authenticated `ctx.connection.fetch` router:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/dsh-turn-rollback/checkpoints?sessionId=<id>` | Returns per-turn rewind metadata (`turn`, `messageId`, `isLatestTurn`, `isCurrentCode`, `canRollback`, `codeRestoreScope`, `rewindAtSeq`, `canRewindConversation`, `nextUserPrompt`), the plugin `config`, and `diagnostics` (`available`, `reason`, `recordModule`, `checkpointsWritten`, `warnings`) so a degraded or disabled plugin explains itself. |
| `POST` | `/api/dsh-turn-rollback/restore` | Restores workspace files to `turn[N].after` with JSON body `{ "sessionId": "<id>", "turn": 1 }`. Responds `409` for a Turn captured in another workspace, and reports `baselineRecorded: false` (with `warning`) when the files were restored but the new baseline could not be logged. |

## Development & Testing

```bash
# Pure Node unit tests for the Shadow Git checkpoint engine
node --test tests/checkpoint.test.mjs

# DSH Cordis service, bundle boot and Session-data integration tests.
# DSH_MODULES_DIR must point at a DSH 0.3.0 runtime's node_modules
# (defaults to the macOS app bundle below).
DSH_MODULES_DIR=/path/to/dsh/node_modules npm run test:integration

# Against the installed DeepSeek Harness.app instead:
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  --import ./tests/register-dsh-loader.mjs \
  --test tests/dsh-service.test.mjs tests/bundle-boot.test.mjs
```

## License

[MIT](./LICENSE)
