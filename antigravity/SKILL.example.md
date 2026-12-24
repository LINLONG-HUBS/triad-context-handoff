---
name: agy-context-handoff
description: Mechanical context handoff for Antigravity: auto-snapshot and remind before compaction, auto-rehydrate progress.md + recent turns after compaction under strict (canonical_project_root, conversation_id) isolation.
---

# `agy-context-handoff`

Runs alongside `~/.gemini/config/hooks.json` (`PreInvocation`). All data stays on local disk.

1. Scoped strictly by **`(canonical_project_root, conversation_id)`** — subdirectories normalize upward to the nearest project root; independent nested subprojects, other sessions, multi-root ambiguity, or stale `--root` flags from a different working directory stay blank (no cross-session fallback).
2. At **70%** context, auto-saves the last 8 redacted public messages to `auto_snapshot.json`.
3. At **75%** and **85%**, injects one idempotent reminder per checkpoint cycle to update `progress.md`.
4. After any automatic or manual `/compact` (`CHECKPOINT`), injects `progress.md` + pre-compaction verbatim excerpts once.
5. Supports one-shot skipping via `skip-once`, `resume --skip-once`, or `AGY_HANDOFF_SKIP_ONCE=1` while preserving saved disk files.

## CLI commands

```bash
python -X utf8 agy_handoff.py save [--root /path/to/workspace] < progress.md
python -X utf8 agy_handoff.py resume [--root /path/to/workspace] [--skip-once]
python -X utf8 agy_handoff.py skip-once [--root /path/to/workspace]
python -X utf8 agy_handoff.py status
```
