#!/usr/bin/env python3
"""Mechanical context handoff & compaction continuity for Antigravity (agy-context-handoff).

Supports:
  - save   : Atomically write structured progress.md for the current conversation.
  - resume : Read structured progress.md + pre-compaction verbatim excerpts.
  - status : Inspect live token level, compaction checkpoints, and saved handoff state.
  - hook   : Antigravity PreInvocation lifecycle hook:
             (1) Auto-snapshots verbatim dialogue when context >= snapshot_pct (70%).
             (2) Injects one-time idempotent reminders at warn thresholds (75% / 85%).
             (3) Automatically injects progress.md + pre-compaction verbatim dialogue
                 right after any auto or manual /compact CHECKPOINT.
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

REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
META_RE = re.compile(r"<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>", re.DOTALL)
SECRET_RES = (
    (re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\Z)", re.S), "[REDACTED_KEY]"),
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*"), "Bearer [REDACTED]"),
    (re.compile(r"(?i)\bBasic\s+[^\s,;]+"), "Basic [REDACTED]"),
    (re.compile(r"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b"), "[REDACTED_KEY]"),
    (re.compile(r"\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b"), "[REDACTED_TOKEN]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"\bAIza[0-9A-Za-z\-_]{20,}\b"), "[REDACTED_GCP_KEY]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b"), "[REDACTED_JWT]"),
    (re.compile(r"""(?i)(\b(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|passwd|secret|authorization|cookie)\b["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)"""), r"\1[REDACTED]"),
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


def brain_dir_for(cid: str, artifact_dir: str | None = None) -> Path:
    if artifact_dir:
        return Path(artifact_dir)
    return Path.home() / ".gemini" / "antigravity" / "brain" / cid


def handoff_dirs(cid: str, artifact_dir: str | None = None, root: Path | None = None) -> list[Path]:
    dirs = [brain_dir_for(cid, artifact_dir) / "scratch" / "handoff"]
    if root is not None:
        ws_dir = root.resolve() / ".context-handoff" / "agy" / cid
        if ws_dir.resolve() != dirs[0].resolve():
            dirs.append(ws_dir)
    return dirs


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
                        utterances.append((si if isinstance(si, int) else -1, created, "User", clip_text(txt)))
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
                        utterances.append((si if isinstance(si, int) else -1, created, "Assistant", clip_text(txt)))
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
        if path.is_file():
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
    header = (
        f"[机械化上下文交接包 | 压缩点 step={cp_step} | 仅供接续参考，以最新用户消息与当前磁盘文件为准]"
        if cp_step is not None
        else "[本地上下文交接包 | 仅供接续参考，以最新用户消息与当前磁盘文件为准]"
    )
    parts = [header]
    if note_text.strip():
        parts.append("## 1. 结构化交接笔记（progress.md）\n" + redact(note_text.strip()))
    recent_block = format_recent(recent_entries)
    if recent_block:
        parts.append("## 2. 压缩前近期原话摘录（保证语气与细节接得上）\n" + recent_block)
    return clip_bytes("\n\n".join(parts))


def resolve_latest_handoff(root: Path | None = None) -> tuple[str | None, Path | None]:
    candidates: list[tuple[float, str, Path]] = []
    search_bases: list[Path] = []
    if root is not None:
        search_bases.append(root.resolve() / ".context-handoff" / "agy")
    brain_root = Path.home() / ".gemini" / "antigravity" / "brain"
    if brain_root.is_dir():
        for child in brain_root.iterdir():
            h = child / "scratch" / "handoff"
            if h.is_dir():
                for f in (h / "progress.md", h / "auto_snapshot.json"):
                    if f.is_file():
                        candidates.append((f.stat().st_mtime, child.name, h))
                        break
    for base in search_bases:
        if base.is_dir():
            for child in base.iterdir():
                if child.is_dir():
                    for f in (child / "progress.md", child / "auto_snapshot.json"):
                        if f.is_file():
                            candidates.append((f.stat().st_mtime, child.name, child))
                            break
    if not candidates:
        return None, None
    candidates.sort(key=lambda x: x[0], reverse=True)
    _, cid, hdir = candidates[0]
    return cid, hdir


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

    written = []
    for d in handoff_dirs(cid, root=args.root):
        note_path = d / "progress.md"
        atomic_write(note_path, text + "\n")
        written.append(str(note_path))

    # Also capture an up-to-date verbatim snapshot alongside manual save
    t_path = brain_dir_for(cid) / ".system_generated" / "logs" / "transcript.jsonl"
    scan = scan_transcript(t_path)
    if scan["exists"]:
        snap = {
            "conversationId": cid,
            "savedAt": now_iso(),
            "trigger": "manual_save",
            "model": scan["model"],
            "totalTokens": scan["total_tokens"],
            "budget": scan["budget"],
            "pct": scan["pct"],
            "latestStep": scan["latest_step"],
            "recent": scan["recent_all"],
        }
        for d in handoff_dirs(cid, root=args.root):
            atomic_write(d / "auto_snapshot.json", json.dumps(snap, ensure_ascii=False, indent=2) + "\n")

    print(f"已原子保存交接笔记（{len(text.encode('utf-8'))} bytes）：")
    for w in written:
        print(f"  - {w}")


