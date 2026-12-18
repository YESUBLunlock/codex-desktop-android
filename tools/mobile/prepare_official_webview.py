#!/usr/bin/env python3
"""Fetch and slim the official Linux ARM64 Codex Desktop webview.asar for Android packaging."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

BASE_REPO_URL = "https://persistent.oaistatic.com/codex-app-prod/linux/deb"
PACKAGES_INDEX_URL = f"{BASE_REPO_URL}/dists/stable/main/binary-arm64/Packages"
USER_AGENT = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"

STRIP_EXTENSIONS = {".glb", ".dict", ".mp4", ".wav"}


def http_get_bytes(url: str, retries: int = 4) -> bytes:
    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=60) as resp:
                return resp.read()
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(min(2 * attempt, 8))
    raise RuntimeError(f"Failed to fetch {url}: {last_err}")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def download_file(url: str, dest: Path, expected_sha256: str | None = None, retries: int = 4) -> None:
    if dest.is_file() and expected_sha256 and sha256_file(dest) == expected_sha256:
        print(f"Using cached {dest.name} (SHA-256 verified)")
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=180) as resp, tmp.open("wb") as out:
                shutil.copyfileobj(resp, out, length=1024 * 1024)
            if expected_sha256:
                actual = sha256_file(tmp)
                if actual != expected_sha256:
                    raise RuntimeError(f"SHA-256 mismatch: expected {expected_sha256}, got {actual}")
            tmp.replace(dest)
            return
        except Exception as exc:
            last_err = exc
            if tmp.exists():
                tmp.unlink(missing_ok=True)
            if attempt < retries:
                print(f"Download attempt {attempt}/{retries} failed: {exc}; retrying...")
                time.sleep(min(3 * attempt, 12))
    raise RuntimeError(f"Failed to download {url}: {last_err}")


def parse_latest_chatgpt_package(index_text: str) -> dict[str, str]:
    stanzas: list[dict[str, str]] = []
    cur: dict[str, str] = {}
    for line in index_text.splitlines():
        if not line.strip():
            if cur:
                stanzas.append(cur)
                cur = {}
            continue
        if ":" in line and not line.startswith(" "):
            k, v = line.split(":", 1)
            cur[k.strip()] = v.strip()
    if cur:
        stanzas.append(cur)

    candidates = [s for s in stanzas if s.get("Package") == "chatgpt" and s.get("Filename")]
    if not candidates:
        raise RuntimeError("No chatgpt package found in Packages index")

    def ver_key(stanza: dict[str, str]) -> list[int]:
        parts = []
        for token in stanza.get("Version", "0").replace("-", ".").split("."):
            try:
                parts.append(int(token))
            except ValueError:
                parts.append(0)
        return parts

    candidates.sort(key=ver_key)
    return candidates[-1]


def extract_webview_asar_from_deb(deb_path: Path, out_asar: Path) -> None:
    members = subprocess.check_output(["ar", "t", str(deb_path)], text=True).splitlines()
    data_member = next((m for m in members if m.startswith("data.tar")), None)
    if not data_member:
        raise RuntimeError(f"No data.tar.* member found inside {deb_path}")

    target_rel = "./usr/lib/chatgpt/resources/webview.asar"
    ar_proc = subprocess.Popen(["ar", "p", str(deb_path), data_member], stdout=subprocess.PIPE)
    assert ar_proc.stdout is not None

    tar_cmd = ["tar"]
    if data_member.endswith(".zst"):
        tar_cmd += ["--zstd"]
    elif data_member.endswith(".xz"):
        tar_cmd += ["-J"]
    elif data_member.endswith(".gz"):
        tar_cmd += ["-z"]
    tar_cmd += ["-xOf", "-", target_rel]

    out_asar.parent.mkdir(parents=True, exist_ok=True)
    with out_asar.open("wb") as out_f:
        tar_proc = subprocess.Popen(tar_cmd, stdin=ar_proc.stdout, stdout=out_f)
        ar_proc.stdout.close()
        tar_rc = tar_proc.wait()
        ar_rc = ar_proc.wait()
    if tar_rc != 0 or ar_rc != 0 or not out_asar.is_file() or out_asar.stat().st_size < 1024:
        raise RuntimeError(f"Failed to extract webview.asar from {deb_path} (ar={ar_rc}, tar={tar_rc})")


def slim_asar(src_asar: Path, dst_asar: Path) -> dict[str, int]:
    """Repack an Electron ASAR archive while dropping optional heavy non-UI media blobs."""
    with src_asar.open("rb") as f:
        preamble = f.read(16)
        _, header_size, _, string_len = struct.unpack("<IIII", preamble)
        header_json = json.loads(f.read(string_len).decode("utf-8"))
        src_data_offset = 8 + header_size

    kept_files: list[tuple[int, int]] = []  # (src_abs_offset, size)
    stats = {"kept_count": 0, "stripped_count": 0, "stripped_bytes": 0, "kept_bytes": 0}
    next_offset = 0

    def filter_node(node: dict) -> dict:
        nonlocal next_offset
        if "files" not in node:
            return node
        new_files: dict[str, dict] = {}
        for name, child in node["files"].items():
            if "files" in child:
                sub = filter_node(child)
                if sub["files"]:
                    new_files[name] = sub
            else:
                size = int(child.get("size", 0))
                ext = Path(name).suffix.lower()
                if ext in STRIP_EXTENSIONS:
                    stats["stripped_count"] += 1
                    stats["stripped_bytes"] += size
                    continue
                if "offset" not in child:
                    continue
                src_rel_off = int(child["offset"])
                kept_files.append((src_data_offset + src_rel_off, size))
                new_entry = {"size": size, "offset": str(next_offset)}
                next_offset += size
                new_files[name] = new_entry
                stats["kept_count"] += 1
                stats["kept_bytes"] += size
        return {"files": new_files}

    new_header = filter_node(header_json)
    header_bytes = json.dumps(new_header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    pad = (4 - (len(header_bytes) % 4)) % 4
    padded_header = header_bytes + (b"\x00" * pad)

    inner_pickle_size = 4 + len(padded_header)
    outer_pickle_size = 4 + inner_pickle_size

    dst_asar.parent.mkdir(parents=True, exist_ok=True)
    tmp_dst = dst_asar.with_suffix(".asar.tmp")
    with src_asar.open("rb") as src_f, tmp_dst.open("wb") as dst_f:
        dst_f.write(struct.pack("<IIII", 4, outer_pickle_size, inner_pickle_size, len(header_bytes)))
        dst_f.write(padded_header)
        buf_size = 1024 * 1024
        for abs_off, size in kept_files:
            if size == 0:
                continue
            src_f.seek(abs_off)
            remaining = size
            while remaining > 0:
                chunk = src_f.read(min(buf_size, remaining))
                if not chunk:
                    raise RuntimeError(f"Unexpected EOF reading ASAR at offset {abs_off}")
                dst_f.write(chunk)
                remaining -= len(chunk)

    tmp_dst.replace(dst_asar)
    return stats


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare official Codex Desktop webview.asar for Android.")
    parser.add_argument("--cache", type=Path, default=Path("work/webview-cache"), help="Cache directory")
    parser.add_argument("--output", type=Path, required=True, help="Output assets root directory")
    parser.add_argument("--asar", type=Path, default=None, help="Optional local webview.asar path (skips download)")
    parser.add_argument("--deb", type=Path, default=None, help="Optional local chatgpt_*.deb path (skips download)")
    args = parser.parse_args()

    out_dir = args.output / "codex-webview"
    out_asar = out_dir / "webview.asar"
    out_manifest = out_dir / "manifest.json"
    source_version = "local"

    with tempfile.TemporaryDirectory(prefix="codex-webview-") as tmpdir:
        tmp_path = Path(tmpdir)
        raw_asar: Path

        if args.asar:
            raw_asar = args.asar
            source_version = "local-asar"
        elif args.deb:
            raw_asar = tmp_path / "webview.asar"
            extract_webview_asar_from_deb(args.deb, raw_asar)
            source_version = args.deb.name
        else:
            print(f"Fetching official Codex Desktop ARM64 index: {PACKAGES_INDEX_URL}")
            index_text = http_get_bytes(PACKAGES_INDEX_URL).decode("utf-8", errors="replace")
            pkg = parse_latest_chatgpt_package(index_text)
            source_version = pkg.get("Version", "unknown")
            filename = pkg["Filename"]
            expected_sha = pkg.get("SHA256")
            deb_url = f"{BASE_REPO_URL}/{filename}"
            deb_cache = args.cache / Path(filename).name
            print(f"Latest official package: chatgpt {source_version} ({filename})")
            download_file(deb_url, deb_cache, expected_sha256=expected_sha)
            raw_asar = tmp_path / "webview.asar"
            print("Extracting usr/lib/chatgpt/resources/webview.asar from .deb...")
            extract_webview_asar_from_deb(deb_cache, raw_asar)

        print(f"Slimming webview.asar (source {raw_asar.stat().st_size / (1024 * 1024):.1f} MB)...")
        stats = slim_asar(raw_asar, out_asar)

    archive_bytes = out_asar.stat().st_size
    archive_sha256 = sha256_file(out_asar)
    manifest = {
        "schema": "codex.official.webview.v1",
        "sourceVersion": source_version,
        "archiveBytes": archive_bytes,
        "sha256": archive_sha256,
        "fileCount": stats["kept_count"],
        "strippedCount": stats["stripped_count"],
        "strippedBytes": stats["stripped_bytes"],
    }
    out_manifest.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(
        f"Prepared {out_asar} ({archive_bytes / (1024 * 1024):.1f} MB, "
        f"{stats['kept_count']} files kept, {stats['stripped_count']} optional media files stripped "
        f"saving {stats['stripped_bytes'] / (1024 * 1024):.1f} MB)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
