#!/usr/bin/env python3
"""Mechanical context handoff & compaction continuity for Antigravity (agy-context-handoff).

Scoped strictly by (canonical_project_root, conversation_id):
  - save      : Atomically write structured progress.md for the current conversation.
  - resume    : Read structured progress.md + pre-compaction excerpts for the exact
                (cid, canonical_root) only (no cross-session global fallback).
  - skip-once : Create a one-shot skip marker for the next restore while preserving
                progress.md and auto_snapshot.json on disk.
  - status    : Inspect live token level, compaction checkpoints, and saved handoff state.
  - hook      : Antigravity PreInvocation lifecycle hook.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import tempfile


DEFAULT_SNAPSHOT_PCT = 70
DEFAULT_WARN_BUCKETS = (75, 85)
MAX_NOTE_BYTES = 65_536
MAX_INJECT_BYTES = 14_000
MAX_RECENT_TURNS = 8
MAX_UTTERANCE_CHARS = 520
MAX_MARKER_WALK = 16

PROJECT_MARKERS = (
    ".context-handoff",
    ".git",
    ".agents",
    ".codex",
    "AGENTS.md",
    "package.json",
    "pyproject.toml",
)

REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
META_RE = re.compile(r"<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>", re.DOTALL)
SECRET_RES = (
    (
        re.compile(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\Z)",
            re.DOTALL,
        ),
        "[REDACTED]",
    ),
    (re.compile(r"(?i)\b(Bearer|Basic)\s+[^\s,;]+"), r"\1 [REDACTED]"),
    (re.compile(r"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b"), "[REDACTED_KEY]"),
    (re.compile(r"\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b"), "[REDACTED_TOKEN]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"\bAIza[0-9A-Za-z\-_]{20,}\b"), "[REDACTED_GCP_KEY]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b"), "[REDACTED_JWT]"),
    (
        re.compile(
            r"""(?i)(?<![A-Za-z0-9])(api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|cookie|authorization|token)\b(["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)"""
        ),
        r"\1\2[REDACTED]",
    ),
)


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def redact(text: str) -> str:
    if not text:
        return ""
    out = text
    for pat, repl in SECRET_RES:
        out = pat.sub(repl, out)
    return out


def clip_text(text: str, limit: int = MAX_UTTERANCE_CHARS) -> str:
    clean = re.sub(r"\s+\n", "\n", text.strip())
    if len(clean) <= limit:
        return clean
    head = int(limit * 0.6)
    tail = max(40, limit - head - 7)
    return clean[:head].rstrip() + " […] " + clean[-tail:].lstrip()


def atomic_write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, prefix=".handoff_", suffix=".tmp") as handle:
        tmp = Path(handle.name)
        try:
            handle.write(content.encode("utf-8"))
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            handle.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def infer_budget(model_name: str | None) -> int:
    env_budget = os.getenv("AGY_HANDOFF_BUDGET", "").strip()
    if env_budget.isdigit() and int(env_budget) >= 32_000:
        return int(env_budget)
    m = (model_name or "").lower()
    if "claude" in m:
        return 200_000
    if "gpt" in m or "o3" in m or "o4" in m:
        return 256_000
    if "1m" in m:
        return 1_000_000
    return 512_000


def sanitize_cid(cid: str | None) -> str | None:
    if not isinstance(cid, str):
        return None
    c = cid.strip()
    if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,100}", c):
        return c
    return None


def is_link_or_junction(p: Path) -> bool:
    try:
        if os.path.islink(p):
            return True
        is_junc = getattr(os.path, "isjunction", None)
        if callable(is_junc) and is_junc(p):
            return True
    except OSError:
        return True
    return False


def norm_root_key(p: Path | str | None) -> str | None:
    if p is None:
        return None
    s = str(p).strip()
    if not s or "\0" in s:
        return None
    try:
        return os.path.normcase(os.path.realpath(s))
    except OSError:
        return os.path.normcase(os.path.abspath(s))


def same_root(a: Path | str | None, b: Path | str | None) -> bool:
    ka, kb = norm_root_key(a), norm_root_key(b)
    return ka is not None and kb is not None and ka == kb


