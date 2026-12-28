"""Run the gates of CLAUDE.md for what changed since they last passed: `uv run python devtools/gates.py`.

What passed is remembered in .git/housegen-gates.json by the content of each folder, committed or not;
`can_push` (devtools/mcp) reads it.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
GATES: dict[str, list[str]] = {
    "backend": [
        "uv run ruff check .",
        "uv run ruff format --check .",
        "uv run mypy src/",
        "uv run pytest -q",
    ],
    "frontend": ["npm run typecheck", "npm run build"],
    # npm test's quoted glob needs Node 21
    "kit": ["node --test test/*.test.mjs"],
}


def _git(root: Path, *args: str, index: Path | None = None) -> str:
    env = {**os.environ, "GIT_INDEX_FILE": str(index)} if index else None
    return subprocess.run(
        ["git", *args], cwd=root, env=env, check=True, capture_output=True, text=True
    ).stdout.strip()


def contents(root: Path = ROOT) -> dict[str, str]:
    """Git's hash of each folder as it is on disk: the same before and after its commit."""
    with tempfile.TemporaryDirectory(prefix="housegen-gates-") as tmp:
        index = Path(tmp) / "index"
        _git(root, "read-tree", "HEAD", index=index)
        _git(root, "add", "-A", "--", *[f for f in GATES if (root / f).is_dir()], index=index)
        tree = _git(root, "write-tree", index=index)
    lines = [line.split() for line in _git(root, "ls-tree", tree).splitlines()]
    return {name: sha for _, _, sha, name in lines if name in GATES}


def _record(root: Path) -> Path:
    return (root / _git(root, "rev-parse", "--git-common-dir")) / "housegen-gates.json"


def passed(root: Path = ROOT) -> dict[str, str]:
    try:
        return dict(json.loads(_record(root).read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return {}


def not_run(root: Path = ROOT) -> list[str]:
    """The folders whose gates have not passed on what they hold now."""
    done = passed(root)
    return [name for name, sha in contents(root).items() if done.get(name) != sha]


def main(names: list[str]) -> int:
    failed = []
    for name in names or not_run():
        before = contents()[name]
        for command in GATES[name]:
            print(f"== {name}: {command}", flush=True)
            if subprocess.run(command, shell=True, cwd=ROOT / name).returncode:
                failed.append(f"{name}: {command}")
        if not any(f.startswith(f"{name}:") for f in failed) and contents()[name] == before:
            _record(ROOT).write_text(json.dumps({**passed(), name: before}), encoding="utf-8")
    print("\n".join(["FAILED", *failed]) if failed else "all gates passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