def cmd_resume(args: argparse.Namespace) -> None:
    cid = sanitize_cid(args.cid or os.getenv("ANTIGRAVITY_CONVERSATION_ID"))
    hdir: Path | None = None
    if not args.latest and cid:
        for cand in handoff_dirs(cid, root=args.root):
            if (cand / "progress.md").is_file() or (cand / "auto_snapshot.json").is_file():
                hdir = cand
                break
    if hdir is None:
        latest_cid, latest_dir = resolve_latest_handoff(root=args.root)
        if latest_dir is None:
            print("暂无可恢复的本地交接笔记。")
            return
        cid, hdir = latest_cid, latest_dir

    note_path = hdir / "progress.md"
    snap_path = hdir / "auto_snapshot.json"
    note_text = note_path.read_text(encoding="utf-8") if note_path.is_file() else ""
    snap = load_json(snap_path)
    recent = snap.get("recent") if isinstance(snap.get("recent"), list) else []
    print(build_resume_packet(note_text, recent))


def cmd_status(args: argparse.Namespace) -> None:
    cid = sanitize_cid(args.cid or os.getenv("ANTIGRAVITY_CONVERSATION_ID"))
    if not cid:
        raise SystemExit("缺少合法的 conversationId（请传 --cid 或确保 ANTIGRAVITY_CONVERSATION_ID 存在）")
    t_path = Path(args.transcript) if args.transcript else (
        brain_dir_for(cid) / ".system_generated" / "logs" / "transcript.jsonl"
    )
    scan = scan_transcript(t_path)
    hdir = handoff_dirs(cid, root=args.root)[0]
    note_path = hdir / "progress.md"
    snap_path = hdir / "auto_snapshot.json"
    state_path = hdir / "hook_state.json"
    out = {
        "conversationId": cid,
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

        ws_paths = payload.get("workspacePaths")
        ws_root = Path(ws_paths[0]) if isinstance(ws_paths, list) and ws_paths and isinstance(ws_paths[0], str) else None

        inv_num = payload.get("invocationNum", 0)
        if not isinstance(inv_num, int):
            inv_num = 0

        dirs = handoff_dirs(cid, artifact_dir=artifact_dir, root=ws_root)
        primary = dirs[0]
        state_path = primary / "hook_state.json"
        note_path = primary / "progress.md"
        snap_path = primary / "auto_snapshot.json"

        state = load_json(state_path)
        scan = scan_transcript(t_path)
        if not scan["exists"]:
            return emit({})

        # Phase 1: Post-compaction automatic continuity injection (highest priority, fires on any invocationNum once per checkpoint)
        cp = scan["latest_checkpoint"]
        last_injected_cp = state.get("lastInjectedCheckpoint")
        if isinstance(cp, int) and (not isinstance(last_injected_cp, int) or cp > last_injected_cp):
            note_text = note_path.read_text(encoding="utf-8") if note_path.is_file() else ""
            recent_entries = scan["recent_before_cp"]
            if not recent_entries:
                snap = load_json(snap_path)
                if isinstance(snap.get("recent"), list):
                    recent_entries = snap["recent"]
            state["lastInjectedCheckpoint"] = cp
            state["warnedBuckets"] = []
            state["updatedAt"] = now_iso()
            atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
            if note_text.strip() or recent_entries:
                msg = build_resume_packet(note_text, recent_entries, cp_step=cp)
                return emit({"injectSteps": [{"systemMessage": {"systemMessage": msg}}]})
            return emit({})

        # Phase 2: Pre-compaction auto-snapshot + threshold reminder (turn-start only: invocationNum == 0)
        if inv_num != 0:
            return emit({})

        pct = scan["pct"]
        if pct >= DEFAULT_SNAPSHOT_PCT:
            snap = {
                "conversationId": cid,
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
                atomic_write(d / "auto_snapshot.json", json.dumps(snap, ensure_ascii=False, indent=2) + "\n")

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
            state["updatedAt"] = now_iso()
            atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")

            script_path = str(Path(__file__).resolve())
            root_arg = f' --root "{ws_root}"' if ws_root else ""
            note_status = "已有旧版 progress.md（建议增量更新）" if note_path.is_file() else "尚未保存结构化 progress.md"
            reminder = (
                f"[临近自动压缩机械预警 | 当前上下文约 {pct:.1f}% ({scan['total_tokens']:,} / {scan['budget']:,} tokens) | {note_status}]\n"
                f"钩子已自动落盘一份近期原话兜底快照（auto_snapshot.json）。\n"
                f"为确保自动压缩或用户手动 /compact 后无缝接续，请在本轮处理完核心动作后，顺手把当前精简结构化交接笔记"
                f"（主目标、刚定下的约定、已落地路径、未完成项、下一步动作）通过 UTF-8 管道保存到：\n"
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
    p_save.add_argument("--root", type=Path, help="Optional workspace root to mirror .context-handoff/agy/<cid>/")

    p_resume = sub.add_parser("resume", help="Print saved progress.md and pre-compaction excerpts")
    p_resume.add_argument("--cid", help="Explicit conversation ID")
    p_resume.add_argument("--root", type=Path, help="Optional workspace root")
    p_resume.add_argument("--latest", action="store_true", help="Fallback to most recently updated handoff across chats")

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
    elif args.action == "status":
        cmd_status(args)
    elif args.action == "hook":
        cmd_hook()


if __name__ == "__main__":
    main()