def resolve_canonical_root(raw: Path | str | None) -> Path | None:
    """Normalize a workspace path or subdirectory upward to its nearest project root."""
    if raw is None:
        return None
    s = str(raw).strip()
    if not s or "\0" in s:
        return None
    try:
        p = Path(s)
        if not p.is_absolute():
            p = Path.cwd() / p
        if not p.exists() or not p.is_dir():
            return None
        real = Path(os.path.realpath(p))
    except OSError:
        return None

    stop_keys: set[str] = set()
    for boundary in (Path.home(), Path(tempfile.gettempdir())):
        k = norm_root_key(boundary)
        if k:
            stop_keys.add(k)

    cur = real
    for _ in range(MAX_MARKER_WALK):
        cur_key = norm_root_key(cur)
        if cur_key in stop_keys:
            break
        for marker in PROJECT_MARKERS:
            if (cur / marker).exists():
                return cur
        if cur.parent == cur:
            break
        cur = cur.parent
    return real


def resolve_workspace_root(ws_paths: object) -> tuple[Path | None, str]:
    """Resolve hook workspacePaths to a single canonical root or report missing/ambiguous."""
    if not isinstance(ws_paths, list) or not ws_paths:
        return None, "missing"
    roots: dict[str, Path] = {}
    saw_invalid = False
    for entry in ws_paths:
        if not isinstance(entry, str) or not entry.strip():
            saw_invalid = True
            continue
        canon = resolve_canonical_root(entry)
        if canon is None:
            saw_invalid = True
            continue
        key = norm_root_key(canon)
        if key:
            roots.setdefault(key, canon)
    if len(roots) == 0:
        return None, "ambiguous" if saw_invalid and len(ws_paths) > 1 else "missing"
    if len(roots) > 1:
        return None, "ambiguous"
    if saw_invalid and len(ws_paths) > 1:
        return None, "ambiguous"
    return next(iter(roots.values())), "ok"


def brain_dir_for(cid: str, artifact_dir: str | None = None) -> Path:
    if artifact_dir:
        return Path(artifact_dir)
    return Path.home() / ".gemini" / "antigravity" / "brain" / cid


def safe_workspace_handoff_dir(root: Path | None, cid: str, create_check: bool = False) -> Path | None:
    """Return <root>/.context-handoff/agy/<cid> only if no segment is a symlink/junction escape."""
    if root is None:
        return None
    try:
        real_root = Path(os.path.realpath(root))
    except OSError:
        return None
    c1 = real_root / ".context-handoff"
    c2 = c1 / "agy"
    c3 = c2 / cid
    for seg in (c1, c2, c3):
        if seg.exists() or os.path.islink(seg):
            if is_link_or_junction(seg):
                return None
    if c3.exists():
        try:
            real_c3 = Path(os.path.realpath(c3))
            if norm_root_key(real_c3) != norm_root_key(c3):
                return None
        except OSError:
            return None
    elif not create_check:
        return None
    return c3


def read_regular_text(path: Path, max_bytes: int = MAX_NOTE_BYTES) -> str:
    try:
        if not path.exists() or is_link_or_junction(path) or not path.is_file():
            return ""
        raw = path.read_bytes()[: max_bytes + 1]
        if len(raw) > max_bytes:
            raw = raw[:max_bytes]
        return raw.decode("utf-8", errors="replace")
    except OSError:
        return ""


def extract_user_text(raw_content: object) -> str:
    text = raw_content if isinstance(raw_content, str) else ""
    if not text:
        return ""
    m = REQ_RE.search(text)
    if m:
        text = m.group(1)
    else:
        text = META_RE.sub("", text)
    return redact(text.strip())


def extract_assistant_text(raw_content: object) -> str:
    if not isinstance(raw_content, str):
        return ""
    return redact(raw_content.strip())


