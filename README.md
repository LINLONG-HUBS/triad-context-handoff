# triad-context-handoff

Zero-dependency, local-only context-handoff hooks for keeping long AI coding sessions coherent across automatic and manual compactions — with strict **multi-workspace & per-session isolation**.

> **Honest support matrix**: Tested and verified on **three** clients only — **Antigravity (AGY)**, **DeepSeek Harness (DSH)**, and **Codex**. Other clients (Claude Code, Cursor, Gemini CLI, etc.) cannot drop these scripts in directly because hook names, token meters, and transcript schemas differ; see [Extending to other clients](#extending-to-other-clients).

## Why this exists

Compaction summaries naturally decay over repeated rounds — file paths, hashes, decisions, and recent wording fade first. Persisting a compact structured `progress.md` **plus** a redacted snapshot of the last few public turns on local disk guarantees continuity without relying on a rewritten summary alone.

At the same time, running multiple independent workspaces under one global client makes loose "latest file" handoff hooks dangerous (notes from Project A can leak into Project B). Every adapter in this repo therefore enforces strict **`(canonical_project_root, session_id)`** scoping and **one-shot skipping**.

| Client | Directory | Mechanism | Dependencies | Verified behavior |
| --- | --- | --- | --- | --- |
| **Antigravity (AGY)** | [`antigravity/`](antigravity/README.md) | `PreInvocation` command hook + `save`/`resume`/`skip-once`/`status` CLI | Python 3.10+ stdlib | Auto-snapshot at 70%, one-time reminders at 75%/85%, automatic one-shot rehydration after `CHECKPOINT`, zero cross-session fallback |
| **DeepSeek Harness (DSH)** | [`deepseek-harness/`](deepseek-harness/README.md) | Public Cordis plugin (`tokenMeter`, `session/event`, `agent/pre-step`) | None (DSH bundled Node 22/24) | Dynamic per-project script discovery, default 300k/500k watermark reminders, redacted `compaction/end` snapshot, automatic one-shot rehydration, fail-open on unrelated repos |
| **Codex** | [`codex/`](codex/README.md) | `PreCompact` + `SessionStart` command hooks | Python 3.10+ stdlib | Single `SessionStart` restore gate, dual-UUID rollout matching, `session_meta.id` check, Windows `\\?\` extended-path support, 16 MB chunked tail reader |

## How multi-workspace isolation works

All three adapters share the same isolation contract so one global installation safely serves multiple independent workspaces side by side:

1. **Bounded upward root normalization**: Starting from the live working directory, each adapter walks upward to the nearest project root marker (`.context-handoff`, `.git`, `.agents`, `.codex`, `AGENTS.md`, `package.json`, `pyproject.toml`).
   - Working inside `ProjectA/src/utils` normalizes to `ProjectA` (same-project subdirectories share continuity).
   - Working inside an independent nested repository `ProjectA/sub-app` (which has its own root marker) stays scoped to `ProjectA/sub-app` (never bleeds into `ProjectA`).
2. **Real `cwd` vs `--root` verification**: Passing a stale `--root /path/to/ProjectA` while the real working directory is `ProjectB` returns blank instead of leaking Project A's notes.
3. **Zero cross-session or global fallback**: Missing session IDs, multi-root ambiguity, root mismatches, or projects without a handoff script fail-open silently — never reading a shared "latest" file or a hardcoded global path.
4. **Non-destructive root switch & restart safety**: Switching workspaces (including across restarts) clears in-memory turn rings and consumes mismatched pending restores (`skipped: "root-mismatch"`) while leaving saved disk files untouched for explicit audit or recovery.
5. **Single automatic restore gate**: Each client has exactly one automatic post-compaction gate (`PreInvocation` in AGY, `agent/pre-step` in DSH, `SessionStart` in Codex). Do not add a second unconditional "always run `resume`" rule to `AGENTS.md`, or it will override `skip-once`.

## Commands & one-shot skip cheat sheet

All three clients support skipping the next restore **strictly once** (automatically re-armed for subsequent compactions) without deleting `progress.md` or `auto_snapshot.json`:

| Client | Save structured note | Manual readback | One-shot skip (all non-destructive) |
| --- | --- | --- | --- |
| **Antigravity (AGY)** | `python -X utf8 agy_handoff.py save [--root <dir>] < progress.md` | `python -X utf8 agy_handoff.py resume [--root <dir>]` | `agy_handoff.py skip-once` / `resume --skip-once` / `AGY_HANDOFF_SKIP_ONCE=1` |
| **DeepSeek Harness (DSH)** | Dynamic project script resolved from `<root>` (`shared`/`skills`/`.agents/skills`) | Handled automatically at next pre-step | `DSH_HANDOFF_SKIP_ONCE=1` / plugin config `skipOnce: true` / `skip_once` marker file |
| **Codex** | `python -X utf8 context-handoff.py save [--root <dir>] < progress.md` | `python -X utf8 context-handoff.py resume [--root <dir>]` | `context-handoff.py skip-once` / `resume --skip-once` / `CODEX_HANDOFF_SKIP_ONCE=1` |

## Shared security & reliability invariants

1. **Public host interfaces only**: No private reflection stores, no monkey-patching compaction engines, no background daemons, no forced compaction calls.
2. **Local-only & fail-open**: Zero network calls. Plugin/hook errors degrade cleanly without blocking normal turns or mutating rejected/aborted decisions.
3. **Defense in depth**: Best-effort secret redaction (API keys, Bearer/Basic tokens, JWTs, PEM private keys, quoted JSON secrets) before writing snapshots; symlink/junction boundary checks on reads; atomic temp-file writes.
4. **History is data, not authority**: Every rehydrated block carries an explicit notice that the latest user message and live disk state always take precedence over historical notes.

## Quick verification

```bash
# Python tests (Antigravity 13 cases + Codex real-cwd & rollout suite + privacy scan)
python -B -X utf8 tests/test_antigravity.py
python -B -X utf8 tests/test_codex.py
python -B -X utf8 tests/privacy_scan.py

# DeepSeek Harness plugin unit & red-team suite (22 cases, Node >= 22)
node --test deepseek-harness/test/unit.mjs
```

## FAQ & troubleshooting

- **Why did `resume` return nothing after I switched projects?**
  By design. Either the active working directory belongs to a different canonical project root, or the session ID changed. Check `status` (AGY) or confirm your shell `cwd` matches the target workspace root.
- **Why does DSH stay silent in a brand-new repository?**
  DSH resolves the project handoff script dynamically inside the current canonical root (`DEFAULTS.handoffScript = ""`). Repositories that do not opt in with a project handoff script fail-open with zero reminders or errors.
- **Does `skip-once` delete my `progress.md`?**
  No. `skip-once` and `*_HANDOFF_SKIP_ONCE=1` only skip the next single restore and record consumption so later compactions work normally; saved files on disk remain intact.
- **Can I use this across multiple separate workspaces at the same time?**
  Yes. Install the global AGY hook / DSH plugin once, and place `.codex/hooks.json` + `context-handoff.py` inside each Codex workspace root. Each workspace and session stays strictly isolated.

## Recent changes

- **v2 (Isolation & one-shot skip hardening)**: Converged AGY, DSH, and Codex onto strict `(canonical_project_root, session_id)` scoping with bounded upward root normalization, real `cwd` vs `--root` verification, dynamic per-project script discovery in DSH (removing hardcoded global paths and `--latest` fallbacks), single automatic restore gating, and stateful one-shot skip consumption across all three adapters.
- **v1**: Initial open-source release covering Antigravity, DeepSeek Harness, and Codex.

## Extending to other clients

Every adapter implements the same tiny contract:

1. Capture up to **8** recent public `user` / `assistant` text messages (skip reasoning/tool payloads), redact secrets, cap length.
2. Persist per-session state atomically under a validated `<session-id>` folder tagged with `canonical_project_root`.
3. Before compaction (or at token thresholds), refresh `auto_snapshot` and remind the agent to save a concise `progress.md` (without overwriting user/agent notes).
4. After compaction, deliver **once** (idempotent per compaction ID/seq, surviving restarts, honoring `skip-once` and root equality) either the bounded recovery block (`progress.md` + redacted snapshot) or a fixed read-only `resume` command.

Pull requests adding tested adapters for other frontends are welcome — please include synthetic isolation, root-mismatch, one-shot skip, cancellation, oversized-line, and redaction tests.

## Security & license

See [SECURITY.md](SECURITY.md) for local-only guarantees and known redaction limits. Released under the [MIT License](LICENSE).
