# @local/dsh-context-handoff

Local, host-only continuity for DeepSeek Harness. It is intentionally much smaller than a general compaction framework.

- Public APIs only: `ctx.tokenMeter`, `session/event`, `agent/pre-step`, and the optional public `workingDirectory` service through `ctx.get('workingDirectory')` / `payload.agent.ctx.get(...)`.
- Strictly scoped by **`(canonical_project_root, session_id)`**:
  - The active cwd is read from `workingDirectory.get(session)` (`header.cwd` only seeds it) and normalized upward (bounded walk) to the nearest canonical project root (`.context-handoff`, `.git`, `.agents`, `.codex`, `AGENTS.md`, `package.json`, `pyproject.toml`, or a project handoff script). Same-project subdirectories share one canonical root; independent nested subprojects with their own markers stay separate.
  - When `handoffScript` is omitted (default `""`), the script path is resolved dynamically inside the canonical project root (`共享技能/context-handoff/scripts/handoff.py`, `.agents/skills/context-handoff/scripts/handoff.py`, `skills/context-handoff/scripts/handoff.py`, or `.dsh/skills/context-handoff/scripts/handoff.py`). Unrelated projects without a handoff script silently fail-open (no reminder, no restore, no fallback to any global hardcoded path).
  - A non-local `workingDirectory.host(session)` selects fail-closed skipping of new snapshots and restores.
- Keeps only the last 8 public text turns (user messages and assistant text blocks, not reasoning/tool output) in memory, ≤520 chars each after secret redaction. Switching to a different project root clears the in-memory ring so old project turns are not snapshotted under a new project.
- At turn step 1 it measures `measure(session).totalTokens`. With a known context window W the two reminder lines are `min(300000, floor(W*0.5))` and `min(500000, floor(W*0.72))`; each fires once per reminder cycle. Without W it uses safe defaults 180000 / 300000 and warns once. A successful compaction and its completed restore re-arm both tiers for the next cycle.
- On reaching a line it refreshes `DSH_HOME/context-handoff/<sid>/auto_snapshot.json` (tagged with the canonical project root) and injects one reminder to update `<canonicalRoot>/.context-handoff/dsh/<sid>/progress.md` via the dynamically resolved project script. It never edits `progress.md` and never asks to compact.
- On a successful `compaction/end` it snapshots recent redacted text, persists a pending id plus its canonical project root in `hook_state.json`, and at the next enter/not-aborted pre-step enforces **`currentCanonicalRoot === pending.cwd === snapshot.cwd`** before merging a bounded read of `progress.md` plus the matching snapshot into one frozen UserMessage.
- **Root mismatch & one-shot skip**:
  - If the active canonical project root differs from `pending.cwd` (including after switching projects and restarting, even when the old directory still exists), the plugin does **not** read or inject old progress/snapshot, emits a warning, consumes that compaction id (`skipped: "root-mismatch"`) so switching back later will not unexpectedly revive it, and preserves all disk files untouched for explicit audit/recovery.
  - Setting `DSH_HANDOFF_SKIP_ONCE=1`, config `skipOnce: true`, or creating a `skip_once` marker file in the session's handoff directory skips the next restore once (`skipped: "skip-once"`) while preserving `progress.md` and `auto_snapshot.json` untouched on disk.
  - Restored materials always state that they are historical continuity references only, do not grant authorization, and yield to the latest user message and live disk state whenever conflicts arise.
- No tools, commands, HTTP routes, UI, session-log writes, compaction calls, private reflection, or external dependencies.

State location can be changed with `dshHome` in the row config. `handoffScript` is optional override text in the reminder, never executed by this plugin.

## Hardened boundaries

- `readProgress` requires the resolved real path of `progress.md` to be exactly the lexical `<canonicalRoot>/.context-handoff/dsh/<sid>/progress.md` (so junctions, aliases and in-workspace symlinks are rejected), then rejects non-regular files before a bounded read.
- The recovery block keeps its fixed opening/closing tags, reserves up to 4096 bytes for the most recent public turns first, then fills the remaining budget with `progress.md`. Input is truncated on UTF-8 and character boundaries.
- Snapshot/injected text redacts common API keys, bearer/basic auth, JWT, Google API keys, PEM private keys, and quoted JSON keys such as `"api_key"` / `"password"` (plain and escaped values).
- Missing session id/cwd, missing project script, and subagent sessions skip silently. Rejected or pre-aborted steps leave pending untouched. Abort is checked again after every asynchronous boundary.
- Diagnostic warnings are kept per session (`warnedAt`) rather than pinning session state in a global collection.