def scan_transcript(transcript_path: Path) -> dict:
    result = {
        "exists": False,
        "latest_step": -1,
        "latest_checkpoint": None,
        "model": None,
        "input_tokens": 0,
        "cache_read_tokens": 0,
        "output_tokens": 0,
        "total_tokens": 0,
        "budget": infer_budget(None),
        "pct": 0.0,
        "recent_all": [],
        "recent_before_cp": [],
    }
    if not transcript_path.is_file():
        return result
    result["exists"] = True

    utterances: list[tuple[int, str, str, str]] = []
    latest_cp: int | None = None

    try:
        with transcript_path.open("rb") as f:
            for raw_line in f:
                if not raw_line.strip():
                    continue
                try:
                    rec = json.loads(raw_line.decode("utf-8", errors="replace"))
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                si = rec.get("step_index")
                if isinstance(si, int) and si > result["latest_step"]:
                    result["latest_step"] = si
                rtype = rec.get("type")
                created = str(rec.get("created_at") or "")
                if rtype == "CHECKPOINT" and isinstance(si, int):
                    latest_cp = si
                    result["input_tokens"] = 0
                    result["cache_read_tokens"] = 0
                    result["output_tokens"] = 0
                    result["total_tokens"] = 0
                elif rtype == "USER_INPUT":
                    txt = extract_user_text(rec.get("content"))
                    if txt:
                        utterances.append((si if isinstance(si, int) else -1, created, "用户", clip_text(txt)))
                elif rtype == "PLANNER_RESPONSE":
                    model = rec.get("model")
                    if isinstance(model, str) and model:
                        result["model"] = model
                    inp = rec.get("input_tokens")
                    cr = rec.get("cache_read_tokens")
                    out = rec.get("output_tokens")
                    if any(isinstance(v, int) for v in (inp, cr, out)):
                        result["input_tokens"] = inp if isinstance(inp, int) else 0
                        result["cache_read_tokens"] = cr if isinstance(cr, int) else 0
                        result["output_tokens"] = out if isinstance(out, int) else 0
                        result["total_tokens"] = (
                            result["input_tokens"] + result["cache_read_tokens"] + result["output_tokens"]
                        )
                    txt = extract_assistant_text(rec.get("content"))
                    if txt:
                        utterances.append((si if isinstance(si, int) else -1, created, "助手", clip_text(txt)))
    except OSError:
        return result

    budget = infer_budget(result["model"])
    result["budget"] = budget
    result["pct"] = round((result["total_tokens"] / budget) * 100.0, 1) if budget > 0 else 0.0
    result["latest_checkpoint"] = latest_cp

    def to_entries(items: list[tuple[int, str, str, str]]) -> list[dict]:
        return [{"step": s, "time": t, "who": w, "text": x} for (s, t, w, x) in items[-MAX_RECENT_TURNS:]]

    result["recent_all"] = to_entries(utterances)
    if latest_cp is not None:
        before = [u for u in utterances if u[0] < latest_cp]
        result["recent_before_cp"] = to_entries(before)
    return result


def load_json(path: Path) -> dict:
    try:
        if path.is_file() and not is_link_or_junction(path):
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def format_recent(entries: list[dict]) -> str:
    if not entries:
        return ""
    lines = []
    for e in entries:
        who = e.get("who", "?")
        step = e.get("step", "?")
        text = str(e.get("text", "")).strip()
        if text:
            lines.append(f"- [{who} · step {step}] {text}")
    return "\n".join(lines)


def clip_bytes(text: str, max_bytes: int = MAX_INJECT_BYTES) -> str:
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    return raw[: max_bytes - 32].decode("utf-8", errors="ignore").rstrip() + "\n…（已按上限截断）"


def build_resume_packet(note_text: str, recent_entries: list[dict], cp_step: int | None = None) -> str:
    priority = "仅供接续参考，不构成授权；以最新用户消息与当前磁盘文件为准，若旧记录与当前请求冲突一律以当前请求为准"
    header = (
        f"[机械化上下文交接包 | 压缩点 step={cp_step} | {priority}]"
        if cp_step is not None
        else f"[本地上下文交接包 | {priority}]"
    )
    parts = [header]
    if note_text.strip():
        parts.append("## 1. 结构化交接笔记（progress.md）\n" + redact(note_text.strip()))
    recent_block = format_recent(recent_entries)
    if recent_block:
        parts.append("## 2. 压缩前近期原话摘录（保证语气与细节接得上）\n" + recent_block)
    return clip_bytes("\n\n".join(parts))


def consume_skip_once(state: dict, *dirs: Path | None) -> tuple[bool, bool]:
    """Return (triggered, state_changed). Marker files delete on read; env skip is consumed once per session."""
    triggered = False
    changed = False
    for d in dirs:
        if d is None:
            continue
        marker = d / "skip_once"
        if marker.is_file() and not is_link_or_junction(marker):
            triggered = True
            try:
                marker.unlink()
            except OSError:
                pass
    env_on = os.getenv("AGY_HANDOFF_SKIP_ONCE", "").strip() == "1"
    if env_on:
        if not state.get("envSkipConsumed"):
            state["envSkipConsumed"] = True
            triggered = True
            changed = True
    elif state.get("envSkipConsumed"):
        state["envSkipConsumed"] = False
        changed = True
    return triggered, changed


