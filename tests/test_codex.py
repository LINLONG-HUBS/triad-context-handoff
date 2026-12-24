"""Synthetic real-cwd tests for codex/context-handoff.py (canonical root, stale --root, skip-once, 7.65MB lines, dual-UUID, extended paths)."""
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
        base = Path(tmp).resolve()
        home = base / "private"
        logs = home / "sessions"
        proj_a = base / "projA"
        sub_a = proj_a / "work" / "deep"
        nested_sub = proj_a / "nested_proj"
        proj_b = base / "projB"
        for d in (logs, sub_a, nested_sub, proj_b):
            d.mkdir(parents=True)
        (proj_a / ".codex").mkdir()
        (nested_sub / ".git").mkdir()
        (proj_b / ".codex").mkdir()

        def call(action, run_cwd, root_arg=None, data="", sid_env=sid, extra_args=(), extra_env=None, check=True, **kw):
            env = dict(os.environ, CODEX_HOME=str(home))
            for k in ("CODEX_THREAD_ID", "CODEX_HANDOFF_SKIP_ONCE"):
                env.pop(k, None)
            if sid_env is not None:
                env["CODEX_THREAD_ID"] = sid_env
            if extra_env:
                env.update(extra_env)
            if action == "hook":
                payload = {"session_id": sid_env, "cwd": str(run_cwd), **kw}
                if payload["session_id"] is None:
                    payload.pop("session_id")
                data = json.dumps(payload)
            cmd = [PY, "-I", "-B", "-X", "utf8", str(SCRIPT), action]
            if root_arg is not None:
                cmd.extend(["--root", str(root_arg)])
            cmd.extend(extra_args)
            return subprocess.run(
                cmd,
                cwd=str(run_cwd),
                input=data.encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                check=check,
                timeout=15,
            )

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

        # 1. Save from real subdir normalizes to projA; mismatched save refused
        call("save", sub_a, data="CODEX_PROGRESS_KEEP")
        note_a = proj_a / ".context-handoff" / sid / "progress.md"
        assert note_a.is_file() and not (sub_a / ".context-handoff").exists()
        assert call("save", proj_b, root_arg=proj_a, data="BAD", check=False).returncode != 0

        # 2. Plain + extended paths + dual-UUID + 7.65MB compacted line + redaction
        src = write_rollout(sid, suffix=f"_{other}", big_compacted=True)
        for tp, cwd_val in ((str(src), str(sub_a)), (ext(src), ext(sub_a))):
            call("hook", sub_a, root_arg=proj_a, hook_event_name="PreCompact", trigger="auto", transcript_path=tp, cwd=cwd_val)
            pkt = json.loads((proj_a / ".context-handoff" / sid / "compact.json").read_text(encoding="utf-8"))
            assert len(pkt["recent"]) == 8 and pkt["canonical_root"] == str(proj_a)
            assert "HIDDEN_REASON" not in str(pkt) and "FAKE_KEY_999" not in str(pkt)

        # 3. Manual resume & SessionStart from real cwd A, sub, nested, B, stale --root, other/missing sid
        res_a = call("resume", proj_a).stdout.decode("utf-8")
        assert "CODEX_PROGRESS_KEEP" in res_a and "MOD_7" in res_a
        assert "CODEX_PROGRESS_KEEP" in call("resume", sub_a).stdout.decode("utf-8")
        assert call("resume", nested_sub).stdout.decode("utf-8").strip() == ""
        assert call("resume", proj_b).stdout.decode("utf-8").strip() == ""
        assert call("resume", proj_b, root_arg=proj_a).stdout.decode("utf-8").strip() == ""
        assert call("resume", proj_a, sid_env=other).stdout.decode("utf-8").strip() == ""
        assert call("resume", proj_a, sid_env=None).stdout.decode("utf-8").strip() == ""

        ss = json.loads(call("hook", sub_a, root_arg=proj_a, hook_event_name="SessionStart", source="compact").stdout.decode("utf-8"))
        ctx = ss["hookSpecificOutput"]["additionalContext"]
        assert " resume --root " in ctx and "CODEX_PROGRESS_KEEP" not in ctx
        assert call("hook", nested_sub, root_arg=proj_a, hook_event_name="SessionStart", source="compact").stdout.decode("utf-8").strip() == ""
        assert call("hook", proj_b, root_arg=proj_a, hook_event_name="SessionStart", source="compact").stdout.decode("utf-8").strip() == ""

        # 4. Consecutive one-shot skip via marker & CODEX_HANDOFF_SKIP_ONCE=1 (1st blank, 2nd restores; disk preserved)
        call("skip-once", sub_a)
        assert call("hook", sub_a, root_arg=proj_a, hook_event_name="SessionStart", source="compact").stdout.decode("utf-8").strip() == ""
        assert note_a.is_file()
        assert " resume --root " in call("hook", proj_a, root_arg=proj_a, hook_event_name="SessionStart", source="compact").stdout.decode("utf-8")

        env_skip = {"CODEX_HANDOFF_SKIP_ONCE": "1"}
        assert call("resume", proj_a, extra_env=env_skip).stdout.decode("utf-8").strip() == ""
        assert "CODEX_PROGRESS_KEEP" in call("resume", proj_a, extra_env=env_skip).stdout.decode("utf-8")
        call("resume", proj_a)

        # 5. Rollout isolation: wrong meta id, wrong filename order, outside path
        for bad in (
            write_rollout(sid, owner=other),
            logs / f"rollout-test-{other}_{sid}.jsonl",
            proj_a / f"rollout-test-{sid}.jsonl",
        ):
            if not bad.exists():
                bad.write_text(json.dumps({"type": "session_meta", "payload": {"id": sid}}) + "\n", encoding="utf-8")
            call("hook", proj_a, root_arg=proj_a, hook_event_name="PreCompact", trigger="manual", transcript_path=str(bad))
            assert json.loads((proj_a / ".context-handoff" / sid / "compact.json").read_text(encoding="utf-8"))["recent"] == []

        print("PASS codex tests (canonical-root/subdir/nested/stale-root/skip-once/plain+extended/dual-UUID/7.65MB-line/redaction/isolation)")


if __name__ == "__main__":
    main()
