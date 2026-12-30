"""
Pure-stdlib backup & restore engine for Piano Studio.
Supports full, user_data, score_omr, legacy data_only, and pre_restore archives,
with stage progress callbacks and thread-safe async BackupTaskManager.
Zero SQLAlchemy/FastAPI/pydantic imports so unit tests run cleanly without optional deps.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .practice_stats import (
    compute_practice_summary,
    normalize_frozen_dates,
    normalize_rest_weekdays,
)

BACKUP_SCHEMA_VERSION = 2
USER_DATA_TABLES = (
    "users",
    "user_library",
    "practice_sessions",
    "user_score_settings",
    "user_streak_settings",
)
USER_DATA_DELETE_ORDER = (
    "user_streak_settings",
    "user_score_settings",
    "practice_sessions",
    "user_library",
    "users",
)
SCORE_OMR_TABLES = ("scores", "omr_jobs")
SCORE_OMR_DELETE_ORDER = ("omr_jobs", "scores")
BACKUP_TABLES_ORDER = (
    "users",
    "scores",
    "user_library",
    "omr_jobs",
    "practice_sessions",
    "user_score_settings",
    "user_streak_settings",
)
DELETE_TABLES_ORDER = (
    "user_streak_settings",
    "user_score_settings",
    "practice_sessions",
    "omr_jobs",
    "user_library",
    "scores",
    "users",
)
ALREADY_COMPRESSED_EXTS = {".pdf", ".mxl", ".zip", ".gz", ".png", ".jpg", ".jpeg"}
MUSICXML_EXTS = {".musicxml", ".mxl", ".xml"}
MAX_ZIP_ENTRIES = 20000
MAX_ZIP_UNCOMPRESSED_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB guard
VALID_TURN_MODES = {"single", "half", "spread"}
VALID_METRONOME_MODES = {"audio_visual", "visual_only", "count_in_then_visual"}
VALID_TIME_SIG_NUMS = {2, 3, 4, 6}
VALID_TIME_SIG_DENS = {4, 8}
VALID_COUNT_IN_BARS = {0, 1, 2}
_BACKUP_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,120}\.zip$")
_SAFE_SLUG_RE = re.compile(r"[^A-Za-z0-9._-]+")
_ALIGN_PACK_RE = re.compile(r"^score_\d+\.align\.json$")
_LAYOUT_FILE_RE = re.compile(r"^score_\d+\.layout\.json$")

ProgressCallback = Callable[[str, int, int, int, str], None]


class BackupError(Exception):
    """Raised when backup or restore validation/operation fails."""


def _emit_progress(
    cb: ProgressCallback | None,
    stage: str,
    current: int,
    total: int,
    percent: int,
    message: str,
) -> None:
    if cb is None:
        return
    try:
        clamped = max(0, min(100, int(percent)))
        cb(stage, int(current), int(total), clamped, message)
    except Exception:
        pass


def validate_backup_filename(filename: str) -> str:
    raw = (filename or "").strip()
    if (
        not raw
        or ".." in raw
        or "/" in raw
        or "\\" in raw
        or not _BACKUP_FILENAME_RE.match(raw)
    ):
        raise BackupError(f"非法备份文件名：{filename!r}")
    return raw


def resolve_sqlite_path(database_url: str, fallback_data_dir: Path) -> Path:
    url = (database_url or "").strip()
    if url.startswith("sqlite:////"):
        return Path("/" + url[len("sqlite:////") :])
    if url.startswith("sqlite:///"):
        return Path(url[len("sqlite:///") :])
    return fallback_data_dir / "piano.db"


def _safe_username_slug(username: str) -> str:
    cleaned = _SAFE_SLUG_RE.sub("_", (username or "").strip()).strip("._-")
    return cleaned[:48] or "user"


def _normalize_ts_seconds(raw: Any) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, datetime):
        dt = raw if raw.tzinfo is not None else raw.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    text = str(raw).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp())


def _normalize_iso_string(raw: Any, fallback: str | None = None) -> str | None:
    if raw is None:
        return fallback
    text = str(raw).strip()
    if not text:
        return fallback
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return text
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def _sqlite_existing_tables(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    return {str(r[0]) for r in rows}


def _sqlite_table_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    rows = conn.execute(f'PRAGMA table_info("{table}")').fetchall()
    return [str(r[1]) for r in rows]


def _serialize_json_value(value: Any) -> Any:
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.isoformat()
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value


def _serialize_row(row: sqlite3.Row) -> dict[str, Any]:
    return {key: _serialize_json_value(row[key]) for key in row.keys()}


def _as_json_text(val: Any, default_text: str) -> str:
    if val is None:
        return default_text
    if isinstance(val, str):
        stripped = val.strip()
        return stripped if stripped else default_text
    return json.dumps(val, ensure_ascii=False)


def _is_ignored_asset_file(path: Path) -> bool:
    if not path.is_file():
        return True
    name = path.name
    return name.startswith(".") or name.endswith(".tmp")


def _atomic_write_stream(target_path: Path, src_stream) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target_path.name}.", suffix=".tmp", dir=str(target_path.parent)
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as dst:
            shutil.copyfileobj(src_stream, dst, length=1024 * 1024)
            dst.flush()
            os.fsync(dst.fileno())
        os.replace(tmp_path, target_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def _scan_align_dir(align_dir: Path) -> dict[str, int]:
    stats = {
        "align_files": 0,
        "musicxml_files": 0,
        "midi_and_other_align_files": 0,
        "align_packs": 0,
        "layouts": 0,
        "align_bytes": 0,
    }
    if not align_dir.is_dir():
        return stats
    for entry in align_dir.iterdir():
        if _is_ignored_asset_file(entry):
            continue
        size = entry.stat().st_size
        name = entry.name
        ext = entry.suffix.lower()
        stats["align_files"] += 1
        stats["align_bytes"] += size
        if _ALIGN_PACK_RE.match(name):
            stats["align_packs"] += 1
        elif _LAYOUT_FILE_RE.match(name):
            stats["layouts"] += 1
        elif ext in MUSICXML_EXTS:
            stats["musicxml_files"] += 1
        else:
            stats["midi_and_other_align_files"] += 1
    return stats


def _scan_pdf_dir(pdf_dir: Path) -> dict[str, int]:
    stats = {"pdf_files": 0, "pdf_bytes": 0}
    if not pdf_dir.is_dir():
        return stats
    for entry in pdf_dir.iterdir():
        if _is_ignored_asset_file(entry):
            continue
        stats["pdf_files"] += 1
        stats["pdf_bytes"] += entry.stat().st_size
    return stats


def export_db_tables(db_path: Path) -> dict[str, list[dict[str, Any]]]:
    if not db_path.is_file():
        raise BackupError(f"数据库文件不存在：{db_path}")
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        existing = _sqlite_existing_tables(conn)
        result: dict[str, list[dict[str, Any]]] = {}
        for table in BACKUP_TABLES_ORDER:
            if table not in existing:
                result[table] = []
                continue
            rows = conn.execute(f'SELECT * FROM "{table}" ORDER BY id ASC').fetchall()
            result[table] = [_serialize_row(r) for r in rows]
        return result
    finally:
        conn.close()


def _build_scores_index(scores_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    idx: list[dict[str, Any]] = []
    for s in scores_rows:
        if s.get("id") is None:
            continue
        idx.append(
            {
                "id": int(s["id"]),
                "title": str(s.get("title") or ""),
                "composer": str(s.get("composer") or ""),
            }
        )
    return idx


def _build_account_payload_from_tables(
    user_row: dict[str, Any],
    tables: dict[str, list[dict[str, Any]]],
    *,
    tz_offset_minutes: int = 480,
    daily_goal_minutes: int = 15,
    exported_at: str | None = None,
) -> dict[str, Any]:
    uid = int(user_row["id"])
    clamped_goal = max(5, min(180, int(daily_goal_minutes)))
    scores_by_id = {int(s["id"]): s for s in tables.get("scores", []) if s.get("id") is not None}

    library_items: list[dict[str, Any]] = []
    for item in tables.get("user_library", []):
        if int(item.get("user_id") or 0) != uid:
            continue
        sid = int(item.get("score_id") or 0)
        sc = scores_by_id.get(sid, {})
        library_items.append(
            {
                "score_id": sid,
                "score_title": str(sc.get("title") or ""),
                "composer": str(sc.get("composer") or ""),
                "preferred_turn_mode": str(item.get("preferred_turn_mode") or "half"),
                "last_page": int(item.get("last_page") or 1),
                "notes": str(item.get("notes") or ""),
                "added_at": item.get("added_at"),
            }
        )

    metronome_items: list[dict[str, Any]] = []
    for m in tables.get("user_score_settings", []):
        if int(m.get("user_id") or 0) != uid:
            continue
        sid = int(m.get("score_id") or 0)
        sc = scores_by_id.get(sid, {})
        metronome_items.append(
            {
                "score_id": sid,
                "score_title": str(sc.get("title") or ""),
                "composer": str(sc.get("composer") or ""),
                "bpm": int(m.get("bpm") or 90),
                "time_sig_num": int(m.get("time_sig_num") or 4),
                "time_sig_den": int(m.get("time_sig_den") or 4),
                "count_in_bars": int(m.get("count_in_bars") if m.get("count_in_bars") is not None else 1),
                "metronome_mode": str(m.get("metronome_mode") or "count_in_then_visual"),
            }
        )

    streak_row = next(
        (r for r in tables.get("user_streak_settings", []) if int(r.get("user_id") or 0) == uid),
        None,
    )
    rest_weekdays = normalize_rest_weekdays(streak_row.get("rest_weekdays_json") if streak_row else [])
    frozen_dates = normalize_frozen_dates(streak_row.get("frozen_dates_json") if streak_row else [])

    session_items: list[dict[str, Any]] = []
    summary_rows: list[dict[str, Any]] = []
    for sess in tables.get("practice_sessions", []):
        if int(sess.get("user_id") or 0) != uid:
            continue
        sid = int(sess.get("score_id") or 0)
        sc = scores_by_id.get(sid, {})
        title = str(sc.get("title") or f"乐谱 #{sid}")
        composer = str(sc.get("composer") or "")
        session_items.append(
            {
                "id": int(sess.get("id") or 0),
                "score_id": sid,
                "score_title": str(sc.get("title") or ""),
                "composer": composer,
                "started_at": sess.get("started_at"),
                "ended_at": sess.get("ended_at"),
                "duration_seconds": int(sess.get("duration_seconds") or 0),
                "metrics_json": _as_json_text(sess.get("metrics_json"), "{}"),
                "alignment_events_json": _as_json_text(sess.get("alignment_events_json"), "[]"),
            }
        )
        summary_rows.append(
            {
                "id": int(sess.get("id") or 0),
                "score_id": sid,
                "score_title": title,
                "composer": composer,
                "started_at": sess.get("started_at"),
                "ended_at": sess.get("ended_at"),
                "duration_seconds": int(sess.get("duration_seconds") or 0),
                "metrics_json": sess.get("metrics_json"),
            }
        )

    achievements_and_stats = compute_practice_summary(
        summary_rows,
        tz_offset_minutes=tz_offset_minutes,
        daily_goal_minutes=clamped_goal,
        rest_weekdays=rest_weekdays,
        stored_frozen_dates=frozen_dates,
    )

    return {
        "format": "piano-studio-account-backup",
        "schema_version": BACKUP_SCHEMA_VERSION,
        "exported_at": exported_at or datetime.now(timezone.utc).isoformat(),
        "user": {
            "id": uid,
            "username": str(user_row.get("username") or ""),
            "display_name": str(user_row.get("display_name") or ""),
            "role": str(user_row.get("role") or "user"),
            "is_active": bool(user_row.get("is_active", True)),
            "created_at": user_row.get("created_at"),
        },
        "daily_goal_minutes": clamped_goal,
        "library": library_items,
        "practice_sessions": session_items,
        "metronome_settings": metronome_items,
        "streak_settings": {
            "rest_weekdays": rest_weekdays,
            "frozen_dates": frozen_dates,
        },
        "achievements_and_stats": achievements_and_stats,
    }


def build_personal_account_backup(
    db_path: Path,
    user_id: int,
    *,
    tz_offset_minutes: int = 480,
    daily_goal_minutes: int = 15,
) -> dict[str, Any]:
    tables = export_db_tables(db_path)
    user_row = next((u for u in tables["users"] if int(u.get("id") or 0) == int(user_id)), None)
    if user_row is None:
        raise BackupError("用户不存在")
    return _build_account_payload_from_tables(
        user_row,
        tables,
        tz_offset_minutes=tz_offset_minutes,
        daily_goal_minutes=daily_goal_minutes,
    )


def _read_backup_zip_metadata(zip_path: Path) -> dict[str, Any]:
    stat = zip_path.stat()
    fallback_created = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
    meta: dict[str, Any] = {
        "filename": zip_path.name,
        "size_bytes": stat.st_size,
        "created_at": fallback_created,
        "backup_type": "unknown",
        "include_pdfs": False,
        "valid": False,
        "counts": {},
    }
    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            if "manifest.json" not in zf.namelist():
                return meta
            raw = zf.read("manifest.json")
            manifest = json.loads(raw.decode("utf-8"))
            if not isinstance(manifest, dict):
                return meta
            meta["created_at"] = str(manifest.get("created_at") or fallback_created)
            meta["backup_type"] = str(manifest.get("backup_type") or "unknown")
            meta["include_pdfs"] = bool(manifest.get("include_pdfs", False))
            meta["counts"] = manifest.get("counts") if isinstance(manifest.get("counts"), dict) else {}
            meta["valid"] = manifest.get("format") == "piano-studio-full-backup"
            return meta
    except Exception:
        return meta


def get_backup_overview(
    db_path: Path,
    pdf_dir: Path,
    align_dir: Path,
    backups_dir: Path,
) -> dict[str, Any]:
    table_counts = {t: 0 for t in BACKUP_TABLES_ORDER}
    if db_path.is_file():
        conn = sqlite3.connect(str(db_path), timeout=30.0)
        try:
            existing = _sqlite_existing_tables(conn)
            for table in BACKUP_TABLES_ORDER:
                if table in existing:
                    row = conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()
                    table_counts[table] = int(row[0]) if row else 0
        finally:
            conn.close()

    pdf_stats = _scan_pdf_dir(pdf_dir)
    align_stats = _scan_align_dir(align_dir)

    backups: list[dict[str, Any]] = []
    if backups_dir.is_dir():
        zips = [
            p
            for p in backups_dir.iterdir()
            if p.is_file() and p.suffix.lower() == ".zip" and not p.name.startswith(".")
        ]
        zips.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        for zp in zips:
            backups.append(_read_backup_zip_metadata(zp))

    return {
        "live_stats": {
            "users": table_counts["users"],
            "scores": table_counts["scores"],
            "user_library": table_counts["user_library"],
            "omr_jobs": table_counts["omr_jobs"],
            "practice_sessions": table_counts["practice_sessions"],
            "user_score_settings": table_counts["user_score_settings"],
            "user_streak_settings": table_counts["user_streak_settings"],
            "pdf_files": pdf_stats["pdf_files"],
            "pdf_bytes": pdf_stats["pdf_bytes"],
            "musicxml_files": align_stats["musicxml_files"],
            "midi_and_other_align_files": align_stats["midi_and_other_align_files"],
            "align_packs": align_stats["align_packs"],
            "layouts": align_stats["layouts"],
            "align_bytes": align_stats["align_bytes"],
        },
        "backups": backups,
        "backups_dir_display": "/data/backups",
    }


def _choose_unique_backup_path(backups_dir: Path, prefix: str, backup_type: str) -> Path:
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    safe_prefix = _SAFE_SLUG_RE.sub("-", prefix).strip("-") or "piano-backup"
    safe_type = _SAFE_SLUG_RE.sub("-", backup_type).strip("-") or "full"
    candidate = backups_dir / f"{safe_prefix}-{safe_type}-{ts}.zip"
    counter = 1
    while candidate.exists():
        candidate = backups_dir / f"{safe_prefix}-{safe_type}-{ts}-{counter}.zip"
        counter += 1
    return candidate


def _snapshot_sqlite_db(src_db_path: Path, dst_db_path: Path) -> None:
    if not src_db_path.is_file():
        raise BackupError(f"数据库文件不存在：{src_db_path}")
    src_conn = sqlite3.connect(str(src_db_path), timeout=30.0)
    dst_conn = sqlite3.connect(str(dst_db_path), timeout=30.0)
    try:
        src_conn.backup(dst_conn)
    finally:
        dst_conn.close()
        src_conn.close()


def create_full_backup_zip(
    db_path: Path,
    pdf_dir: Path,
    align_dir: Path,
    external_sources_path: Path,
    backups_dir: Path,
    *,
    include_pdfs: bool = True,
    include_align_files: bool = True,
    backup_type: str | None = None,
    filename_prefix: str = "piano-backup",
    tz_offset_minutes: int = 480,
    on_progress: ProgressCallback | None = None,
) -> dict[str, Any]:
    backups_dir.mkdir(parents=True, exist_ok=True)
    if backup_type is not None:
        resolved_type = backup_type
    else:
        resolved_type = "full" if include_pdfs else "data_only"

    if resolved_type == "user_data":
        eff_pdfs = False
        eff_align = False
        include_sqlite_file = False
        include_accounts = True
        include_ext_sources = False
    elif resolved_type == "score_omr":
        eff_pdfs = False
        eff_align = True
        include_sqlite_file = False
        include_accounts = False
        include_ext_sources = True
    elif resolved_type == "pre_restore":
        eff_pdfs = False
        eff_align = True
        include_sqlite_file = True
        include_accounts = True
        include_ext_sources = True
    elif resolved_type == "data_only":
        eff_pdfs = False
        eff_align = include_align_files
        include_sqlite_file = True
        include_accounts = True
        include_ext_sources = True
    else:
        resolved_type = "full"
        eff_pdfs = bool(include_pdfs)
        eff_align = bool(include_align_files)
        include_sqlite_file = True
        include_accounts = True
        include_ext_sources = True

    final_zip = _choose_unique_backup_path(backups_dir, filename_prefix, resolved_type)
    tmp_zip = backups_dir / f".{final_zip.name}.tmp"
    created_at = datetime.now(timezone.utc).isoformat()

    snap_fd, snap_name = tempfile.mkstemp(prefix="piano-snap-", suffix=".db")
    os.close(snap_fd)
    snap_path = Path(snap_name)

    try:
        _emit_progress(on_progress, "snapshot_db", 0, 1, 5, "正在创建 SQLite 在线快照...")
        _snapshot_sqlite_db(db_path, snap_path)
        _emit_progress(on_progress, "export_tables", 0, 1, 15, "正在导出数据库表结构与记录...")
        tables = export_db_tables(snap_path)

        pdf_entries = (
            sorted((p for p in pdf_dir.iterdir() if not _is_ignored_asset_file(p)), key=lambda p: p.name)
            if (eff_pdfs and pdf_dir.is_dir())
            else []
        )
        align_entries = (
            sorted((p for p in align_dir.iterdir() if not _is_ignored_asset_file(p)), key=lambda p: p.name)
            if (eff_align and align_dir.is_dir())
            else []
        )

        pdf_files = 0
        pdf_bytes = 0
        align_files = 0
        musicxml_files = 0
        align_packs = 0
        layouts = 0
        align_bytes = 0
        account_summaries = 0

        if resolved_type == "user_data":
            export_tables_map = {t: tables.get(t, []) for t in USER_DATA_TABLES}
            scores_index = _build_scores_index(tables.get("scores", []))
        elif resolved_type == "score_omr":
            export_tables_map = {t: tables.get(t, []) for t in SCORE_OMR_TABLES}
            scores_index = None
        else:
            export_tables_map = {t: tables.get(t, []) for t in BACKUP_TABLES_ORDER}
            scores_index = _build_scores_index(tables.get("scores", []))

        with zipfile.ZipFile(tmp_zip, "w", allowZip64=True) as zf:
            if include_sqlite_file:
                zf.write(snap_path, arcname="db/piano.db", compress_type=zipfile.ZIP_DEFLATED)

            data_payload: dict[str, Any] = {
                "format": "piano-studio-db-export",
                "schema_version": BACKUP_SCHEMA_VERSION,
                "backup_type": resolved_type,
                "created_at": created_at,
                "tables": export_tables_map,
            }
            if scores_index is not None:
                data_payload["scores_index"] = scores_index

            zf.writestr(
                "db/data.json",
                json.dumps(data_payload, ensure_ascii=False, indent=2),
                compress_type=zipfile.ZIP_DEFLATED,
            )

            if include_accounts:
                users_list = tables.get("users", [])
                total_users = max(1, len(users_list))
                for idx, user_row in enumerate(users_list, 1):
                    uid = int(user_row.get("id") or 0)
                    slug = _safe_username_slug(str(user_row.get("username") or "user"))
                    summary_payload = _build_account_payload_from_tables(
                        user_row,
                        tables,
                        tz_offset_minutes=tz_offset_minutes,
                        daily_goal_minutes=15,
                        exported_at=created_at,
                    )
                    zf.writestr(
                        f"accounts/{uid}_{slug}.summary.json",
                        json.dumps(summary_payload, ensure_ascii=False, indent=2),
                        compress_type=zipfile.ZIP_DEFLATED,
                    )
                    account_summaries += 1
                    _emit_progress(
                        on_progress,
                        "account_summaries",
                        idx,
                        total_users,
                        20 + round(10 * idx / total_users),
                        f"正在导出账号快照 {idx}/{total_users}...",
                    )

            if include_ext_sources and external_sources_path.is_file():
                zf.write(
                    external_sources_path,
                    arcname="files/external_sources.json",
                    compress_type=zipfile.ZIP_DEFLATED,
                )

            if pdf_entries:
                total_pdfs = len(pdf_entries)
                for idx, entry in enumerate(pdf_entries, 1):
                    zf.write(entry, arcname=f"files/pdf/{entry.name}", compress_type=zipfile.ZIP_STORED)
                    pdf_files += 1
                    pdf_bytes += entry.stat().st_size
                    _emit_progress(
                        on_progress,
                        "pack_pdfs",
                        idx,
                        total_pdfs,
                        30 + round(40 * idx / total_pdfs),
                        f"正在打包 PDF 乐谱 {idx}/{total_pdfs}...",
                    )
            else:
                _emit_progress(on_progress, "pack_pdfs", 0, 0, 70, "跳过 PDF 原文件...")

            if align_entries:
                total_align = len(align_entries)
                for idx, entry in enumerate(align_entries, 1):
                    ext = entry.suffix.lower()
                    ctype = zipfile.ZIP_STORED if ext in ALREADY_COMPRESSED_EXTS else zipfile.ZIP_DEFLATED
                    zf.write(entry, arcname=f"files/align/{entry.name}", compress_type=ctype)
                    align_files += 1
                    align_bytes += entry.stat().st_size
                    if _ALIGN_PACK_RE.match(entry.name):
                        align_packs += 1
                    elif _LAYOUT_FILE_RE.match(entry.name):
                        layouts += 1
                    elif ext in MUSICXML_EXTS:
                        musicxml_files += 1
                    if idx == total_align or idx % 5 == 0 or total_align <= 20:
                        _emit_progress(
                            on_progress,
                            "pack_align",
                            idx,
                            total_align,
                            70 + round(25 * idx / total_align),
                            f"正在打包识别/对齐文件 {idx}/{total_align}...",
                        )
            else:
                _emit_progress(on_progress, "pack_align", 0, 0, 95, "完成文件打包...")

            counts = {
                "users": len(export_tables_map.get("users", [])),
                "scores": len(export_tables_map.get("scores", [])),
                "user_library": len(export_tables_map.get("user_library", [])),
                "omr_jobs": len(export_tables_map.get("omr_jobs", [])),
                "practice_sessions": len(export_tables_map.get("practice_sessions", [])),
                "user_score_settings": len(export_tables_map.get("user_score_settings", [])),
                "user_streak_settings": len(export_tables_map.get("user_streak_settings", [])),
                "pdf_files": pdf_files,
                "pdf_bytes": pdf_bytes,
                "align_files": align_files,
                "musicxml_files": musicxml_files,
                "align_packs": align_packs,
                "layouts": layouts,
                "align_bytes": align_bytes,
                "account_summaries": account_summaries,
            }
            manifest = {
                "format": "piano-studio-full-backup",
                "schema_version": BACKUP_SCHEMA_VERSION,
                "backup_type": resolved_type,
                "created_at": created_at,
                "include_pdfs": bool(eff_pdfs),
                "include_align_files": bool(eff_align),
                "counts": counts,
            }
            zf.writestr(
                "manifest.json",
                json.dumps(manifest, ensure_ascii=False, indent=2),
                compress_type=zipfile.ZIP_DEFLATED,
            )

        _emit_progress(on_progress, "finalize", 1, 1, 98, "正在落盘校验备份包...")
        os.replace(tmp_zip, final_zip)
        meta = _read_backup_zip_metadata(final_zip)
        _emit_progress(on_progress, "done", 1, 1, 100, f"备份完成：{meta['filename']}")
        return meta
    except Exception:
        tmp_zip.unlink(missing_ok=True)
        raise
    finally:
        snap_path.unlink(missing_ok=True)


def _validate_zip_entry_name(name: str) -> list[str]:
    if not name or "\\" in name or name.startswith("/") or "\x00" in name:
        raise BackupError(f"备份包包含非法路径：{name!r}")
    parts = [p for p in name.split("/") if p != ""]
    if any(p in (".", "..") for p in parts):
        raise BackupError(f"备份包包含越界路径：{name!r}")
    return parts


def _detect_backup_type(manifest: dict[str, Any] | None, data_payload: dict[str, Any]) -> str:
    for candidate in (
        (manifest or {}).get("backup_type"),
        data_payload.get("backup_type"),
    ):
        if candidate in ("full", "user_data", "score_omr", "data_only", "pre_restore"):
            return str(candidate)
    tables = data_payload.get("tables") if isinstance(data_payload.get("tables"), dict) else {}
    keys = set(tables.keys())
    if "users" in keys and "scores" not in keys:
        return "user_data"
    if "scores" in keys and "users" not in keys:
        return "score_omr"
    return "full"


def _build_score_resolver(
    live_score_rows: list[sqlite3.Row],
    scores_index: list[dict[str, Any]] | None = None,
):
    by_id: dict[int, tuple[str, str]] = {}
    by_title_composer: dict[tuple[str, str], int] = {}
    by_title: dict[str, int] = {}
    for row in live_score_rows:
        sid = int(row["id"])
        nt = str(row["title"] or "").strip().lower()
        nc = str(row["composer"] or "").strip().lower()
        by_id[sid] = (nt, nc)
        if nt:
            by_title_composer.setdefault((nt, nc), sid)
            by_title.setdefault(nt, sid)

    index_by_id: dict[int, tuple[str, str]] = {}
    for entry in scores_index or []:
        if not isinstance(entry, dict) or entry.get("id") is None:
            continue
        index_by_id[int(entry["id"])] = (
            str(entry.get("title") or "").strip().lower(),
            str(entry.get("composer") or "").strip().lower(),
        )

    def resolve(raw_sid: Any, score_title: str = "", composer: str = "") -> int | None:
        sid = (
            int(raw_sid)
            if isinstance(raw_sid, (int, float)) and not isinstance(raw_sid, bool)
            else None
        )
        nt = str(score_title or "").strip().lower()
        nc = str(composer or "").strip().lower()
        if (not nt) and sid is not None and sid in index_by_id:
            nt, nc = index_by_id[sid]
        if sid is not None and sid in by_id:
            existing_title, _ = by_id[sid]
            if not nt or existing_title == nt:
                return sid
        if nt and (nt, nc) in by_title_composer:
            return by_title_composer[(nt, nc)]
        if nt and nt in by_title:
            return by_title[nt]
        if sid is not None and sid in by_id:
            return sid
        return None

    return resolve


def restore_from_backup_zip(
    zip_path: Path,
    db_path: Path,
    pdf_dir: Path,
    align_dir: Path,
    external_sources_path: Path,
    backups_dir: Path,
    *,
    create_safety_backup: bool = True,
    on_progress: ProgressCallback | None = None,
) -> dict[str, Any]:
    if not zip_path.is_file():
        raise BackupError("备份文件不存在")

    _emit_progress(on_progress, "validate_zip", 0, 1, 5, "正在校验备份包完整性...")
    try:
        zf = zipfile.ZipFile(zip_path, "r")
    except zipfile.BadZipFile as exc:
        raise BackupError("不是有效的 .zip 备份包") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise BackupError(f"备份包文件数量过多（超过 {MAX_ZIP_ENTRIES}）")

        total_uncompressed = 0
        pdf_entries: list[tuple[zipfile.ZipInfo, str]] = []
        align_entries: list[tuple[zipfile.ZipInfo, str]] = []
        ext_sources_info: zipfile.ZipInfo | None = None
        has_data_json = False
        has_manifest = False

        for info in infos:
            total_uncompressed += max(0, int(info.file_size))
            if total_uncompressed > MAX_ZIP_UNCOMPRESSED_BYTES:
                raise BackupError("备份包解压体积超过安全上限（4 GB）")
            if info.is_dir():
                _validate_zip_entry_name(info.filename.rstrip("/"))
                continue
            parts = _validate_zip_entry_name(info.filename)
            if parts == ["manifest.json"]:
                has_manifest = True
            elif parts == ["db", "data.json"]:
                has_data_json = True
            elif parts == ["files", "external_sources.json"]:
                ext_sources_info = info
            elif len(parts) == 3 and parts[0] == "files" and parts[1] == "pdf":
                pdf_entries.append((info, parts[2]))
            elif len(parts) == 3 and parts[0] == "files" and parts[1] == "align":
                align_entries.append((info, parts[2]))
            elif parts[0] == "files" and parts[1] in ("pdf", "align"):
                raise BackupError(f"备份包资产目录层级异常：{info.filename!r}")

        if not has_data_json:
            raise BackupError("备份包缺少 db/data.json，无法安全恢复")

        manifest: dict[str, Any] | None = None
        if has_manifest:
            try:
                parsed_manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
                if isinstance(parsed_manifest, dict):
                    manifest = parsed_manifest
            except Exception:
                manifest = None

        try:
            data_payload = json.loads(zf.read("db/data.json").decode("utf-8"))
        except Exception as exc:
            raise BackupError(f"无法解析 db/data.json：{exc}") from exc

        if not isinstance(data_payload, dict) or not isinstance(data_payload.get("tables"), dict):
            raise BackupError("db/data.json 格式无效")

        tables: dict[str, Any] = data_payload["tables"]
        btype = _detect_backup_type(manifest, data_payload)

        if btype == "score_omr":
            scores_rows = tables.get("scores")
            if not isinstance(scores_rows, list):
                raise BackupError("乐谱识别备份包缺少有效的 scores 表")
            for t in SCORE_OMR_TABLES:
                if not isinstance(tables.get(t, []), list):
                    raise BackupError(f"备份包中的 {t} 表数据格式无效")
        elif btype == "user_data":
            users_rows = tables.get("users")
            if not isinstance(users_rows, list) or len(users_rows) == 0:
                raise BackupError("用户数据备份包中的 users 表为空，已拒绝恢复以防锁死系统")
            for t in USER_DATA_TABLES:
                if not isinstance(tables.get(t, []), list):
                    raise BackupError(f"备份包中的 {t} 表数据格式无效")
        else:
            users_rows = tables.get("users")
            if not isinstance(users_rows, list) or len(users_rows) == 0:
                raise BackupError("备份包中的 users 表为空，已拒绝恢复以防锁死系统")
            for t in BACKUP_TABLES_ORDER:
                if not isinstance(tables.get(t, []), list):
                    raise BackupError(f"备份包中的 {t} 表数据格式无效")

        safety_backup_filename: str | None = None
        if create_safety_backup and db_path.is_file():
            _emit_progress(on_progress, "safety_backup", 0, 1, 10, "正在生成恢复前安全快照...")
            safety_meta = create_full_backup_zip(
                db_path=db_path,
                pdf_dir=pdf_dir,
                align_dir=align_dir,
                external_sources_path=external_sources_path,
                backups_dir=backups_dir,
                include_pdfs=False,
                include_align_files=True,
                backup_type="pre_restore",
                filename_prefix="pre-restore",
                on_progress=lambda _st, _c, _tot, pct, _m: _emit_progress(
                    on_progress,
                    "safety_backup",
                    _c,
                    _tot,
                    10 + round(pct * 0.2),
                    "正在生成恢复前安全快照...",
                ),
            )
            safety_backup_filename = str(safety_meta["filename"])

        # Restore files according to backup type
        eff_pdf_entries = [] if btype in ("user_data", "score_omr") else pdf_entries
        eff_align_entries = [] if btype == "user_data" else align_entries
        eff_ext_info = None if btype == "user_data" else ext_sources_info

        total_files = len(eff_pdf_entries) + len(eff_align_entries) + (1 if eff_ext_info else 0)
        done_files = 0
        restored_pdf_files = 0
        restored_align_files = 0
        restored_external_sources = False

        if eff_pdf_entries:
            pdf_dir.mkdir(parents=True, exist_ok=True)
            for info, filename in eff_pdf_entries:
                with zf.open(info, "r") as src:
                    _atomic_write_stream(pdf_dir / filename, src)
                restored_pdf_files += 1
                done_files += 1
                _emit_progress(
                    on_progress,
                    "restore_files",
                    done_files,
                    total_files,
                    30 + round(40 * done_files / max(1, total_files)),
                    f"正在恢复 PDF 文件 {done_files}/{total_files}...",
                )

        if eff_align_entries:
            align_dir.mkdir(parents=True, exist_ok=True)
            for info, filename in eff_align_entries:
                with zf.open(info, "r") as src:
                    _atomic_write_stream(align_dir / filename, src)
                restored_align_files += 1
                done_files += 1
                if done_files == total_files or done_files % 5 == 0 or total_files <= 20:
                    _emit_progress(
                        on_progress,
                        "restore_files",
                        done_files,
                        total_files,
                        30 + round(40 * done_files / max(1, total_files)),
                        f"正在恢复识别/对齐文件 {done_files}/{total_files}...",
                    )

        if eff_ext_info is not None:
            with zf.open(eff_ext_info, "r") as src:
                _atomic_write_stream(external_sources_path, src)
            restored_external_sources = True
            done_files += 1
            _emit_progress(on_progress, "restore_files", done_files, total_files, 70, "正在恢复外部索引...")
        elif total_files == 0:
            _emit_progress(on_progress, "restore_files", 0, 0, 70, "无需恢复资产文件...")

        # Atomic targeted database restoration inside a single SQLite transaction
        _emit_progress(on_progress, "restore_db", 0, 1, 75, "正在原子写入数据库...")
        restored_counts = {t: 0 for t in BACKUP_TABLES_ORDER}
        skipped_unmatched_scores = 0

        if btype == "user_data":
            target_delete_order = USER_DATA_DELETE_ORDER
            target_insert_order = USER_DATA_TABLES
        elif btype == "score_omr":
            target_delete_order = SCORE_OMR_DELETE_ORDER
            target_insert_order = SCORE_OMR_TABLES
        else:
            target_delete_order = DELETE_TABLES_ORDER
            target_insert_order = BACKUP_TABLES_ORDER

        conn = sqlite3.connect(str(db_path), timeout=30.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.isolation_level = None
            existing = _sqlite_existing_tables(conn)

            resolver = None
            if btype == "user_data" and "scores" in existing:
                live_scores = conn.execute("SELECT id, title, composer FROM scores ORDER BY id ASC").fetchall()
                raw_index = data_payload.get("scores_index")
                resolver = _build_score_resolver(
                    live_scores, raw_index if isinstance(raw_index, list) else None
                )

            conn.execute("PRAGMA foreign_keys = OFF")
            conn.execute("BEGIN IMMEDIATE")
            try:
                for table in target_delete_order:
                    if table in existing:
                        conn.execute(f'DELETE FROM "{table}"')

                total_tables = max(1, len(target_insert_order))
                for t_idx, table in enumerate(target_insert_order, 1):
                    if table not in existing:
                        continue
                    actual_cols = _sqlite_table_columns(conn, table)
                    actual_col_set = set(actual_cols)
                    rows = tables.get(table, [])
                    seen_unique_pairs: set[tuple[Any, Any]] = set()
                    for row in rows:
                        if not isinstance(row, dict):
                            continue
                        row_to_insert = dict(row)
                        if (
                            btype == "user_data"
                            and resolver is not None
                            and table in ("user_library", "practice_sessions", "user_score_settings")
                        ):
                            mapped_sid = resolver(row_to_insert.get("score_id"))
                            if mapped_sid is None:
                                skipped_unmatched_scores += 1
                                continue
                            row_to_insert["score_id"] = mapped_sid
                            if table in ("user_library", "user_score_settings"):
                                pair = (row_to_insert.get("user_id"), mapped_sid)
                                if pair in seen_unique_pairs:
                                    continue
                                seen_unique_pairs.add(pair)

                        cols = [c for c in actual_cols if c in row_to_insert and c in actual_col_set]
                        if not cols:
                            continue
                        col_sql = ", ".join(f'"{c}"' for c in cols)
                        placeholders = ", ".join("?" for _ in cols)
                        values = [row_to_insert[c] for c in cols]
                        conn.execute(
                            f'INSERT INTO "{table}" ({col_sql}) VALUES ({placeholders})',
                            values,
                        )
                        restored_counts[table] += 1
                    _emit_progress(
                        on_progress,
                        "restore_db",
                        t_idx,
                        total_tables,
                        75 + round(23 * t_idx / total_tables),
                        f"正在恢复数据表 {table} ({restored_counts[table]} 行)...",
                    )
                conn.execute("COMMIT")
            except Exception as exc:
                conn.execute("ROLLBACK")
                raise BackupError(f"恢复数据库失败，已自动回滚：{exc}") from exc
            finally:
                conn.execute("PRAGMA foreign_keys = ON")
        finally:
            conn.close()

        if btype == "user_data":
            msg = (
                f"用户数据恢复完成：账号 {restored_counts['users']} 个、"
                f"收藏 {restored_counts['user_library']} 条、"
                f"练琴记录 {restored_counts['practice_sessions']} 条、"
                f"节拍偏好 {restored_counts['user_score_settings']} 条、"
                f"冻结/休息日 {restored_counts['user_streak_settings']} 条"
            )
            if skipped_unmatched_scores > 0:
                msg += f"（有 {skipped_unmatched_scores} 条因当前曲库找不到对应乐谱而跳过）"
        elif btype == "score_omr":
            msg = (
                f"乐谱识别数据恢复完成：乐谱记录 {restored_counts['scores']} 首、"
                f"OMR 任务 {restored_counts['omr_jobs']} 条、"
                f"识别/对齐文件 {restored_align_files} 个（现有用户与 PDF 已保留）"
            )
        else:
            msg = (
                f"恢复完成：账号 {restored_counts['users']} 个、"
                f"乐谱记录 {restored_counts['scores']} 首、"
                f"收藏 {restored_counts['user_library']} 条、"
                f"练琴记录 {restored_counts['practice_sessions']} 条、"
                f"PDF {restored_pdf_files} 个、识别/对齐文件 {restored_align_files} 个"
            )

        if safety_backup_filename:
            msg += f"（已自动生成恢复前快照 {safety_backup_filename}）"

        result = {
            "ok": True,
            "backup_type": btype,
            "safety_backup_filename": safety_backup_filename,
            "restored_users": restored_counts["users"],
            "restored_scores": restored_counts["scores"],
            "restored_user_library": restored_counts["user_library"],
            "restored_omr_jobs": restored_counts["omr_jobs"],
            "restored_practice_sessions": restored_counts["practice_sessions"],
            "restored_user_score_settings": restored_counts["user_score_settings"],
            "restored_user_streak_settings": restored_counts["user_streak_settings"],
            "skipped_unmatched_scores": skipped_unmatched_scores,
            "restored_pdf_files": restored_pdf_files,
            "restored_align_files": restored_align_files,
            "restored_external_sources": restored_external_sources,
            "message": msg,
        }
        _emit_progress(on_progress, "done", 1, 1, 100, msg)
        return result


def restore_personal_account_backup(
    db_path: Path,
    user_id: int,
    payload: dict[str, Any],
) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise BackupError("备份 JSON 根节点必须是对象")

    fmt = payload.get("format")
    if fmt is not None and fmt != "piano-studio-account-backup":
        raise BackupError("不支持的个人备份文件格式")

    library_in = payload.get("library", [])
    sessions_in = payload.get("practice_sessions", [])
    metronome_in = payload.get("metronome_settings", [])
    streak_in = payload.get("streak_settings")
    if not isinstance(library_in, list) or not isinstance(sessions_in, list):
        raise BackupError("个人备份文件缺少有效的 library 或 practice_sessions 列表")

    restored_goal: int | None = None
    raw_goal = payload.get("daily_goal_minutes")
    if isinstance(raw_goal, (int, float)) and not isinstance(raw_goal, bool):
        restored_goal = max(5, min(180, int(raw_goal)))

    conn = sqlite3.connect(str(db_path), timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        user_exists = conn.execute("SELECT id FROM users WHERE id = ?", (int(user_id),)).fetchone()
        if not user_exists:
            raise BackupError("当前账号不存在")

        existing_tables = _sqlite_existing_tables(conn)
        score_rows = conn.execute("SELECT id, title, composer FROM scores ORDER BY id ASC").fetchall()
        resolver = _build_score_resolver(score_rows)

        library_added = 0
        library_updated = 0
        library_skipped_missing = 0
        sessions_added = 0
        sessions_skipped_dup = 0
        sessions_skipped_missing = 0
        metronome_restored = 0
        now_iso = datetime.now(timezone.utc).isoformat()

        conn.isolation_level = None
        conn.execute("BEGIN IMMEDIATE")
        try:
            for item in library_in:
                if not isinstance(item, dict):
                    continue
                target_sid = resolver(
                    item.get("score_id"),
                    str(item.get("score_title") or ""),
                    str(item.get("composer") or ""),
                )
                if target_sid is None:
                    library_skipped_missing += 1
                    continue
                mode = str(item.get("preferred_turn_mode") or "half").strip()
                if mode not in VALID_TURN_MODES:
                    mode = "half"
                try:
                    last_page = max(1, int(item.get("last_page") or 1))
                except (TypeError, ValueError):
                    last_page = 1
                notes = str(item.get("notes") or "")
                added_at = _normalize_iso_string(item.get("added_at"), fallback=now_iso)

                existing_lib = conn.execute(
                    "SELECT id FROM user_library WHERE user_id = ? AND score_id = ?",
                    (int(user_id), target_sid),
                ).fetchone()
                if existing_lib:
                    conn.execute(
                        "UPDATE user_library SET preferred_turn_mode = ?, last_page = ?, notes = ? WHERE id = ?",
                        (mode, last_page, notes, int(existing_lib["id"])),
                    )
                    library_updated += 1
                else:
                    conn.execute(
                        "INSERT INTO user_library (user_id, score_id, preferred_turn_mode, last_page, notes, added_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        (int(user_id), target_sid, mode, last_page, notes, added_at),
                    )
                    library_added += 1

            existing_session_rows = conn.execute(
                "SELECT score_id, started_at, duration_seconds FROM practice_sessions WHERE user_id = ?",
                (int(user_id),),
            ).fetchall()
            existing_keys: set[tuple[int, int | None, int]] = set()
            for srow in existing_session_rows:
                existing_keys.add(
                    (
                        int(srow["score_id"]),
                        _normalize_ts_seconds(srow["started_at"]),
                        max(0, int(srow["duration_seconds"] or 0)),
                    )
                )

            for item in sessions_in:
                if not isinstance(item, dict):
                    continue
                target_sid = resolver(
                    item.get("score_id"),
                    str(item.get("score_title") or ""),
                    str(item.get("composer") or ""),
                )
                if target_sid is None:
                    sessions_skipped_missing += 1
                    continue
                try:
                    dur = max(0, int(item.get("duration_seconds") or 0))
                except (TypeError, ValueError):
                    dur = 0
                started_iso = _normalize_iso_string(item.get("started_at"), fallback=now_iso)
                ended_iso = _normalize_iso_string(item.get("ended_at"), fallback=None)
                dedup_key = (target_sid, _normalize_ts_seconds(started_iso), dur)
                if dedup_key in existing_keys:
                    sessions_skipped_dup += 1
                    continue
                metrics_text = _as_json_text(item.get("metrics_json"), "{}")
                events_text = _as_json_text(item.get("alignment_events_json"), "[]")
                conn.execute(
                    "INSERT INTO practice_sessions "
                    "(user_id, score_id, started_at, ended_at, duration_seconds, metrics_json, alignment_events_json) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (int(user_id), target_sid, started_iso, ended_iso, dur, metrics_text, events_text),
                )
                existing_keys.add(dedup_key)
                sessions_added += 1

            # Restore per-score metronome settings if table exists
            if "user_score_settings" in existing_tables and isinstance(metronome_in, list):
                for item in metronome_in:
                    if not isinstance(item, dict):
                        continue
                    target_sid = resolver(
                        item.get("score_id"),
                        str(item.get("score_title") or ""),
                        str(item.get("composer") or ""),
                    )
                    if target_sid is None:
                        continue
                    bpm = max(30, min(240, int(item.get("bpm") or 90)))
                    sig_num = int(item.get("time_sig_num") or 4)
                    if sig_num not in VALID_TIME_SIG_NUMS:
                        sig_num = 4
                    sig_den = int(item.get("time_sig_den") or 4)
                    if sig_den not in VALID_TIME_SIG_DENS:
                        sig_den = 4
                    count_in = int(item.get("count_in_bars") if item.get("count_in_bars") is not None else 1)
                    if count_in not in VALID_COUNT_IN_BARS:
                        count_in = 1
                    mmode = str(item.get("metronome_mode") or "count_in_then_visual")
                    if mmode not in VALID_METRONOME_MODES:
                        mmode = "count_in_then_visual"

                    ex_m = conn.execute(
                        "SELECT id FROM user_score_settings WHERE user_id = ? AND score_id = ?",
                        (int(user_id), target_sid),
                    ).fetchone()
                    if ex_m:
                        conn.execute(
                            "UPDATE user_score_settings SET bpm=?, time_sig_num=?, time_sig_den=?, "
                            "count_in_bars=?, metronome_mode=?, updated_at=? WHERE id=?",
                            (bpm, sig_num, sig_den, count_in, mmode, now_iso, int(ex_m["id"])),
                        )
                    else:
                        conn.execute(
                            "INSERT INTO user_score_settings "
                            "(user_id, score_id, bpm, time_sig_num, time_sig_den, count_in_bars, metronome_mode, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                            (int(user_id), target_sid, bpm, sig_num, sig_den, count_in, mmode, now_iso),
                        )
                    metronome_restored += 1

            # Restore weekly rest days and merge historical frozen dates if table exists
            if "user_streak_settings" in existing_tables and isinstance(streak_in, dict):
                rest_wd = normalize_rest_weekdays(streak_in.get("rest_weekdays"))
                in_frozen = normalize_frozen_dates(streak_in.get("frozen_dates"))
                ex_s = conn.execute(
                    "SELECT id, frozen_dates_json FROM user_streak_settings WHERE user_id = ?",
                    (int(user_id),),
                ).fetchone()
                if ex_s:
                    merged_frozen = sorted(
                        set(normalize_frozen_dates(ex_s["frozen_dates_json"])) | set(in_frozen)
                    )
                    conn.execute(
                        "UPDATE user_streak_settings SET rest_weekdays_json=?, frozen_dates_json=?, updated_at=? WHERE id=?",
                        (
                            json.dumps(rest_wd),
                            json.dumps(merged_frozen),
                            now_iso,
                            int(ex_s["id"]),
                        ),
                    )
                else:
                    conn.execute(
                        "INSERT INTO user_streak_settings (user_id, rest_weekdays_json, frozen_dates_json, updated_at) "
                        "VALUES (?, ?, ?, ?)",
                        (int(user_id), json.dumps(rest_wd), json.dumps(in_frozen), now_iso),
                    )

            conn.execute("COMMIT")
        except Exception as exc:
            conn.execute("ROLLBACK")
            raise BackupError(f"恢复个人数据失败，已回滚：{exc}") from exc

        msg = (
            f"个人数据恢复完成：收藏新增 {library_added} / 更新 {library_updated} 条，"
            f"练琴记录新增 {sessions_added} 条（跳过重复 {sessions_skipped_dup} 条）"
        )
        if metronome_restored > 0:
            msg += f"，节拍偏好 {metronome_restored} 条"
        missing_total = library_skipped_missing + sessions_skipped_missing
        if missing_total > 0:
            msg += f"，有 {missing_total} 条因曲库中找不到对应乐谱而跳过"
        return {
            "ok": True,
            "library_added": library_added,
            "library_updated": library_updated,
            "library_skipped_missing_score": library_skipped_missing,
            "sessions_added": sessions_added,
            "sessions_skipped_duplicate": sessions_skipped_dup,
            "sessions_skipped_missing_score": sessions_skipped_missing,
            "daily_goal_minutes": restored_goal,
            "message": msg,
        }
    finally:
        conn.close()


class BackupTaskManager:
    """Thread-safe single-active-job async task runner for admin backups and restores."""

    def __init__(self, max_history: int = 30):
        self._lock = threading.Lock()
        self._tasks: dict[str, dict[str, Any]] = {}
        self._order: list[str] = []
        self._active_id: str | None = None
        self._max_history = max(5, int(max_history))

    def _snapshot(self, task: dict[str, Any]) -> dict[str, Any]:
        return dict(task)

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        with self._lock:
            task = self._tasks.get(task_id)
            return self._snapshot(task) if task is not None else None

    def get_active_task(self) -> dict[str, Any] | None:
        with self._lock:
            if not self._active_id:
                return None
            task = self._tasks.get(self._active_id)
            if task and task.get("status") == "running":
                return self._snapshot(task)
            return None

    def start_task(
        self,
        kind: str,
        backup_type: str,
        worker_fn: Callable[[ProgressCallback], dict[str, Any]],
    ) -> dict[str, Any]:
        task_id = uuid.uuid4().hex[:16]
        now_iso = datetime.now(timezone.utc).isoformat()
        with self._lock:
            if self._active_id:
                cur = self._tasks.get(self._active_id)
                if cur and cur.get("status") == "running":
                    raise BackupError("已有备份或恢复任务正在进行中，请稍候")

            record: dict[str, Any] = {
                "task_id": task_id,
                "kind": kind,
                "backup_type": backup_type,
                "status": "running",
                "stage": "queued",
                "current": 0,
                "total": 0,
                "percent": 0,
                "message": "任务已启动...",
                "started_at": now_iso,
                "finished_at": None,
                "result": None,
                "error": None,
            }
            self._tasks[task_id] = record
            self._order.append(task_id)
            self._active_id = task_id
            while len(self._order) > self._max_history:
                old_id = self._order.pop(0)
                if old_id != self._active_id:
                    self._tasks.pop(old_id, None)
            initial = self._snapshot(record)

        def on_progress(stage: str, current: int, total: int, percent: int, message: str) -> None:
            with self._lock:
                t = self._tasks.get(task_id)
                if t is None or t.get("status") != "running":
                    return
                t["stage"] = stage
                t["current"] = int(current)
                t["total"] = int(total)
                t["percent"] = max(0, min(100, int(percent)))
                t["message"] = message

        def _runner() -> None:
            try:
                result = worker_fn(on_progress)
                with self._lock:
                    t = self._tasks.get(task_id)
                    if t is not None:
                        t["status"] = "done"
                        t["stage"] = "done"
                        t["percent"] = 100
                        t["result"] = result
                        if isinstance(result, dict) and result.get("message"):
                            t["message"] = str(result["message"])
                        elif isinstance(result, dict) and result.get("filename"):
                            t["message"] = f"备份已生成：{result['filename']}"
                        t["finished_at"] = datetime.now(timezone.utc).isoformat()
                    if self._active_id == task_id:
                        self._active_id = None
            except Exception as exc:
                with self._lock:
                    t = self._tasks.get(task_id)
                    if t is not None:
                        t["status"] = "failed"
                        t["stage"] = "failed"
                        t["error"] = str(exc)
                        t["message"] = f"任务失败：{exc}"
                        t["finished_at"] = datetime.now(timezone.utc).isoformat()
                    if self._active_id == task_id:
                        self._active_id = None

        thread = threading.Thread(target=_runner, name=f"piano-backup-{task_id}", daemon=True)
        thread.start()
        return initial


backup_task_manager = BackupTaskManager()
