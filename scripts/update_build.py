#!/usr/bin/env python3
"""Non-interactive build entry point invoked by the built-in desktop updater."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_base import DISPLAY_NAME, PROJECT_ROOT, read_lab_version  # noqa: E402
from bundled_resources import bundled_server  # noqa: E402
from install import bundled_zh, publish, source_version  # noqa: E402
from installer_dependencies import cache_linux_server, cached_linux_server, prepare_dependencies  # noqa: E402


def emit(enabled, stage, message, **extra):
    if enabled:
        print(json.dumps({"stage": stage, "message": message, **extra}, ensure_ascii=False), flush=True)
    else:
        print(message, flush=True)


def resolve_linux_server(version, requested, cache_dir):
    if requested is not None:
        return cache_linux_server(requested, version, cache_dir) or requested
    bundled = bundled_server(version)
    if bundled is not None:
        return cache_linux_server(bundled, version, cache_dir) or bundled
    return cached_linux_server(version, cache_dir)


def update_build(source, cache_dir, output_staged, *, zh=False, ssh=True, linux_server=None, json_progress=False):
    source = Path(source).expanduser().resolve()
    cache_dir = Path(cache_dir).expanduser().resolve()
    output_staged = Path(output_staged).expanduser().resolve()

    if PROJECT_ROOT.is_relative_to(source):
        raise RuntimeError("更新工作目录不能位于原版 Antigravity 目录之内。")
    if output_staged == source or source in output_staged.parents or output_staged in source.parents:
        raise RuntimeError("更新暂存目录必须位于原版 Antigravity 目录之外。")
    if os.path.lexists(output_staged):
        raise RuntimeError(f"更新暂存路径已存在：{output_staged}")

    emit(json_progress, "verify_source", "正在核验原版 Antigravity…")
    version = source_version(source)

    zh_dir = None
    if zh:
        zh_dir = bundled_zh()
        if zh_dir is None:
            raise RuntimeError("当前更新包未内置中文界面资源。")

    resolved_server = None
    if ssh and sys.platform != "linux":
        resolved_server = resolve_linux_server(version, linux_server, cache_dir)
        if resolved_server is None:
            raise RuntimeError(
                f"缺少与 Antigravity {version} 匹配的 Linux x64 语言服务，无法构建 SSH / WSL 版本。"
            )

    emit(json_progress, "prepare_deps", "正在准备构建依赖（复用本机缓存）…")
    archive, checksums, build_env = prepare_dependencies(source, cache_dir=cache_dir, persistent_asar=True)

    dist = PROJECT_ROOT / "dist"
    dist.mkdir(exist_ok=True)
    app_name = DISPLAY_NAME + (".app" if sys.platform == "darwin" else "")

    emit(json_progress, "build", f"正在构建 AGY Lab {read_lab_version()}（Antigravity {version}）…")
    # Windows scanners can retain extracted ASAR files, and MAX_PATH cleanup
    # failures must not turn a published build into a non-zero exit.
    with tempfile.TemporaryDirectory(prefix=".agy-update-build-", dir=dist, ignore_cleanup_errors=True) as directory:
        built = Path(directory) / app_name
        command = [
            sys.executable,
            str(PROJECT_ROOT / "scripts" / "build_app.py"),
            "--source", str(source),
            "--electron-archive", str(archive),
            "--electron-checksums", str(checksums),
            "--output", str(built),
        ]
        if zh_dir is not None:
            command.extend(["--zh", str(zh_dir)])
        if resolved_server is not None:
            command.extend(["--linux-server", str(resolved_server)])
        if not ssh:
            command.append("--no-ssh")
        completed = subprocess.run(command, env=build_env, capture_output=True, text=True)
        if completed.stdout:
            sys.stderr.write(completed.stdout)
        if completed.stderr:
            sys.stderr.write(completed.stderr)
        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout or "").strip()
            lines = [line.strip() for line in detail.splitlines() if line.strip()]
            message = lines[-1] if lines else f"构建脚本退出（退出码 {completed.returncode}）。"
            raise RuntimeError(message)

        emit(json_progress, "stage", "正在校验并暂存新版本…")
        publish(built, output_staged)

    result = {
        "staged": str(output_staged),
        "labVersion": read_lab_version(),
        "antigravityVersion": version,
        "zh": zh_dir is not None,
        "ssh": ssh,
    }
    emit(json_progress, "done", "新版本已就绪。", **result)
    return result


def main():
    parser = argparse.ArgumentParser(description="Build an updated AGY Lab into a staging path.")
    parser.add_argument("--source", type=Path, required=True, help="Official Antigravity directory")
    parser.add_argument("--cache-dir", type=Path, required=True, help="Persistent updater cache directory")
    parser.add_argument("--output-staged", type=Path, required=True, help="Staging destination for the rebuilt app")
    parser.add_argument("--zh", dest="zh", action="store_true", help="Enable bundled Chinese UI")
    parser.add_argument("--no-zh", dest="zh", action="store_false", help="Disable Chinese UI")
    parser.set_defaults(zh=False)
    parser.add_argument("--ssh", dest="ssh", action="store_true", help="Enable SSH / WSL support")
    parser.add_argument("--no-ssh", dest="ssh", action="store_false", help="Disable SSH / WSL support")
    parser.set_defaults(ssh=True)
    parser.add_argument("--linux-server", type=Path, help="Optional Linux x64 language server path")
    parser.add_argument("--json-progress", action="store_true", help="Emit structured JSON lines on stdout")
    args = parser.parse_args()
    try:
        update_build(
            args.source,
            args.cache_dir,
            args.output_staged,
            zh=args.zh,
            ssh=args.ssh,
            linux_server=args.linux_server,
            json_progress=args.json_progress,
        )
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        if args.json_progress:
            emit(True, "error", str(error))
        else:
            print(f"构建失败：{error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