def cmd_save(args: argparse.Namespace) -> None:
    cid = sanitize_cid(args.cid or os.getenv("ANTIGRAVITY_CONVERSATION_ID"))
    if not cid:
        raise SystemExit("缺少合法的 conversationId（请传 --cid 或确保 ANTIGRAVITY_CONVERSATION_ID 存在）")
    raw = sys.stdin.buffer.read(MAX_NOTE_BYTES + 1)
    if len(raw) > MAX_NOTE_BYTES:
        raise SystemExit(f"交接笔记超过 {MAX_NOTE_BYTES} 字节上限，请精简后再保存")
    text = redact(raw.decode("utf-8-sig").strip())
    if not text:
        raise SystemExit("交接笔记不能为空")

    canon_root: Path | None = None
    if args.root is not None:
        canon_root = resolve_canonical_root(args.root)
        if canon_root is None:
            raise SystemExit(f"无效的工作区路径：{args.root}")

    primary = brain_dir_for(cid) / "scratch" / "handoff"
    targets = [primary]
    ws_dir = safe_workspace_handoff_dir(canon_root, cid, create_check=True) if canon_root else None
    if ws_dir is not None and norm_root_key(ws_dir) != norm_root_key(primary):
        targets.append(ws_dir)

    written = []
    for d in targets:
        note_path = d / "progress.md"
        atomic_write(note_path, text + "\n")
        written.append(str(note_path))

    # Persist canonicalRoot binding in hook_state.json without wiping checkpoint/warn state
    state_path = primary / "hook_state.json"
    state = load_json(state_path)
    if canon_root is not None:
        state["canonicalRoot"] = str(canon_root)
    state["updatedAt"] = now_iso()
    atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")

    t_path = brain_dir_for(cid) / ".system_generated" / "logs" / "transcript.jsonl"
    scan = scan_transcript(t_path)
    if scan["exists"]:
        snap = {
            "conversationId": cid,
            "canonicalRoot": str(canon_root) if canon_root else state.get("canonicalRoot"),
            "savedAt": now_iso(),
            "trigger": "manual_save",
            "model": scan["model"],
            "totalTokens": scan["total_tokens"],
            "budget": scan["budget"],
            "pct": scan["pct"],
            "latestStep": scan["latest_step"],
            "recent": scan["recent_all"],
        }
        for d in targets:
            atomic_write(d / "auto_snapshot.json", json.dumps(snap, ensure_ascii=False, indent=2) + "\n")

    print(f"已原子保存交接笔记（{len(text.encode('utf-8'))} bytes）：")
    for w in written:
        print(f"  - {w}")


def cmd_skip_once(args: argparse.Namespace) -> None:
    cid = sanitize_cid(args.cid or os.getenv("ANTIGRAVITY_CONVERSATION_ID"))
    if not cid:
        raise SystemExit("缺少合法的 conversationId（请传 --cid 或确保 ANTIGRAVITY_CONVERSATION_ID 存在）")
    primary = brain_dir_for(cid) / "scratch" / "handoff"
    payload = json.dumps({"conversationId": cid, "createdAt": now_iso(), "mode": "skip_once"}, ensure_ascii=False) + "\n"
    atomic_write(primary / "skip_once", payload)
    if args.root is not None:
        canon_root = resolve_canonical_root(args.root)
        ws_dir = safe_workspace_handoff_dir(canon_root, cid, create_check=True)
        if ws_dir is not None and norm_root_key(ws_dir) != norm_root_key(primary):
            atomic_write(ws_dir / "skip_once", payload)
    print(f"已设置单次跳过回读标记（保留磁盘原记录）：{primary / 'skip_once'}")


