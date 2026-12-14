#!/usr/bin/env python3
"""
导出 Pokémon HOME 原游戏的宝可梦叫声到 web/public/audio/cries。

流程：
  1. 读取 unpack/home_assets/android/71000/sounds_pv_*/*.unity3d
  2. 用 UnityPy 解出每个 bundle 里唯一的 AudioClip（UnityPy 会将其解码成 WAV 字节）
  3. 用 ffmpeg 的 libmp3lame 编码为单声道 MP3（默认 128 kbps，保留原始采样率 44.1/48 kHz）
  4. 以 AudioClip 名的小写形式命名，例如：
       mt_PV_EV_0001_00_00  ->  mt_pv_ev_0001_00_00.mp3

依赖：Python 3（含 UnityPy）、ffmpeg。

用法（在 web 目录下）：
  py -3.14 scripts/export-cries.py            # 增量导出：跳过已存在的 MP3
  py -3.14 scripts/export-cries.py --force    # 全部重新导出
  py -3.14 scripts/export-cries.py --jobs 8 --bitrate 128k
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
WEB_ROOT = SCRIPT_DIR.parent
REPO_ROOT = WEB_ROOT.parent
DEFAULT_SRC = REPO_ROOT / "unpack" / "home_assets" / "android" / "71000"
DEFAULT_OUT = WEB_ROOT / "public" / "audio" / "cries"

CLIP_NAME_RE = re.compile(r"^[a-z0-9_]+$")


def decode_clip(bundle_path: Path) -> tuple[str, bytes]:
    """用 UnityPy 把 bundle 里唯一的 AudioClip 解成 (AudioClip 名, WAV 字节)。"""
    import UnityPy

    env = UnityPy.load(str(bundle_path))
    clips = []
    for obj in env.objects:
        if obj.type.name != "AudioClip":
            continue
        clip = obj.read()
        samples = clip.samples
        if not samples:
            raise RuntimeError("AudioClip 没有解码出采样数据")
        clips.append((str(clip.m_Name), next(iter(samples.values()))))
    if len(clips) != 1:
        raise RuntimeError(f"预期 1 个 AudioClip，实际 {len(clips)} 个")
    return clips[0]


def encode_mp3(ffmpeg: str, wav_bytes: bytes, out_path: Path, bitrate: str) -> None:
    """通过管道把 WAV 交给 ffmpeg 编码；先写临时文件，成功后原子替换。"""
    tmp_path = out_path.with_name(out_path.name + ".part")
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-f", "wav", "-i", "pipe:0",
        "-vn", "-map_metadata", "-1",
        "-ac", "1", "-c:a", "libmp3lame", "-b:a", bitrate,
        "-id3v2_version", "0", "-write_id3v1", "0",
        "-f", "mp3", str(tmp_path),
    ]
    try:
        proc = subprocess.run(cmd, input=wav_bytes, capture_output=True)
        if proc.returncode != 0:
            stderr = proc.stderr.decode("utf-8", "replace").strip()
            raise RuntimeError(f"ffmpeg 退出码 {proc.returncode}: {stderr[:400]}")
        if not tmp_path.exists() or tmp_path.stat().st_size == 0:
            raise RuntimeError("ffmpeg 没有生成有效的 MP3")
        os.replace(tmp_path, out_path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()


def main() -> int:
    parser = argparse.ArgumentParser(description="导出原游戏宝可梦叫声到 web/public/audio/cries")
    parser.add_argument("--src", type=Path, default=DEFAULT_SRC, help="包含 sounds_pv_* 的 71000 目录")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="输出目录")
    parser.add_argument("--bitrate", default="128k", help="MP3 码率（默认 128k）")
    parser.add_argument("--jobs", type=int, default=min(8, os.cpu_count() or 4), help="并行任务数")
    parser.add_argument("--force", action="store_true", help="已存在的 MP3 也重新编码")
    args = parser.parse_args()

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        print("找不到 ffmpeg，请先安装并加入 PATH", file=sys.stderr)
        return 2
    try:
        import UnityPy  # noqa: F401
    except ImportError as exc:
        print(f"当前 Python 缺少 UnityPy：{exc}", file=sys.stderr)
        print("请使用装有 UnityPy 的 Python（本机为 py -3.14）运行", file=sys.stderr)
        return 2

    src_dir: Path = args.src.resolve()
    out_dir: Path = args.out.resolve()
    bundles = sorted(src_dir.glob("sounds_pv_*/*.unity3d"))
    if not bundles:
        print(f"在 {src_dir} 下没有找到 sounds_pv_*/*.unity3d", file=sys.stderr)
        return 1
    out_dir.mkdir(parents=True, exist_ok=True)

    def work(bundle: Path) -> tuple[Path, bool]:
        name, wav_bytes = decode_clip(bundle)
        stem = name.lower()
        if not CLIP_NAME_RE.match(stem):
            raise RuntimeError(f"非预期的 AudioClip 名：{name!r}")
        out_path = out_dir / f"{stem}.mp3"
        if out_path.exists() and out_path.stat().st_size > 0 and not args.force:
            return out_path, False
        encode_mp3(ffmpeg, wav_bytes, out_path, args.bitrate)
        return out_path, True

    started = time.time()
    encoded = skipped = 0
    failures: list[tuple[str, str]] = []
    outputs: set[Path] = set()
    total = len(bundles)
    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        futures = {pool.submit(work, b): b for b in bundles}
        for done, future in enumerate(as_completed(futures), 1):
            bundle = futures[future]
            try:
                out_path, did_encode = future.result()
                outputs.add(out_path)
                if did_encode:
                    encoded += 1
                else:
                    skipped += 1
            except Exception as exc:  # noqa: BLE001 - 汇总所有失败项
                failures.append((bundle.name, str(exc)))
            if done % 100 == 0 or done == total:
                print(f"[{done:4d}/{total}] encoded={encoded} skipped={skipped} failed={len(failures)}", flush=True)

    elapsed = time.time() - started
    total_bytes = sum(p.stat().st_size for p in outputs if p.exists())
    print(f"完成：{total} 个 bundle，新编码 {encoded}，跳过 {skipped}，失败 {len(failures)}，用时 {elapsed:.1f}s")
    print(f"输出目录：{out_dir}（{len(outputs)} 个 MP3，共 {total_bytes / 1024 / 1024:.1f} MB）")
    for name, message in failures[:20]:
        print(f"  ✗ {name}: {message}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
