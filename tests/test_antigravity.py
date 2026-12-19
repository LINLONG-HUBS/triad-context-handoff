"""Synthetic tests for antigravity/agy_handoff.py (zero personal data)."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

SCRIPT = Path(__file__).resolve().parents[1] / "antigravity" / "agy_handoff.py"
PY = sys.executable


def run_cli(args, stdin_text="", env=None):
    return subprocess.run(
        [PY, "-B", "-X", "utf8", str(SCRIPT), *args],
        input=stdin_text.encode("utf-8"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        check=True,
        timeout=10,
    )


def main():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        ws = root / "ws"
        ws.mkdir()
        env = dict(
            os.environ,
            ANTIGRAVITY_CONVERSATION_ID="sess-test-1",
            AGY_HANDOFF_BUDGET="100000",
            USERPROFILE=str(root),
            HOME=str(root),
        )
        # Re-root art to match isolated Path.home() / ".gemini" / "antigravity" / "brain"
        art = root / ".gemini" / "antigravity" / "brain" / "sess-test-1"
        logs = art / ".system_generated" / "logs"
        logs.mkdir(parents=True)
        transcript = logs / "transcript.jsonl"

        # 1. Manual save + status
        run_cli(["save", "--root", str(ws)], "GOAL_KEEP_ALPHA\napi_key=\"FAKE_JSON_SECRET_123\"\n", env=env)
        st = json.loads(run_cli(["status", "--transcript", str(transcript)], env=env).stdout.decode("utf-8"))
        assert st["progressNoteExists"] is True
        note_text = Path(st["progressNotePath"]).read_text(encoding="utf-8")
        assert "GOAL_KEEP_ALPHA" in note_text and "FAKE_JSON_SECRET_123" not in note_text

        # 2. Populate transcript reaching 76% -> snapshot + tier 75 reminder (idempotent)
        recs = [
            {"step_index": 1, "type": "USER_INPUT", "content": "<USER_REQUEST>\nHello sk-FAKEKEY12345678901234\n</USER_REQUEST>"},
            {"step_index": 2, "type": "PLANNER_RESPONSE", "content": "Hi there! Working on it.", "input_tokens": 76000, "output_tokens": 100},
        ]
        transcript.write_text("\n".join(json.dumps(r) for r in recs) + "\n", encoding="utf-8")

        payload = {
            "conversationId": "sess-test-1",
            "artifactDirectoryPath": str(art),
            "transcriptPath": str(transcript),
            "workspacePaths": [str(ws)],
            "invocationNum": 0,
        }
        out1 = json.loads(run_cli(["hook"], json.dumps(payload), env=env).stdout.decode("utf-8"))
        msg1 = out1["injectSteps"][0]["systemMessage"]["systemMessage"]
        assert "76.1%" in msg1 and "auto_snapshot.json" in msg1
        snap = json.loads((art / "scratch" / "handoff" / "auto_snapshot.json").read_text(encoding="utf-8"))
        assert "sk-FAKEKEY" not in json.dumps(snap) and "[REDACTED" in json.dumps(snap)

        # Second invocation at same 76% must be silent (idempotent)
        out2 = json.loads(run_cli(["hook"], json.dumps(payload), env=env).stdout.decode("utf-8"))
        assert out2 == {}

        # 3. Emit CHECKPOINT -> auto-rehydrate progress + pre-compaction turns exactly once
        recs.append({"step_index": 3, "type": "CHECKPOINT"})
        recs.append({"step_index": 4, "type": "USER_INPUT", "content": "<USER_REQUEST>\nAfter compact\n</USER_REQUEST>"})
        transcript.write_text("\n".join(json.dumps(r) for r in recs) + "\n", encoding="utf-8")
        payload_post = dict(payload, invocationNum=1)
        out3 = json.loads(run_cli(["hook"], json.dumps(payload_post), env=env).stdout.decode("utf-8"))
        msg3 = out3["injectSteps"][0]["systemMessage"]["systemMessage"]
        assert "GOAL_KEEP_ALPHA" in msg3 and "Hi there! Working on it." in msg3 and "After compact" not in msg3

        out4 = json.loads(run_cli(["hook"], json.dumps(payload_post), env=env).stdout.decode("utf-8"))
        assert out4 == {}

        # 4. Path-traversal conversationId silently ignored
        bad_payload = dict(payload, conversationId="../escape")
        out_bad = json.loads(run_cli(["hook"], json.dumps(bad_payload), env=env).stdout.decode("utf-8"))
        assert out_bad == {}

        print("PASS antigravity tests (save/redact/watermark/idempotence/checkpoint/isolation)")


if __name__ == "__main__":
    main()
