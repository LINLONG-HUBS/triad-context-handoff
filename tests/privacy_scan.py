"""Verify zero personal paths, handles, workspace names, or real secrets exist in the repo."""
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN_LITERALS = [
    "C:\\Users\\Gold",
    "C:/Users/Gold",
    "dsh-workspace",
    "GEN3乱数",
    "大肥鱼",
    "Feebas",
    "LINLONG",
    "鳞泷",
    "猫猫",
    "鲸鲸",
    "龙娘",
    "rumiko",
    "whale-preset",
    "round4_root",
    "LAB114",
    "HOTFIX114",
    "09996/57053",
]
REAL_SECRET_PATTERNS = [
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
]
ALLOWED_EXTENSIONS = {".py", ".js", ".mjs", ".json", ".yml", ".yaml", ".md", ".txt", ""}
BANNED_FILENAMES = {"progress.md", "compact.json", "auto_snapshot.json", "hook_state.json", "auth.json", "config.toml"}


def main():
    hits = []
    scanned = 0
    for fp in sorted(ROOT.rglob("*")):
        if ".git" in fp.parts or "__pycache__" in fp.parts or not fp.is_file():
            continue
        if fp == Path(__file__).resolve():
            continue
        scanned += 1
        if fp.name in BANNED_FILENAMES or fp.suffix in {".jsonl", ".zstd", ".sav", ".gba", ".iso"}:
            hits.append(f"BANNED_FILE: {fp.relative_to(ROOT)}")
            continue
        if fp.suffix not in ALLOWED_EXTENSIONS:
            hits.append(f"UNEXPECTED_EXT: {fp.relative_to(ROOT)}")
            continue
        text = fp.read_text(encoding="utf-8", errors="replace")
        for lit in FORBIDDEN_LITERALS:
            if lit.lower() in text.lower():
                hits.append(f"LITERAL '{lit}' in {fp.relative_to(ROOT)}")
        for pat in REAL_SECRET_PATTERNS:
            m = pat.search(text)
            if m:
                hits.append(f"SECRET_PATTERN '{m.group(0)[:12]}...' in {fp.relative_to(ROOT)}")
    if hits:
        print("PRIVACY_SCAN_FAIL:")
        for h in hits:
            print("  -", h)
        sys.exit(1)
    print(f"PRIVACY_SCAN_PASS ({scanned} files checked, 0 alerts)")


if __name__ == "__main__":
    main()