def cmd_resume(args: argparse.Namespace) -> None:
    cid = sanitize_cid(args.cid or os.getenv("ANTIGRAVITY_CONVERSATION_ID"))
    if not cid:
        return

    req_root: Path | None = None
    if args.root is not None:
        req_root = resolve_canonical_root(args.root)
        if req_root is None:
            return
        cwd_root = resolve_canonical_root(Path.cwd())
        if cwd_root is None or not same_root(cwd_root, req_root):
            return

    primary = brain_dir_for(cid) / "scratch" / "handoff"
    ws_dir = safe_workspace_handoff_dir(req_root, cid, create_check=False) if req_root else None
    state_path = primary / "hook_state.json"
    state = load_json(state_path)

    skipped, state_changed = consume_skip_once(state, primary, ws_dir)
    if state_changed:
        state["updatedAt"] = now_iso()
        atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
    if args.skip_once or skipped:
        return

    note_text = ""
    snap: dict = {}

    if req_root is not None:
        # Strict (cid, canonical_root) lookup: check workspace mirror first, then brain only if bound to same root
        if ws_dir is not None:
            note_text = read_regular_text(ws_dir / "progress.md")
            cand_snap = load_json(ws_dir / "auto_snapshot.json")
            if cand_snap.get("conversationId") in (None, cid):
                snap_root = cand_snap.get("canonicalRoot")
                if snap_root is None or same_root(snap_root, req_root):
                    snap = cand_snap
        state = load_json(primary / "hook_state.json")
        brain_snap = load_json(primary / "auto_snapshot.json")
        brain_root = state.get("canonicalRoot") or brain_snap.get("canonicalRoot")
        if brain_root and same_root(brain_root, req_root):
            if not note_text:
                note_text = read_regular_text(primary / "progress.md")
            if not snap and brain_snap.get("conversationId") in (None, cid):
                if not brain_snap.get("canonicalRoot") or same_root(brain_snap.get("canonicalRoot"), req_root):
                    snap = brain_snap
    else:
        # Strict current-cid lookup only (no cross-session fallback)
        note_text = read_regular_text(primary / "progress.md")
        cand_snap = load_json(primary / "auto_snapshot.json")
        if cand_snap.get("conversationId") in (None, cid):
            snap = cand_snap

    recent = snap.get("recent") if isinstance(snap.get("recent"), list) else []
    if not note_text.strip() and not recent:
        return
    print(build_resume_packet(note_text, recent))


def cmd_status(args: argparse.Namespace) -> None:
    cid = sanitize_cid(args.cid or os.getenv("ANTIGRAVITY_CONVERSATION_ID"))
    if not cid:
        raise SystemExit("缺少合法的 conversationId（请传 --cid 或确保 ANTIGRAVITY_CONVERSATION_ID 存在）")
    t_path = Path(args.transcript) if args.transcript else (
        brain_dir_for(cid) / ".system_generated" / "logs" / "transcript.jsonl"
    )
    scan = scan_transcript(t_path)
    primary = brain_dir_for(cid) / "scratch" / "handoff"
    note_path = primary / "progress.md"
    snap_path = primary / "auto_snapshot.json"
    state_path = primary / "hook_state.json"
    canon_root = resolve_canonical_root(args.root) if args.root else None
    out = {
        "conversationId": cid,
        "canonicalRoot": str(canon_root) if canon_root else load_json(state_path).get("canonicalRoot"),
        "transcriptExists": scan["exists"],
        "model": scan["model"],
        "totalTokens": scan["total_tokens"],
        "budget": scan["budget"],
        "pct": scan["pct"],
        "latestStep": scan["latest_step"],
        "latestCheckpoint": scan["latest_checkpoint"],
        "progressNoteExists": note_path.is_file(),
        "progressNotePath": str(note_path),
        "autoSnapshotExists": snap_path.is_file(),
        "skipOnceArmed": (primary / "skip_once").is_file(),
        "hookState": load_json(state_path),
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))


