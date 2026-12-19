"""Synthetic tests for codex/context-handoff.py (plain/extended paths, 7.65MB lines, dual-UUID, isolation)."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

SCRIPT = Path(__file__).resolve().parents[1] / "codex" / "context-handoff.py"
PY = sys.executable


def main():
    sid = "11111111-1111-4111-8111-111111111111"
    other = "22222222-2222-4222-8222-222222222222"
    with tempfile.TemporaryDirectory() as tmp:
        wd = Path(tmp).resolve()
        home = wd / "private"
        logs = home / "sessions"
        logs.mkdir(parents=True)
        env = dict(os.environ, CODEX_HOME=str(home), CODEX_THREAD_ID=sid)

        def call(action, data="", **kw):
            if action == "hook":
                data = json.dumps({"session_id": sid, "cwd": str(wd), **kw})
            r = subprocess.run(
                [PY, "-I", "-B", "-X", "utf8", str(SCRIPT), action, "--root", str(wd)],
                input=data.encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                check=True,
                timeout=10,
            )
            return r.stdout.decode("utf-8")

        def ext(p: Path) -> str:
            return f"\\\\?\\{p}" if os.name == "nt" else str(p)

        def write_rollout(name, owner=sid, suffix="", big_compacted=False):
            p = logs / f"rollout-test-{name}{suffix}.jsonl"
            lines = [json.dumps({"type": "session_meta", "payload": {"id": owner}})]
            for i in range(6):
                lines.append(json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": f"U_{i}"}}))
            if big_compacted:
                lines.append(json.dumps({"type": "compacted", "payload": {"blob": "X" * 7_650_000}}))
            for i in range(8):
                item = {"type": "AgentMessage" if i % 2 else "UserMessage", "content": [{"type": "Text", "text": f"MOD_{i}"}]}
                lines.append(json.dumps({"type": "event_msg", "payload": {"type": "item_completed", "item": item}}))
            lines.append(json.dumps({"type": "event_msg", "payload": {"type": "item_completed", "item": {"type": "Reasoning", "content": [{"type": "Text", "text": "HIDDEN_REASON"}]}}}))
            lines.append(json.dumps({"type": "event_msg", "payload": {"type": "agent_message", "message": '{"api_key":"FAKE_KEY_999","password":"FAKE_PW_999"}'}}))
            p.write_text("\n".join(lines) + "\n", encoding="utf-8")
            return p

        packet = wd / ".context-handoff" / sid / "compact.json"
        call("save", "CODEX_PROGRESS_KEEP")

        # 1. Plain + extended paths + dual-UUID + 7.65MB compacted line + redaction
        src = write_rollout(sid, suffix=f"_{other}", big_compacted=True)
        for label, tp, cwd_val in (("plain", str(src), str(wd)), ("extended", ext(src), ext(wd))):
            call("hook", hook_event_name="PreCompact", trigger="auto", transcript_path=tp, cwd=cwd_val)
            pkt = json.loads(packet.read_text(encoding="utf-8"))
            texts = [m["text"] for m in pkt["recent"]]
            assert len(texts) == 8, (label, len(texts))
            assert "HIDDEN_REASON" not in str(pkt) and "FAKE_KEY_999" not in str(pkt) and "FAKE_PW_999" not in str(pkt)
            assert any(f"MOD_{k}" in texts for k in (4, 5, 6, 7))
            res = call("resume")
            assert "CODEX_PROGRESS_KEEP" in res and "MOD_7" in res

        # 2. SessionStart emits fixed read-only command only
        ss = json.loads(call("hook", hook_event_name="SessionStart", source="compact"))
        ctx = ss["hookSpecificOutput"]["additionalContext"]
        assert " resume --root " in ctx and "CODEX_PROGRESS_KEEP" not in ctx and "MOD_7" not in ctx

        # 3. Isolation: wrong meta id, wrong filename order, outside path
        for bad in (
            write_rollout(sid, owner=other),
            logs / f"rollout-test-{other}_{sid}.jsonl",
            wd / f"rollout-test-{sid}.jsonl",
        ):
            if not bad.exists():
                bad.write_text(json.dumps({"type": "session_meta", "payload": {"id": sid}}) + "\n", encoding="utf-8")
            call("hook", hook_event_name="PreCompact", trigger="manual", transcript_path=str(bad))
            assert json.loads(packet.read_text(encoding="utf-8"))["recent"] == []

        print("PASS codex tests (plain/extended/dual-UUID/7.65MB-line/redaction/isolation/fixed-SessionStart)")


if __name__ == "__main__":
    main()
