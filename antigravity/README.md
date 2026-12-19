# Antigravity (AGY) Adapter

Mechanical context handoff via Antigravity's `PreInvocation` lifecycle hook.

## Features

- **70% watermark**: Auto-snapshots the last 8 redacted public messages to `auto_snapshot.json`.
- **75% / 85% watermarks**: Injects a one-time idempotent reminder (per compaction cycle) to save a concise `progress.md`.
- **Post-compaction (`CHECKPOINT`)**: Automatically injects `progress.md` + pre-compaction verbatim excerpts once per checkpoint (works for both auto-compaction and manual `/compact`).

## Setup

1. Copy `agy_handoff.py` to a stable path, e.g. `~/.gemini/config/skills/agy-context-handoff/scripts/agy_handoff.py`.
2. Add the hook entry from `hooks.example.json` to `~/.gemini/config/hooks.json` (replace `<PYTHON_EXE>` and `<PATH_TO_AGY_HANDOFF_PY>`).
3. Optional environment variable: `AGY_HANDOFF_BUDGET` to override the inferred context window budget (in tokens, minimum `32000`).

## CLI usage

```bash
python -X utf8 agy_handoff.py status
python -X utf8 agy_handoff.py save [--root /path/to/workspace]   # reads UTF-8 note from stdin
python -X utf8 agy_handoff.py resume [--latest]
```
