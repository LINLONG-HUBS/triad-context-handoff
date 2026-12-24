# triad-context-handoff

Zero-dependency, local-only context-handoff hooks for keeping long AI coding sessions coherent across automatic and manual compactions.

> **Honest support matrix**: Tested and verified on **three** clients only — **Antigravity (AGY)**, **DeepSeek Harness (DSH)**, and **Codex**. Other clients (Claude Code, Cursor, Gemini CLI, etc.) cannot drop these scripts in directly because hook names, token meters, and transcript schemas differ; see [Extending to other clients](#extending-to-other-clients).

## Why this exists

Compaction summaries naturally decay over repeated rounds — file paths, hashes, decisions, and recent wording fade first. Storing a compact structured `progress.md` **plus** a redacted snapshot of the last few public turns on local disk guarantees continuity without relying on a rewritten summary alone.

| Client | Directory | Mechanism | Dependencies | Verified behavior |
| --- | --- | --- | --- | --- |
| **Antigravity (AGY)** | [`antigravity/`](antigravity/README.md) | `PreInvocation` command hook + `save`/`resume`/`status` CLI | Python 3.10+ stdlib | Auto-snapshot at 70%, one-time reminders at 75%/85%, automatic one-shot rehydration after `CHECKPOINT` |
| **DeepSeek Harness (DSH)** | [`deepseek-harness/`](deepseek-harness/README.md) | Public Cordis plugin (`tokenMeter`, `session/event`, `agent/pre-step`) | None (DSH bundled Node 22/24) | Per-session isolation, default 300k/500k watermark reminders, redacted `compaction/end` snapshot, automatic one-shot rehydration, zero private APIs / zero extra tools / zero forced compaction |
| **Codex** | [`codex/`](codex/README.md) | `PreCompact` + `SessionStart` command hooks | Python 3.10+ stdlib | Dual-UUID rollout matching, `session_meta.id` verification, Windows `\\?\` extended-path support, 16 MB chunked tail reader skipping oversized records, fixed read-only recall instruction |

## Shared design invariants

1. **Strict `(canonical_project_root, session_id)` isolation**: Subdirectories normalize upward to the nearest project root marker while independent nested subprojects stay separate. Missing identity, root mismatch (including stale `--root` flags from a different working directory), multi-root ambiguity, or projects without a handoff script stay blank — never falls back to a shared "latest" file or hardcoded global path. All three adapters also support one-shot skipping (`skip-once` / `*_HANDOFF_SKIP_ONCE=1`) while preserving saved disk files.
2. **Public host interfaces only**: No private reflection stores, no monkey-patching compaction engines, no background daemons, no forced compaction calls.
3. **Local-only & fail-open**: Zero network calls. Plugin/hook errors degrade cleanly without blocking normal turns or mutating rejected/aborted decisions.
4. **Defense in depth**: Best-effort secret redaction (API keys, Bearer/Basic tokens, JWTs, PEM private keys, quoted JSON secrets) before writing snapshots; symlink/junction boundary checks on reads; atomic temp-file writes.
5. **History is data, not authority**: Rehydrated notes carry an explicit notice that the latest user message and live disk state always take precedence.

## Quick test

```bash
# Python tests (Antigravity + Codex + privacy scan)
python -B -X utf8 tests/test_antigravity.py
python -B -X utf8 tests/test_codex.py
python -B -X utf8 tests/privacy_scan.py

# DeepSeek Harness plugin unit & red-team suite (Node >= 22)
node --test deepseek-harness/test/unit.mjs
```

## Extending to other clients

Every adapter implements the same tiny contract:

1. Capture up to **8** recent public `user` / `assistant` text messages (skip reasoning/tool payloads), redact secrets, cap length.
2. Persist per-session state atomically under a validated `<session-id>` folder.
3. Before compaction (or at token thresholds), refresh `auto_snapshot` and remind the agent to save a concise `progress.md` (without overwriting user/agent notes).
4. After compaction, deliver **once** (idempotent per compaction ID/seq, surviving restarts) either the bounded recovery block (`progress.md` + redacted snapshot) or a fixed read-only `resume` command.

Pull requests adding tested adapters for other frontends are welcome — please include synthetic isolation, cancellation, oversized-line, and redaction tests.

## Security & license

See [SECURITY.md](SECURITY.md) for local-only guarantees and known redaction limits. Released under the [MIT License](LICENSE).
