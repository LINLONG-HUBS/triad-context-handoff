# DeepSeek Harness (DSH) Adapter

Minimal, zero-dependency Cordis plugin (`@local/dsh-context-handoff`) using **public Host APIs only** (`ctx.tokenMeter`, `ctx.get('workingDirectory')`, `session/event`, `agent/pre-step`).

- **No** private `reflect.store` or `fiber.provisions` scanning
- **No** monkey-patching of `compaction` engines (safe with multiple isolated presets)
- **No** extra tools, commands, HTTP routes, or UI panels
- **No** forced compaction calls

## Behavior

- Tracks up to 8 recent public text messages (user + assistant text blocks; skips reasoning & tool outputs) in a per-`Session` `WeakMap`, redacted before storage.
- Default watermark reminders at turn step 1: `min(300000, floor(W * 0.5))` and `min(500000, floor(W * 0.72))` (falls back to `180000 / 300000` with a single warning if `contextWindow` is unavailable).
- Re-arms both watermark tiers after each compaction cycle.
- On `compaction/end` (without error), atomically snapshots redacted recent text under `DSH_HOME/context-handoff/<sid>/auto_snapshot.json` (never overwrites a non-empty snapshot with an empty ring after restart).
- On the next accepted `agent/pre-step`, injects a single frozen `UserMessage` (`<local-context-handoff sid="...">`) combining read-only `<cwd>/.context-handoff/dsh/<sid>/progress.md` and the snapshot, capped at `12288` UTF-8 bytes with guaranteed closing tag and reserved recent-text budget.
- Tracks live root switches via public `workingDirectory.get(session)` (surviving restarts), skips remote workspaces (`host(session) != null`), clears retired pending directories so later reminders keep firing, and preserves pending state across cancellations during async I/O.

## Install (cold-start)

1. Fully exit DeepSeek Harness Desktop and back up your profile directory.
2. Link this directory into `<DSH_HOME>/profiles/<profile>/node_modules/@local/dsh-context-handoff`.
3. Add `"@local/dsh-context-handoff": "link:<ABS_PATH>"` to `dependencies` and `"@local/dsh-context-handoff"` to `dsh.profile.bundles` in `package.json`.
4. Optionally configure `handoffScript` or `dshHome` in `cordis.patch.yml` (defaults work out of the box with empty `config: {}`).
5. Restart DeepSeek Harness.

## Verified version

Tested on `@deepseek-ai/dsh 0.3.0-rc.4` with bundled Node `v24.22.3` (`17/17` unit + red-team + boundary tests).
