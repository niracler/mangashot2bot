#!/usr/bin/env python3
"""Thin wrapper around osxphotos + ImageMagick for mangashot2bot daily draft sync."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import mimetypes
import os
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
import uuid

MANGA_LABELS = {
    "Anime",
    "Art",
    "Cartoon",
    "Clip Art",
    "Comics",
    "Drawing",
    "Illustration",
    "Line Art",
    "Manga",
    "Sketch",
}

DEFAULT_STATE_DIR = Path.home() / ".local" / "state" / "mangashot2bot"
DEFAULT_CONFIG_FILE = Path.home() / ".config" / "mangashot2bot" / "env"


def load_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key:
            values[key] = value
    return values


def load_state(state_file: Path) -> dict:
    if not state_file.exists():
        return {"processed": {}, "last_scan_at": None}
    return json.loads(state_file.read_text(encoding="utf-8"))


def save_state(state_file: Path, state: dict) -> None:
    state_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = state_file.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(state_file)


def run_osxphotos(args: list[str], timeout: int = 90) -> subprocess.CompletedProcess[str]:
    cmd = ["uvx", "--offline", "osxphotos", *args]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if result.returncode != 0 and "No cached" in result.stderr:
        cmd = ["uvx", "osxphotos", *args]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if result.returncode != 0:
        raise RuntimeError(f"osxphotos failed ({result.returncode}): {result.stderr.strip()}")
    return result


def is_candidate_photo(photo: dict) -> bool:
    exif = photo.get("exif_info") or {}
    if exif.get("camera_make"):
        return False
    if photo.get("screenshot"):
        return True
    labels = set(photo.get("labels") or [])
    if not labels:
        return True
    return bool(labels & MANGA_LABELS)


def pick_best_local_source(photo: dict) -> tuple[Path | None, str]:
    if photo.get("hasadjustments") and photo.get("path_edited"):
        p = Path(photo["path_edited"])
        if p.exists():
            return p, "edited"
    if photo.get("path"):
        p = Path(photo["path"])
        if p.exists():
            return p, "original"

    derivatives = [
        Path(item)
        for item in (photo.get("path_derivatives") or [])
        if Path(item).exists()
    ]
    if derivatives:
        best = max(derivatives, key=lambda item: item.stat().st_size)
        return best, "derivative"
    return None, "missing"


def cmd_scan(args: argparse.Namespace) -> None:
    state_dir = Path(args.state_dir)
    state_file = state_dir / "state.json"
    work_dir = state_dir / "work"
    preview_dir = work_dir / "previews"
    preview_dir.mkdir(parents=True, exist_ok=True)

    state = load_state(state_file)
    processed: dict = state.setdefault("processed", {})

    today = dt.datetime.now().astimezone().date()
    from_date = args.from_date or (today - dt.timedelta(days=args.days)).isoformat()

    proc = run_osxphotos(["query", "--from-date", from_date, "--only-photos", "--json"])
    photos = json.loads(proc.stdout)

    scan_index_path = work_dir / "scan_index.json"
    scan_index: dict[str, dict] = (
        json.loads(scan_index_path.read_text(encoding="utf-8"))
        if scan_index_path.exists()
        else {}
    )

    candidates = []
    preview_errors = []
    for photo in sorted(photos, key=lambda x: x["date"], reverse=True):
        photo_uuid = photo["uuid"]
        if not args.include_processed and photo_uuid in processed:
            continue
        if not is_candidate_photo(photo):
            continue

        src_path, source_quality = pick_best_local_source(photo)
        preview_out = preview_dir / f"{photo_uuid}.jpg"
        preview_path_str: str | None = None
        if src_path is not None:
            try:
                subprocess.run(
                    [
                        "magick",
                        str(src_path),
                        "-auto-orient",
                        "-resize",
                        "1200x1200>",
                        "-quality",
                        "85",
                        "-strip",
                        str(preview_out),
                    ],
                    capture_output=True,
                    text=True,
                    check=True,
                )
            except subprocess.CalledProcessError as exc:
                preview_errors.append(
                    {
                        "uuid": photo_uuid,
                        "original_filename": photo.get("original_filename"),
                        "error": (exc.stderr or str(exc)).strip(),
                    }
                )
                continue
            preview_path_str = str(preview_out)
            scan_index[photo_uuid] = {
                "source_path": str(src_path),
                "source_quality": source_quality,
                "original_filename": photo.get("original_filename"),
                "date": photo["date"],
            }
        else:
            preview_errors.append(
                {
                    "uuid": photo_uuid,
                    "original_filename": photo.get("original_filename"),
                    "error": "no local original or derivative file available",
                }
            )
            continue

        search_info = photo.get("search_info") or {}
        detected_text = (
            search_info.get("detected_text", [])[:30]
            if isinstance(search_info, dict)
            else []
        )
        candidates.append(
            {
                "uuid": photo_uuid,
                "date": photo["date"],
                "original_filename": photo.get("original_filename"),
                "width": photo.get("width"),
                "height": photo.get("height"),
                "screenshot": bool(photo.get("screenshot")),
                "edited": bool(photo.get("hasadjustments")),
                "source_quality": source_quality,
                "labels": photo.get("labels") or [],
                "detected_text": detected_text,
                "preview_path": preview_path_str,
            }
        )
        if len(candidates) >= args.limit:
            break

    scan_index_path.write_text(json.dumps(scan_index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if not args.dry_run:
        state["last_scan_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
        save_state(state_file, state)

    print(
        json.dumps(
            {
                "from_date": from_date,
                "total_scanned": len(photos),
                "candidate_count": len(candidates),
                "candidates": candidates,
                "preview_errors": preview_errors,
            },
            ensure_ascii=False,
            indent=2,
        )
    )


def resolve_source_image(photo_uuid: str, state_dir: Path, download_missing: bool) -> tuple[Path, str]:
    scan_index_path = state_dir / "work" / "scan_index.json"
    if not download_missing and scan_index_path.exists():
        scan_index = json.loads(scan_index_path.read_text(encoding="utf-8"))
        entry = scan_index.get(photo_uuid)
        if entry:
            candidate = Path(entry["source_path"])
            if candidate.exists():
                return candidate, entry.get("source_quality", "local")

    proc = run_osxphotos(["query", "--uuid", photo_uuid, "--json"])
    items = json.loads(proc.stdout)
    if not items:
        raise RuntimeError(f"Photo UUID not found in Apple Photos: {photo_uuid}")
    photo = items[0]

    local_path, quality = pick_best_local_source(photo)
    if local_path is not None and (quality in ("original", "edited") or not download_missing):
        return local_path, quality

    if download_missing:
        export_dir = state_dir / "work" / "prepared" / photo_uuid / "export"
        if export_dir.exists():
            shutil.rmtree(export_dir)
        export_dir.mkdir(parents=True, exist_ok=True)
        run_osxphotos(
            [
                "export",
                str(export_dir),
                "--uuid",
                photo_uuid,
                "--download-missing",
                "--use-photokit",
                "--skip-original-if-edited",
                "--overwrite",
                "--filename",
                "{uuid}",
            ],
            timeout=45,
        )
        exported = [p for p in export_dir.iterdir() if p.is_file() and not p.name.startswith(".")]
        if exported:
            return exported[0], "downloaded"

    if local_path is not None:
        return local_path, quality
    raise RuntimeError(f"No local original or derivative available for UUID {photo_uuid}")


def image_dimensions(path: Path) -> tuple[int, int]:
    proc = subprocess.run(
        ["magick", "identify", "-format", "%w %h", str(path)],
        capture_output=True,
        text=True,
        check=True,
    )
    w_str, h_str = proc.stdout.strip().split()
    return int(w_str), int(h_str)


def parse_crop_box(raw: str) -> tuple[int, int, int, int]:
    parts = [int(x.strip()) for x in raw.split(",")]
    if len(parts) != 4:
        raise ValueError("Crop box must be 4 integers: ymin,xmin,ymax,xmax (0-1000)")
    ymin, xmin, ymax, xmax = parts
    if not (0 <= ymin < ymax <= 1000 and 0 <= xmin < xmax <= 1000):
        raise ValueError(f"Invalid normalized crop box: {raw}")
    return ymin, xmin, ymax, xmax


def make_thumbnail(src: Path, dst: Path) -> None:
    subprocess.run(
        [
            "magick",
            str(src),
            "-resize",
            "320x320>",
            "-quality",
            "80",
            "-strip",
            str(dst),
        ],
        check=True,
    )


def cmd_prepare(args: argparse.Namespace) -> None:
    state_dir = Path(args.state_dir)
    prep_dir = state_dir / "work" / "prepared" / args.uuid
    prep_dir.mkdir(parents=True, exist_ok=True)

    source_file, source_quality = resolve_source_image(args.uuid, state_dir, args.download_missing)

    full_path = prep_dir / "full.jpg"
    full_thumb_path = prep_dir / "full.th.jpg"
    subprocess.run(
        [
            "magick",
            str(source_file),
            "-auto-orient",
            "-resize",
            "1800x1800>",
            "-quality",
            "88",
            "-strip",
            str(full_path),
        ],
        check=True,
    )
    make_thumbnail(full_path, full_thumb_path)
    full_w, full_h = image_dimensions(full_path)

    has_separate_full = False
    if args.crop:
        ymin, xmin, ymax, xmax = parse_crop_box(args.crop)
        x = max(0, round(full_w * xmin / 1000))
        y = max(0, round(full_h * ymin / 1000))
        w = min(full_w - x, round(full_w * (xmax - xmin) / 1000))
        h = min(full_h - y, round(full_h * (ymax - ymin) / 1000))
        if w < 80 or h < 80:
            raise ValueError(f"Crop area too small ({w}x{h}px) for box {args.crop}")

        crop_path = prep_dir / "crop.jpg"
        crop_thumb_path = prep_dir / "crop.th.jpg"
        subprocess.run(
            [
                "magick",
                str(full_path),
                "-crop",
                f"{w}x{h}+{x}+{y}",
                "+repage",
                "-quality",
                "88",
                "-strip",
                str(crop_path),
            ],
            check=True,
        )
        make_thumbnail(crop_path, crop_thumb_path)
        crop_w, crop_h = image_dimensions(crop_path)
        has_separate_full = True
    else:
        crop_path = full_path
        crop_thumb_path = full_thumb_path
        crop_w, crop_h = full_w, full_h

    meta = {
        "uuid": args.uuid,
        "source_quality": source_quality,
        "has_separate_full": has_separate_full,
        "crop_image": str(crop_path),
        "crop_thumb": str(crop_thumb_path),
        "crop_size": [crop_w, crop_h],
        "full_image": str(full_path) if has_separate_full else None,
        "full_thumb": str(full_thumb_path) if has_separate_full else None,
        "full_size": [full_w, full_h],
    }
    (prep_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(meta, ensure_ascii=False, indent=2))


def encode_multipart(
    fields: dict[str, str],
    files: dict[str, Path],
) -> tuple[bytes, str]:
    boundary = f"----mangashot-{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for name, value in fields.items():
        chunks.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
            f"{value}\r\n".encode("utf-8")
        )
    for name, path in files.items():
        content_type = mimetypes.guess_type(path.name)[0] or "image/jpeg"
        chunks.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{name}"; filename="{path.name}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n".encode("utf-8")
        )
        chunks.append(path.read_bytes())
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def cmd_push(args: argparse.Namespace) -> None:
    state_dir = Path(args.state_dir)
    state_file = state_dir / "state.json"
    prep_dir = state_dir / "work" / "prepared" / args.uuid
    meta_path = prep_dir / "meta.json"
    if not meta_path.exists():
        raise FileNotFoundError(f"Prepared metadata not found: {meta_path}. Run 'prepare' first.")

    env_values = load_env_file(Path(args.config))
    worker_url = (os.environ.get("MANGASHOT_WORKER_URL") or env_values.get("MANGASHOT_WORKER_URL") or "").rstrip("/")
    token = os.environ.get("MANGASHOT_INGEST_TOKEN") or env_values.get("MANGASHOT_INGEST_TOKEN") or ""
    if not worker_url or not token:
        raise RuntimeError(
            f"Missing MANGASHOT_WORKER_URL or MANGASHOT_INGEST_TOKEN (checked env and {args.config})"
        )

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    fields = {
        "source_uuid": args.uuid,
        "title": args.title.strip(),
    }
    if args.tag:
        fields["tag"] = args.tag.strip().lstrip("#")

    files = {
        "crop_image": Path(meta["crop_image"]),
        "crop_thumb": Path(meta["crop_thumb"]),
    }
    if meta.get("has_separate_full"):
        files["full_image"] = Path(meta["full_image"])
        files["full_thumb"] = Path(meta["full_thumb"])

    body, content_type = encode_multipart(fields, files)
    req = urllib.request.Request(
        f"{worker_url}/api/drafts",
        data=body,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": content_type,
            "User-Agent": "mangashot2bot-sync/1.0",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            resp_data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Worker returned HTTP {exc.code}: {err_body}") from exc

    state = load_state(state_file)
    state.setdefault("processed", {})[args.uuid] = {
        "status": "pushed",
        "draft_id": resp_data.get("id"),
        "title": fields["title"],
        "at": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
    }
    save_state(state_file, state)

    shutil.rmtree(prep_dir, ignore_errors=True)
    preview_file = state_dir / "work" / "previews" / f"{args.uuid}.jpg"
    preview_file.unlink(missing_ok=True)

    print(json.dumps(resp_data, ensure_ascii=False, indent=2))


def cmd_mark_skipped(args: argparse.Namespace) -> None:
    state_dir = Path(args.state_dir)
    state_file = state_dir / "state.json"
    state = load_state(state_file)
    processed = state.setdefault("processed", {})
    now = dt.datetime.now().astimezone().isoformat(timespec="seconds")

    for photo_uuid in args.uuids:
        processed[photo_uuid] = {
            "status": "skipped",
            "reason": args.reason,
            "at": now,
        }
        (state_dir / "work" / "previews" / f"{photo_uuid}.jpg").unlink(missing_ok=True)
        shutil.rmtree(state_dir / "work" / "prepared" / photo_uuid, ignore_errors=True)

    save_state(state_file, state)
    print(json.dumps({"skipped": args.uuids, "count": len(args.uuids)}, ensure_ascii=False))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Apple Photos incremental manga sync helper")
    parser.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR), help="Directory for sync state and work files")
    sub = parser.add_subparsers(dest="command", required=True)

    p_scan = sub.add_parser("scan", help="Scan Apple Photos for new candidate manga images")
    p_scan.add_argument("--days", type=int, default=7, help="Rolling lookback window in days")
    p_scan.add_argument("--from-date", help="Explicit ISO start date (YYYY-MM-DD)")
    p_scan.add_argument("--limit", type=int, default=30, help="Max candidates to return")
    p_scan.add_argument("--include-processed", action="store_true", help="Include already processed UUIDs")
    p_scan.add_argument("--dry-run", action="store_true", help="Do not update last_scan_at")
    p_scan.set_defaults(func=cmd_scan)

    p_prep = sub.add_parser("prepare", help="Prepare crop/full JPEGs + thumbs from local original or derivative")
    p_prep.add_argument("--uuid", required=True, help="Apple Photos asset UUID")
    p_prep.add_argument("--crop", help="Normalized crop box ymin,xmin,ymax,xmax in 0..1000")
    p_prep.add_argument("--download-missing", action="store_true", help="Attempt iCloud download via PhotoKit")
    p_prep.set_defaults(func=cmd_prepare)

    p_push = sub.add_parser("push", help="Upload prepared draft to mangashot2bot /api/drafts")
    p_push.add_argument("--uuid", required=True, help="Apple Photos asset UUID")
    p_push.add_argument("--title", required=True, help="Suggested dialogue/title")
    p_push.add_argument("--tag", help="Optional suggested manga tag without #")
    p_push.add_argument("--config", default=str(DEFAULT_CONFIG_FILE), help="Env file path")
    p_push.set_defaults(func=cmd_push)

    p_skip = sub.add_parser("mark-skipped", help="Mark non-manga photo UUIDs as skipped in local state")
    p_skip.add_argument("--reason", default="not_manga", help="Skip reason")
    p_skip.add_argument("uuids", nargs="+", help="Apple Photos asset UUIDs")
    p_skip.set_defaults(func=cmd_mark_skipped)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
