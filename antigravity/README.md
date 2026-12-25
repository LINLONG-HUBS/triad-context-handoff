# Antigravity (AGY) Adapter

Mechanical context handoff via Antigravity's `PreInvocation` lifecycle hook.

## Key safeguards

- **Strict `(canonical_project_root, conversation_id)` isolation**:
  - Subdirectories normalize upward (bounded walk) to the nearest project root marker (`.context-handoff`, `.git`, `.agents`, `.codex`, `AGENTS.md`, `package.json`, `pyproject.toml`). Same-project subdirectories share one canonical root; independent nested subprojects with their own markers stay separate.
  - Missing identity, multi-root ambiguity (e.g. a workspace with multiple unrelated roots), or passing a stale `--root` from a different live working directory stays silent/blank. There is **no** cross-session or global `--latest` fallback.
  - Symlink/junction boundary checks reject redirected `progress.md` reads.
- **Watermark lifecycle**:
  - **70% watermark**: Auto-snapshots the last 8 redacted public messages to `auto_snapshot.json` (tagged with canonical root and conversation ID).
  - **75% / 85% watermarks**: Injects one idempotent reminder per checkpoint cycle to save a concise `progress.md`.
  - **Post-compaction (`CHECKPOINT`)**: Automatically injects `progress.md` + pre-compaction verbatim excerpts **once** per checkpoint (works for both auto-compaction and manual `/compact`).
- **One-shot skip (non-destructive)**:
  - Run `skip-once`, pass `--skip-once` to `resume`, or set `AGY_HANDOFF_SKIP_ONCE=1` to skip the next restore strictly once (consumed after one trigger so later compactions resume normally) while keeping `progress.md` and `auto_snapshot.json` intact on disk.

## Setup

1. Copy `agy_handoff.py` to a stable path, e.g. `~/.gemini/config/skills/agy-context-handoff/scripts/agy_handoff.py`.
2. Add the hook entry from `hooks.example.json` to `~/.gemini/config/hooks.json` (replace `<PYTHON_EXE>` and `<PATH_TO_AGY_HANDOFF_PY>`).
3. Optional: copy `SKILL.example.md` as your skill prompt so the agent knows how to write structured `progress.md` notes on reminders.
4. Optional environment variables:
   - `AGY_HANDOFF_BUDGET`: override inferred context window budget in tokens (minimum `32000`).
   - `AGY_HANDOFF_SKIP_ONCE=1`: skip the next automatic or manual restore once without deleting saved files.

## CLI usage

```bash
# Inspect current session context watermark and handoff state
python -X utf8 agy_handoff.py status

# Save structured progress.md (reads UTF-8 text from stdin; mirrors to workspace if --root matches cwd)
python -X utf8 agy_handoff.py save [--root /path/to/workspace] < progress.md

# Manually read back the current session's handoff bundle (blank if root/session mismatched)
python -X utf8 agy_handoff.py resume [--root /path/to/workspace] [--skip-once]

# Arm a one-shot skip marker for the next restore (preserves saved disk files)
python -X utf8 agy_handoff.py skip-once [--root /path/to/workspace]
```