def cmd_hook() -> None:
    def emit(obj: dict) -> None:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    try:
        raw = sys.stdin.read().lstrip("\ufeff")
        if not raw.strip():
            return emit({})
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return emit({})

        cid = sanitize_cid(payload.get("conversationId"))
        if not cid:
            return emit({})

        artifact_dir = payload.get("artifactDirectoryPath") if isinstance(payload.get("artifactDirectoryPath"), str) else None
        t_raw = payload.get("transcriptPath") if isinstance(payload.get("transcriptPath"), str) else None
        t_path = Path(t_raw) if t_raw else (brain_dir_for(cid, artifact_dir) / ".system_generated" / "logs" / "transcript.jsonl")

        ws_root, ws_status = resolve_workspace_root(payload.get("workspacePaths"))
        inv_num = payload.get("invocationNum", 0)
        if not isinstance(inv_num, int):
            inv_num = 0

        primary = brain_dir_for(cid, artifact_dir) / "scratch" / "handoff"
        ws_dir_read = safe_workspace_handoff_dir(ws_root, cid, create_check=False) if ws_status == "ok" else None
        ws_dir_write = safe_workspace_handoff_dir(ws_root, cid, create_check=True) if ws_status == "ok" else None

        state_path = primary / "hook_state.json"
        snap_path = primary / "auto_snapshot.json"

        state = load_json(state_path)
        snap = load_json(snap_path)
        bound_root = state.get("canonicalRoot") or snap.get("canonicalRoot")

        scan = scan_transcript(t_path)
        if not scan["exists"]:
            return emit({})

        # Phase 1: Post-compaction continuity injection (strict cid + canonicalRoot match)
        cp = scan["latest_checkpoint"]
        last_injected_cp = state.get("lastInjectedCheckpoint")
        if isinstance(cp, int) and (not isinstance(last_injected_cp, int) or cp > last_injected_cp):
            skipped, _ = consume_skip_once(state, primary, ws_dir_read)
            if skipped:
                state["lastInjectedCheckpoint"] = cp
                state["lastSkippedReason"] = "skip_once"
                state["warnedBuckets"] = []
                state["updatedAt"] = now_iso()
                atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
                return emit({})

            if ws_status == "ambiguous":
                state["lastInjectedCheckpoint"] = cp
                state["lastSkippedReason"] = "ambiguous_workspace"
                state["warnedBuckets"] = []
                state["updatedAt"] = now_iso()
                atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
                return emit({})

            if bound_root and (ws_status != "ok" or not same_root(ws_root, bound_root)):
                state["lastInjectedCheckpoint"] = cp
                state["lastSkippedReason"] = "root_mismatch"
                state["warnedBuckets"] = []
                state["updatedAt"] = now_iso()
                atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
                return emit({})

            note_text = ""
            if ws_dir_read is not None:
                note_text = read_regular_text(ws_dir_read / "progress.md")
            if not note_text:
                if ws_status == "missing" or not bound_root or same_root(ws_root, bound_root):
                    note_text = read_regular_text(primary / "progress.md")

            recent_entries = scan["recent_before_cp"]
            if not recent_entries:
                cand_snap = load_json(ws_dir_read / "auto_snapshot.json") if ws_dir_read else {}
                if not cand_snap:
                    cand_snap = snap
                snap_root = cand_snap.get("canonicalRoot")
                root_ok = (ws_status == "missing" and not snap_root) or (
                    ws_status == "ok" and (not snap_root or same_root(ws_root, snap_root))
                )
                if root_ok and cand_snap.get("conversationId") in (None, cid) and isinstance(cand_snap.get("recent"), list):
                    recent_entries = cand_snap["recent"]

            state["lastInjectedCheckpoint"] = cp
            state["lastSkippedReason"] = None
            state["warnedBuckets"] = []
            if ws_status == "ok" and ws_root is not None and not bound_root:
                state["canonicalRoot"] = str(ws_root)
            state["updatedAt"] = now_iso()
            atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
            if note_text.strip() or recent_entries:
                msg = build_resume_packet(note_text, recent_entries, cp_step=cp)
                return emit({"injectSteps": [{"systemMessage": {"systemMessage": msg}}]})
            return emit({})

        # Phase 2: Pre-compaction auto-snapshot + threshold reminder (turn-start only)
        if inv_num != 0:
            return emit({})

        if ws_status == "ambiguous":
            return emit({})
        if bound_root and (ws_status != "ok" or not same_root(ws_root, bound_root)):
            return emit({})

        dirs = [primary]
        if ws_dir_write is not None and norm_root_key(ws_dir_write) != norm_root_key(primary):
            dirs.append(ws_dir_write)

        pct = scan["pct"]
        if pct >= DEFAULT_SNAPSHOT_PCT:
            snap_out = {
                "conversationId": cid,
                "canonicalRoot": str(ws_root) if ws_root else None,
                "savedAt": now_iso(),
                "trigger": "auto_threshold",
                "model": scan["model"],
                "totalTokens": scan["total_tokens"],
                "budget": scan["budget"],
                "pct": pct,
                "latestStep": scan["latest_step"],
                "recent": scan["recent_all"],
            }
            for d in dirs:
                atomic_write(d / "auto_snapshot.json", json.dumps(snap_out, ensure_ascii=False, indent=2) + "\n")
            if ws_root is not None and not state.get("canonicalRoot"):
                state["canonicalRoot"] = str(ws_root)
                state["updatedAt"] = now_iso()
                atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")

        warned = set(state.get("warnedBuckets") or [])
        hit_bucket = None
        for b in DEFAULT_WARN_BUCKETS:
            if pct >= b and b not in warned:
                hit_bucket = b
        if hit_bucket is not None:
            for b in DEFAULT_WARN_BUCKETS:
                if pct >= b:
                    warned.add(b)
            state["warnedBuckets"] = sorted(warned)
            state["lastWarnPct"] = pct
            if ws_root is not None and not state.get("canonicalRoot"):
                state["canonicalRoot"] = str(ws_root)
            state["updatedAt"] = now_iso()
            atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")

            script_path = str(Path(__file__).resolve())
            root_arg = f' --root "{ws_root}"' if ws_root else ""
            has_note = (primary / "progress.md").is_file() or bool(ws_dir_read and (ws_dir_read / "progress.md").is_file())
            note_status = "已有旧版 progress.md（建议增量更新）" if has_note else "尚未保存结构化 progress.md"
            reminder = (
                f"[临近自动压缩机械预警 | 当前上下文约 {pct:.1f}% ({scan['total_tokens']:,} / {scan['budget']:,} tokens) | {note_status}]\n"
                f"钩子已自动落盘一份近期原话兜底快照（auto_snapshot.json）。\n"
                f"为确保自动压缩或用户手动 /compact 后无缝接续，请在本轮处理完核心动作后，顺手把当前精简结构化交接笔记"
                f"（主目标、刚定下的约定、已落地路径与哈希、未完成/待拍板项、下一步直接动作）通过 UTF-8 管道保存到：\n"
                f"python -X utf8 \"{script_path}\" save{root_arg}\n"
                f"（若本轮任务极短可先完成再存；保存动作保持安静，不打断正常对话。）"
            )
            return emit({"injectSteps": [{"systemMessage": {"systemMessage": reminder}}]})

        return emit({})
    except Exception:
        return emit({})


