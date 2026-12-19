---
name: agy-context-handoff
description: Mechanical context handoff for Antigravity: auto-snapshot and remind before compaction, auto-rehydrate progress.md + recent turns after compaction.
---

# `agy-context-handoff`

Runs alongside `~/.gemini/config/hooks.json` (`PreInvocation`). All data stays on local disk.

1. At **70%** context, auto-saves the last 8 redacted public messages to `auto_snapshot.json`.
2. At **75%** and **85%**, injects one idempotent reminder per checkpoint cycle to update `progress.md`.
3. After any automatic or manual `/compact` (`CHECKPOINT`), injects `progress.md` + pre-compaction verbatim excerpts once.

## Save structured progress

```bash
python -X utf8 agy_handoff.py save [--root /path/to/workspace] < progress.md
```
