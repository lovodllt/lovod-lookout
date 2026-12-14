#!/usr/bin/env python3
"""Build the computer-side sync bundle from repository source."""

from argparse import ArgumentParser
from json import loads
from pathlib import Path
from subprocess import check_output
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "work" / "agent-board-preview"
LOOKOUT = ROOT / "work" / "agent-lookout"
ARCHIVE_ROOT = Path("lovod-lookout-computer")


def tracked(repo: Path, folder: str) -> list[Path]:
    paths = check_output(["git", "-C", str(repo), "ls-files", "-z", "--", folder])
    return [repo / name for name in paths.decode().split("\0") if name]


def source_files() -> list[Path]:
    backend = [
        path for path in tracked(ROOT, "work/agent-board-preview")
        if path.parent == BACKEND and (path.suffix == ".ts" or path.name in {"statuslineQuotaBridge.mjs", "buildInfo.mjs", "team.mjs"})
        and not path.name.endswith(".test.ts")
    ]
    if BACKEND / "syncAgent.ts" not in backend:
        raise SystemExit("未找到同步客户端源码，请从完整仓库运行此命令。")
    if not (LOOKOUT / "src").is_dir():
        raise SystemExit("请先运行 git submodule update --init --recursive。")
    lookout = tracked(LOOKOUT, "src")
    if not lookout:
        raise SystemExit("未找到 Agent Lookout 源码，请从已初始化子模块的仓库打包。")
    return sorted([
        *backend,
        BACKEND / "package.json",
        BACKEND / "package-lock.json",
        LOOKOUT / "package.json",
        LOOKOUT / "LICENSE",
        *lookout,
    ])


def pack(output: Path) -> None:
    files = source_files()
    output.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=output.parent, prefix=output.name + ".", delete=False) as temporary:
        pending = Path(temporary.name)
    try:
        with ZipFile(pending, "w", compression=ZIP_DEFLATED) as archive:
            for path in files:
                if path.is_symlink() or not path.is_file():
                    raise SystemExit(f"无法打包源码 {path.relative_to(ROOT)}")
                archive.write(path, ARCHIVE_ROOT / path.relative_to(ROOT))
            version = loads((ROOT / "work/agent-board-desktop/package.json").read_text())["version"]
            revision = check_output(["git", "-C", str(ROOT), "rev-parse", "--short=10", "HEAD"], text=True).strip()
            archive.writestr(str(ARCHIVE_ROOT / BACKEND.relative_to(ROOT) / "lookout-build.txt"), f"{version} · {revision}\n")
        pending.replace(output)
    finally:
        pending.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "outputs" / "lovod-lookout-computer.zip")
    args = parser.parse_args()
    pack(args.output)
    print(args.output)
