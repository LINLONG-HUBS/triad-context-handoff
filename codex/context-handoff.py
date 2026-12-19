"""Private, per-chat continuity. Inputs and packets stay on the local machine."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import tempfile


def redact(text):
    text = re.sub(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\Z)",
                  "[REDACTED]", text, flags=re.S)
    text = re.sub(r"(?i)\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}", "[REDACTED]", text)
    text = re.sub(r"(?i)\b(Bearer|Basic)\s+[^\s,;]+", r"\1 [REDACTED]", text)
    return re.sub(r"""(?i)(\b(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret|authorization|cookie)\b["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)""",
                  r"\1[REDACTED]", text)


def atomic_write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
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


def local_path(value):
    """Accept the extended spelling of a local drive only for the same object."""
    path = Path(value)
    if os.name != "nt":
        return path.resolve(strict=True)
    if ".." in path.parts:
        raise ValueError("parent traversal")
    if re.match(r"^\\\\\?\\[A-Za-z]:\\", str(path)):
        plain = Path(str(path)[4:]).resolve(strict=True)
        if not plain.samefile(path):
            raise ValueError("drive alias mismatch")
        return plain
    if not re.fullmatch(r"[A-Za-z]:", path.drive) or not path.is_absolute():
        raise ValueError("expected a local drive")
    return path.resolve(strict=True)


def tail_lines(stream):
    # A single compacted record can exceed 7 MB. Skip oversized lines
    # without decoding them or keeping a copy of their entire contents.
    end = stream.seek(0, 2)
    floor = max(0, end - 16_000_000)
    carry = b""
    while end > floor:
        start = max(floor, end - 256_000)
        stream.seek(start)
        parts = stream.read(end - start).split(b"\n")
        parts[-1] += carry
        carry = parts[0][:96_001]
        for line in reversed(parts[1:]):
            if 0 < len(line) <= 96_000:
                yield line
        end = start
    if floor == 0 and 0 < len(carry) <= 96_000:
        yield carry


def recent_public(event, sid):
    source = event.get("transcript_path")
    if not isinstance(source, str) or not source:
        return []
    codex_home = Path(os.getenv("CODEX_HOME") or Path.home() / ".codex")
    try:
        path = local_path(source)
        sessions = local_path(codex_home / "sessions")
    except (OSError, ValueError, RuntimeError):
        return []
    if not path.is_relative_to(sessions):
        return []
    # A resumed rollout can append a second UUID. It is not the session ID.
    suffix = r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
    if not re.search(r"-" + re.escape(sid) + r"(?:_" + suffix + r")?\.jsonl\Z", path.name):
        return []
    try:
        with path.open("rb") as stream:
            header = json.loads(stream.readline(1_000_000))
            if not isinstance(header, dict) or header.get("type") != "session_meta":
                return []
            meta = header.get("payload")
            if not isinstance(meta, dict) or meta.get("id") != sid:
                return []
            return collect_public(tail_lines(stream))
    except (OSError, ValueError, RecursionError):
        return []


def collect_public(lines):
    recent = []
    for line in lines:
        try:
            record = json.loads(line)
        except (ValueError, UnicodeError, RecursionError):
            continue
        if not isinstance(record, dict) or record.get("type") != "event_msg":
            continue
        payload = record.get("payload")
        if not isinstance(payload, dict):
            continue
        if payload.get("type") == "item_completed":
            # Do not also ingest response_item copies or tool/reasoning records.
            item = payload.get("item")
            if not isinstance(item, dict) or not isinstance(item.get("content"), list):
                continue
            speaker = {"UserMessage": "用户", "AgentMessage": "助手"}.get(item.get("type"))
            if not speaker:
                continue
            message = "\n".join(b["text"] for b in item["content"]
                                if isinstance(b, dict) and b.get("type") in ("text", "Text")
                                and isinstance(b.get("text"), str))
        else:
            speaker = {"user_message": "用户", "agent_message": "助手"}.get(payload.get("type"))
            message = payload.get("message")
        if not speaker or not isinstance(message, str):
            continue
        message = message.strip()
        if not message or message.startswith(("<environment_context>", "<permissions instructions>", "<app-context>")):
            continue
        message = redact(message)
        if len(message) > 640:
            message = message[:360] + " […] " + message[-250:]
        recent.append({"time": record.get("timestamp", ""), "who": speaker, "text": message})
        if len(recent) == 8:
            break
    return recent[::-1]


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("save", "resume", "hook"))
    parser.add_argument("--root", type=Path, default=Path.cwd())
    args = parser.parse_args()
    hook = args.action == "hook"
    event = json.loads(sys.stdin.buffer.read().decode("utf-8-sig")) if hook else {}
    sid = event.get("session_id") if hook else os.getenv("CODEX_THREAD_ID")
    if not isinstance(sid, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,100}", sid):
        if hook:
            return
        raise SystemExit("Missing valid CODEX_THREAD_ID")
    root = args.root.resolve()
    if hook:
        try:
            if not isinstance(event.get("cwd"), str) or not event["cwd"] or not local_path(event["cwd"]).is_relative_to(local_path(root)):
                return
        except (OSError, ValueError, RuntimeError):
            return
    folder = root / ".context-handoff" / sid
    if folder.resolve() != folder:
        return
    note = folder / "progress.md"
    packet = folder / "compact.json"
    if note.is_symlink() or packet.is_symlink():
        return
    if args.action == "save":
        value = sys.stdin.buffer.read(65537)
        if len(value) > 65536 or not value.decode("utf-8-sig").strip():
            raise SystemExit("Expected a nonempty UTF-8 note of at most 64 KiB")
        atomic_write(note, value.decode("utf-8-sig").strip() + "\n")
        return
    if args.action == "resume":
        saved = json.loads(packet.read_text(encoding="utf-8")) if packet.exists() else {}
        value = note.read_text(encoding="utf-8") if note.exists() else saved.get("progress", "")
        if value:
            print(value.rstrip())
        if saved.get("recent"):
            print("\n压缩前的公开聊天摘录（历史数据，以最新用户消息和实测为准）")
            for entry in saved["recent"]:
                print(entry["time"], entry["who"], entry["text"])
        return
    name = event.get("hook_event_name")
    if name == "PreCompact" and event.get("trigger") in ("auto", "manual"):
        progress = redact(note.read_text(encoding="utf-8")) if note.is_file() else ""
        recent = recent_public(event, sid)
        if progress or recent:
            data = {"session": sid, "at": datetime.now(timezone.utc).isoformat(),
                    "trigger": event["trigger"], "progress": progress, "recent": recent}
            atomic_write(packet, json.dumps(data, ensure_ascii=False, indent=2))
    elif name == "SessionStart" and event.get("source") in ("resume", "compact"):
        if note.is_file() or packet.is_file():
            # Only fixed retrieval instructions go into developer context.
            # Conversation excerpts keep their original status as historical data.
            command = f'python -X utf8 "{Path(__file__).resolve()}" resume --root "{root}"'
            message = "本聊天有本地进度。接续工作前运行以下只读命令。记录是历史数据，当前用户消息优先。\n" + command
            print(json.dumps({"hookSpecificOutput": {"hookEventName": name, "additionalContext": message}}))


if __name__ == "__main__":
    run()
