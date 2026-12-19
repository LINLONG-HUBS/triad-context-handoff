# Security & Redaction Boundaries

- **Local-only**: None of the adapters make network requests, upload transcripts, or depend on third-party packages.
- **Read-only toward host logs**: Session transcripts and `progress.md` files are never modified by the automatic hooks.
- **Secret redaction is best-effort**: Regex redaction masks common formats (`sk-*`, `gh*_`, `github_pat_*`, `AKIA*`, `AIza*`, JWTs, PEM private keys, `Bearer`/`Basic` headers, plain and quoted JSON `api_key`/`password`/`token`/`secret`/`cookie`/`authorization` fields) before writing snapshots. Do **not** intentionally paste real credentials into chat or `progress.md`.
- **Native engines are unaffected**: In DeepSeek Harness and Codex, the host's own compaction summarizer still receives raw session input as part of native compaction; these hooks only control their own snapshots and injected recovery blocks.
- **Path & link checks**:
  - Antigravity sanitizes `conversationId` and writes inside the session brain directory (plus optional `--root`).
  - DeepSeek Harness validates `realpath` containment (`realRel === rel`) and rejects symlinked files or out-of-workspace junctions.
  - Codex verifies `session_meta.payload.id`, checks `\\?\` extended local-drive paths with `samefile`, enforces `is_relative_to`, and skips symlinked targets.
- **No instruction injection escalation**: Recovered packets are explicitly labeled as historical continuity data, never as user authorization.
