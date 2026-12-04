# turn-stats (Antigravity Plugin)

An Antigravity (`agy`) plugin + `/statusline` bridge written in zero-dependency TypeScript (runs directly on Node.js 22.6+ / 24+ via native type stripping). Tracks per-turn duration, model/tool call counts, fresh vs. cached input tokens (with cache hit rate), output tokens, context usage, and quota deltas.

## Example Status Line

```text
Gemini 4 Neon (High) · ctx 22% · last 14.2s (3 calls, 5 tools · 16.1k in (+28.7k, 64% cached) / 1.7k out · −0.4% 5h) · gemini-5h 78% (1h) · gemini-weekly 94% (7d)
```

Before the first turn completes in a session, the status bar displays cumulative session tokens (`in / out`) alongside the active model's quota buckets.

## Requirements

- `node` (v22.6+ or v24+) available on `PATH` in the environment where `agy` runs.

## Installation

`agy plugin install` installs from a local directory (it does not currently clone arbitrary remote Git URLs like Forgejo). Clone this repository and either install the plugin directory or register `antigravity/` in `~/.gemini/config/plugins.json`:

1. **Install via `agy plugin install`**:

   ```sh
   agy plugin install ./antigravity/turn-stats
   ```

   _(Or add `{"entries": [{"path": "/path/to/repo/antigravity"}]}` to `~/.gemini/config/plugins.json` so `git pull` updates it in place.)_

2. **Point `/statusline` at the companion bridge** (inside `agy`):

   ```text
   /statusline ~/.gemini/config/plugins/turn-stats/scripts/statusline_bridge.mts
   ```

### Alternative `/statusline` setups

- **Keep the built-in default status bar** (`~/.gemini/antigravity-cli/settings.json`):
  ```json
  {
    "statusLine": {
      "type": "command",
      "command": "node ~/.gemini/config/plugins/turn-stats/scripts/statusline_bridge.mts --silent",
      "enabled": true,
      "stack_with_default": true
    }
  }
  ```
- **Wrap an existing custom statusline**:
  ```json
  {
    "statusLine": {
      "type": "command",
      "command": "node ~/.gemini/config/plugins/turn-stats/scripts/statusline_bridge.mts --wrap '~/.gemini/antigravity-cli/my-statusline.sh'",
      "enabled": true
    }
  }
  ```

## Inline Chat Footer (Opt-In)

By default, `turn_stats.mts` updates only the status line (zero extra context tokens or collapsed rows in chat). Antigravity CLI v1.5.x has a known bug (GitHub #1394) where returning `systemMessage.metadata.user_markdown` panics inside `ScrubInternalFields` and drops the injected step.

Set `AGY_TURN_STATS_INLINE_MODE` to opt into inline chat steps:

- `off` _(default)_: status line only.
- `user_markdown`: emit `systemMessage.metadata.user_markdown` (hidden from the model; use once `agy` fixes #1394).
- `system_message`: emit a plain `systemMessage` without `metadata` (renders as a collapsible System Message row in chat; adds ~25 tokens to context).

## Environment Variables

- `AGY_TURN_STATS_INLINE_MODE`: `off` (default), `user_markdown`, or `system_message`.
- `AGY_TURN_STATS_STATE_DIR`: Override the shared cache/state directory (defaults to `$XDG_CACHE_HOME/agy-turn-stats` or `~/.cache/agy-turn-stats`).
- `AGY_TURN_STATS_QUOTA_MAX_AGE_SECS`: Max age in seconds before a cached quota snapshot is ignored (default `900`).
- `AGY_TURN_STATS_WRAP_STATUSLINE`: Default command to wrap if `--wrap` is not passed to `statusline_bridge.mts`.
