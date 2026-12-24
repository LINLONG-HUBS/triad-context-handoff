# Codex Adapter

Command-hook continuity adapter for Codex (`PreCompact` + `SessionStart`).

## Key safeguards

- **Strict `(canonical_project_root, session_id)` scoping**: Both automatic hooks (`PreCompact`/`SessionStart`) and manual CLI (`save`/`resume`/`skip-once`) normalize subdirectories upward to the nearest project root marker (`.codex`, `.context-handoff`, `.git`, `.agents`, `AGENTS.md`, `package.json`, `pyproject.toml`). Independent nested subprojects and mismatched working directories stay isolated; passing a stale `--root` from a different working directory returns blank by default.
- **Single restore gate + one-shot skip**: Let `SessionStart` be the sole automatic restore gate after compaction; if `SessionStart` stays silent (after `skip-once` or `CODEX_HANDOFF_SKIP_ONCE=1`, or on root mismatch), do not unconditionally run a second manual `resume`. Saved disk records are always preserved untouched.
- **Dual-UUID rollout matching**: Supports both `rollout-...-<sid>.jsonl` and resumed `rollout-...-<sid>_<uuid>.jsonl` filenames, cross-checked against line-1 `session_meta.payload.id`.
- **Legacy + modern event filtering**: Reads public `user_message`/`agent_message` and `item_completed` (`UserMessage`/`AgentMessage`) text only; ignores reasoning, tool outputs, `response_item` copies, and `<environment_context>`.
- **Windows extended-path support**: Handles `\\?\C:\...` spellings safely via `samefile()` verification and rejects `..` traversal or drive aliases.
- **Oversized record resilience**: Scans up to 16 MB from EOF in 256 KB reverse chunks with a 96 KB carry sentinel, skipping multi-megabyte `compacted` records without decoding or buffering them in full.
- **Fixed recall instructions**: `SessionStart` injects only a static read-only `resume` command, keeping historical excerpts out of developer context until recalled.

## Setup

1. Copy `context-handoff.py` to `<PROJECT_ROOT>/.codex/hooks/context-handoff.py`.
2. Copy `hooks.example.json` to `<PROJECT_ROOT>/.codex/hooks.json` and replace `<PYTHON_EXE>` and `<PROJECT_ROOT>`.
3. Approve/trust the two hooks in Codex when prompted.

## Verified version

Tested on `codex-cli 0.179.0-alpha.5.1` (Windows) with native manual and automatic compactions.
