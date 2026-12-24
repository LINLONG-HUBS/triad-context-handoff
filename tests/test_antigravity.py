# -*- coding: utf-8 -*-
"""Full real-cwd synthetic matrix test for upgraded agy_handoff.py (zero personal data)."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

SCRIPT = Path(__file__).resolve().parents[1] / "antigravity" / "agy_handoff.py"
PY = sys.executable


def run_cli(args, stdin_text="", env=None, cwd=None, check=True):
    return subprocess.run(
        [PY, "-B", "-X", "utf8", str(SCRIPT), *args],
        cwd=str(cwd) if cwd is not None else None,
        input=stdin_text.encode("utf-8"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        check=check,
        timeout=15,
    )


def make_transcript(path: Path, recs: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in recs) + "\n", encoding="utf-8")


def main():
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp).resolve()
        home = base / "home"
        proj_a = base / "projA"
        sub_a = proj_a / "src" / "deep"
        nested_sub = proj_a / "subproj_independent"
        proj_b = base / "projB"
        outside = base / "outside"
        for d in (home, sub_a, nested_sub, proj_b, outside):
            d.mkdir(parents=True, exist_ok=True)
        (proj_a / "AGENTS.md").write_text("# projA\n", encoding="utf-8")
        (nested_sub / ".git").mkdir()
        (proj_b / "AGENTS.md").write_text("# projB\n", encoding="utf-8")

        base_env = dict(
            os.environ,
            AGY_HANDOFF_BUDGET="100000",
            USERPROFILE=str(home),
            HOME=str(home),
        )
        base_env.pop("ANTIGRAVITY_CONVERSATION_ID", None)
        base_env.pop("AGY_HANDOFF_SKIP_ONCE", None)

        def env_for(cid=None, extra=None):
            e = dict(base_env)
            if cid is not None:
                e["ANTIGRAVITY_CONVERSATION_ID"] = cid
            if extra:
                e.update(extra)
            return e

        def art_for(cid):
            return home / ".gemini" / "antigravity" / "brain" / cid

        # 1. Save from real subdir -> normalizes up to projA, redacts quoted secret
        cid1 = "sess-alpha-1"
        art1 = art_for(cid1)
        tr1 = art1 / ".system_generated" / "logs" / "transcript.jsonl"
        recs1 = [
            {"step_index": 1, "type": "USER_INPUT", "content": "<USER_REQUEST>\nHello sk-FAKEKEY1234567890\n</USER_REQUEST>"},
            {"step_index": 2, "type": "PLANNER_RESPONSE", "content": "Alpha response.", "input_tokens": 76000, "output_tokens": 100},
        ]
        make_transcript(tr1, recs1)

        run_cli(["save", "--root", str(sub_a)], 'GOAL_ALPHA_ROOT\napi_key="FAKE_SECRET_777"\n', env=env_for(cid1), cwd=sub_a)
        mirror1 = proj_a / ".context-handoff" / "agy" / cid1 / "progress.md"
        assert mirror1.is_file() and not (sub_a / ".context-handoff").exists()
        assert "GOAL_ALPHA_ROOT" in mirror1.read_text(encoding="utf-8")
        assert "FAKE_SECRET_777" not in mirror1.read_text(encoding="utf-8")

        # 2. Manual resume from real cwd A / subA -> match; nested / projB / stale --root projA from cwd=projB / other cid / missing cid -> BLANK!
        r_same = run_cli(["resume", "--root", str(proj_a)], env=env_for(cid1), cwd=proj_a).stdout.decode("utf-8")
        assert "GOAL_ALPHA_ROOT" in r_same and "若旧记录与当前请求冲突一律以当前请求为准" in r_same
        r_sub = run_cli(["resume", "--root", str(proj_a)], env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8")
        assert "GOAL_ALPHA_ROOT" in r_sub
        assert run_cli(["resume", "--root", str(nested_sub)], env=env_for(cid1), cwd=nested_sub).stdout.decode("utf-8").strip() == ""
        assert run_cli(["resume", "--root", str(proj_b)], env=env_for(cid1), cwd=proj_b).stdout.decode("utf-8").strip() == ""
        assert run_cli(["resume", "--root", str(proj_a)], env=env_for(cid1), cwd=proj_b).stdout.decode("utf-8").strip() == ""
        assert run_cli(["resume", "--root", str(proj_a)], env=env_for(cid1), cwd=nested_sub).stdout.decode("utf-8").strip() == ""
        assert run_cli(["resume", "--root", str(proj_a)], env=env_for("sess-other-2"), cwd=proj_a).stdout.decode("utf-8").strip() == ""
        assert run_cli(["resume"], env=env_for("sess-other-2"), cwd=proj_a).stdout.decode("utf-8").strip() == ""
        assert run_cli(["resume", "--root", str(proj_a)], env=env_for(None), cwd=proj_a).stdout.decode("utf-8").strip() == ""

        # 3. Consecutive manual resume with --skip-once / env: 1st blank, 2nd restores; disk preserved
        assert run_cli(["resume", "--root", str(proj_a), "--skip-once"], env=env_for(cid1), cwd=proj_a).stdout.decode("utf-8").strip() == ""
        assert mirror1.is_file()
        assert "GOAL_ALPHA_ROOT" in run_cli(["resume", "--root", str(proj_a)], env=env_for(cid1), cwd=proj_a).stdout.decode("utf-8")

        # 4. Hook watermark at 76% from subdir -> normalizes reminder --root to projA, idempotent
        p_sub = {"conversationId": cid1, "artifactDirectoryPath": str(art1), "transcriptPath": str(tr1), "workspacePaths": [str(sub_a)], "invocationNum": 0}
        out_w = json.loads(run_cli(["hook"], json.dumps(p_sub), env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8"))
        msg_w = out_w["injectSteps"][0]["systemMessage"]["systemMessage"]
        assert f'--root "{proj_a}"' in msg_w and "76.1%" in msg_w
        assert json.loads(run_cli(["hook"], json.dumps(p_sub), env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8")) == {}

        # 5. Multi-root ambiguous [projA, projB] -> silent & consumes cp=3
        recs1.append({"step_index": 3, "type": "CHECKPOINT"})
        make_transcript(tr1, recs1)
        p_multi = dict(p_sub, workspacePaths=[str(proj_a), str(proj_b)], invocationNum=1)
        assert json.loads(run_cli(["hook"], json.dumps(p_multi), env=env_for(cid1), cwd=proj_a).stdout.decode("utf-8")) == {}
        assert mirror1.is_file()
        assert json.loads(run_cli(["hook"], json.dumps(dict(p_sub, invocationNum=1)), env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8")) == {}

        # 6. cp=5: same project subdir restores once!
        recs1.append({"step_index": 4, "type": "USER_INPUT", "content": "<USER_REQUEST>\nBefore cp5\n</USER_REQUEST>"})
        recs1.append({"step_index": 5, "type": "CHECKPOINT"})
        make_transcript(tr1, recs1)
        out_cp5 = json.loads(run_cli(["hook"], json.dumps(dict(p_sub, invocationNum=1)), env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8"))
        msg_cp5 = out_cp5["injectSteps"][0]["systemMessage"]["systemMessage"]
        assert "GOAL_ALPHA_ROOT" in msg_cp5 and "Before cp5" in msg_cp5
        assert json.loads(run_cli(["hook"], json.dumps(dict(p_sub, invocationNum=1)), env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8")) == {}

        # 7. cp=7: root mismatch (projB) skips & consumes cp=7, preserves disk files
        recs1.append({"step_index": 6, "type": "USER_INPUT", "content": "<USER_REQUEST>\nBefore cp7\n</USER_REQUEST>"})
        recs1.append({"step_index": 7, "type": "CHECKPOINT"})
        make_transcript(tr1, recs1)
        p_b = dict(p_sub, workspacePaths=[str(proj_b)], invocationNum=1)
        assert json.loads(run_cli(["hook"], json.dumps(p_b), env=env_for(cid1), cwd=proj_b).stdout.decode("utf-8")) == {}
        assert mirror1.is_file()
        assert json.loads(run_cli(["hook"], json.dumps(dict(p_sub, invocationNum=1)), env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8")) == {}

        # 8. Consecutive hook checkpoints with skip-once marker & AGY_HANDOFF_SKIP_ONCE=1 env: 1st blank, 2nd restores!
        run_cli(["skip-once", "--root", str(proj_a)], env=env_for(cid1), cwd=proj_a)
        recs1.append({"step_index": 8, "type": "USER_INPUT", "content": "<USER_REQUEST>\nBefore cp9\n</USER_REQUEST>"})
        recs1.append({"step_index": 9, "type": "CHECKPOINT"})
        make_transcript(tr1, recs1)
        assert json.loads(run_cli(["hook"], json.dumps(dict(p_sub, invocationNum=1)), env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8")) == {}
        assert mirror1.is_file()
        assert "GOAL_ALPHA_ROOT" in run_cli(["resume", "--root", str(proj_a)], env=env_for(cid1), cwd=proj_a).stdout.decode("utf-8")

        env_skip = env_for(cid1, {"AGY_HANDOFF_SKIP_ONCE": "1"})
        recs1.append({"step_index": 10, "type": "USER_INPUT", "content": "<USER_REQUEST>\nBefore cp11\n</USER_REQUEST>"})
        recs1.append({"step_index": 11, "type": "CHECKPOINT"})
        make_transcript(tr1, recs1)
        assert json.loads(run_cli(["hook"], json.dumps(dict(p_sub, invocationNum=1)), env=env_skip, cwd=sub_a).stdout.decode("utf-8")) == {}
        recs1.append({"step_index": 12, "type": "USER_INPUT", "content": "<USER_REQUEST>\nBefore cp13\n</USER_REQUEST>"})
        recs1.append({"step_index": 13, "type": "CHECKPOINT"})
        make_transcript(tr1, recs1)
        out_cp13 = json.loads(run_cli(["hook"], json.dumps(dict(p_sub, invocationNum=1)), env=env_skip, cwd=sub_a).stdout.decode("utf-8"))
        assert "GOAL_ALPHA_ROOT" in out_cp13["injectSteps"][0]["systemMessage"]["systemMessage"]

        # 9. Workspace-less chat (workspacePaths=[]) continues working smoothly
        cid_nw = "sess-noworkspace-9"
        art_nw = art_for(cid_nw)
        tr_nw = art_nw / ".system_generated" / "logs" / "transcript.jsonl"
        make_transcript(tr_nw, [
            {"step_index": 1, "type": "USER_INPUT", "content": "<USER_REQUEST>\nNoWS turn\n</USER_REQUEST>"},
            {"step_index": 2, "type": "CHECKPOINT"},
        ])
        run_cli(["save"], "NOWS_NOTE_OK", env=env_for(cid_nw), cwd=home)
        p_nw = {"conversationId": cid_nw, "artifactDirectoryPath": str(art_nw), "transcriptPath": str(tr_nw), "workspacePaths": [], "invocationNum": 1}
        out_nw = json.loads(run_cli(["hook"], json.dumps(p_nw), env=env_for(cid_nw), cwd=home).stdout.decode("utf-8"))
        assert "NOWS_NOTE_OK" in out_nw["injectSteps"][0]["systemMessage"]["systemMessage"]

        # 10. Junction escape defense on Windows
        cid_j = "sess-junc-10"
        ws_j = base / "ws_junc"
        ws_j.mkdir()
        (ws_j / "AGENTS.md").write_text("# j\n", encoding="utf-8")
        leak_file = outside / "agy" / cid_j / "progress.md"
        leak_file.parent.mkdir(parents=True)
        leak_file.write_text("OUTSIDE_LEAK_TOKEN", encoding="utf-8")
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(ws_j / ".context-handoff"), str(outside)], check=True, capture_output=True)
        else:
            os.symlink(outside, ws_j / ".context-handoff")
        r_j = run_cli(["resume", "--root", str(ws_j)], env=env_for(cid_j), cwd=ws_j).stdout.decode("utf-8")
        assert "OUTSIDE_LEAK_TOKEN" not in r_j and r_j.strip() == ""

        # 11. Invalid/traversal cid silently ignored
        assert json.loads(run_cli(["hook"], json.dumps(dict(p_sub, conversationId="../escape")), env=env_for(cid1), cwd=sub_a).stdout.decode("utf-8")) == {}

        print("PASS AGY full real-cwd matrix (13/13: canonical-root/subdir/nested-subproj/stale-root-from-B/other-cid/other-proj/missing-cid/multi-root/skip-once-marker/skip-once-env/no-ws/junction/traversal)")


if __name__ == "__main__":
    main()