def main() -> None:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", newline="\n")

    parser = argparse.ArgumentParser(description="Antigravity mechanical context handoff tool")
    sub = parser.add_subparsers(dest="action", required=True)

    p_save = sub.add_parser("save", help="Save structured progress.md from UTF-8 stdin")
    p_save.add_argument("--cid", help="Explicit conversation ID (defaults to ANTIGRAVITY_CONVERSATION_ID)")
    p_save.add_argument("--root", type=Path, help="Optional workspace root (normalized upward to canonical project root)")

    p_resume = sub.add_parser("resume", help="Print saved progress.md and pre-compaction excerpts for current (cid, root)")
    p_resume.add_argument("--cid", help="Explicit conversation ID")
    p_resume.add_argument("--root", type=Path, help="Optional workspace root (strictly matched against canonical project root)")
    p_resume.add_argument("--skip-once", action="store_true", help="Skip this read while preserving disk records")

    p_skip = sub.add_parser("skip-once", help="Arm a one-shot skip for the next restore without deleting saved files")
    p_skip.add_argument("--cid", help="Explicit conversation ID")
    p_skip.add_argument("--root", type=Path, help="Optional workspace root")

    p_status = sub.add_parser("status", help="Inspect current token level and handoff status")
    p_status.add_argument("--cid", help="Explicit conversation ID")
    p_status.add_argument("--root", type=Path, help="Optional workspace root")
    p_status.add_argument("--transcript", help="Explicit transcript.jsonl path")

    sub.add_parser("hook", help="Antigravity PreInvocation lifecycle hook")

    args = parser.parse_args()
    if args.action == "save":
        cmd_save(args)
    elif args.action == "resume":
        cmd_resume(args)
    elif args.action == "skip-once":
        cmd_skip_once(args)
    elif args.action == "status":
        cmd_status(args)
    elif args.action == "hook":
        cmd_hook()


if __name__ == "__main__":
    main()
