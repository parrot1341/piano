"""Thread-safe JSON-backed deduplication registry for external imports."""
from __future__ import annotations

import hashlib
import json
import os
import threading
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from ..config import settings

_LOCK = threading.Lock()


def _normalize_url(url: str) -> str:
    clean = (url or "").strip()
    if not clean:
        return ""
    parsed = urllib.parse.urlsplit(clean)
    return urllib.parse.urlunsplit(
        (parsed.scheme.lower(), parsed.netloc.lower(), parsed.path, parsed.query, "")
    )


def make_mutopia_key(piece_id: str) -> str:
    return f"mutopia:{(piece_id or '').strip()}"


def make_url_key(pdf_url: str, align_url: str = "") -> str:
    norm_pdf = _normalize_url(pdf_url)
    norm_align = _normalize_url(align_url)
    digest = hashlib.sha256(f"{norm_pdf}\n{norm_align}".encode("utf-8")).hexdigest()[:24]
    return f"url:{digest}"


def _registry_path() -> Path:
    return settings.external_sources_path


def _load_locked(path: Path) -> dict[str, dict[str, Any]]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except (json.JSONDecodeError, OSError):
        pass
    return {}


def _save_locked(path: Path, data: dict[str, dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.parent / f".{path.name}.tmp.{os.getpid()}.{threading.get_ident()}"
    tmp_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, path)


def find_duplicate(
    key: str,
    db: Any = None,
    *,
    exists_fn: Callable[[int], bool] | None = None,
) -> int | None:
    """Return existing score_id for key, pruning stale records if score was deleted."""
    with _LOCK:
        path = _registry_path()
        data = _load_locked(path)
        entry = data.get(key)
        if not isinstance(entry, dict):
            return None

        score_id = entry.get("score_id")
        if not isinstance(score_id, int):
            data.pop(key, None)
            _save_locked(path, data)
            return None

        exists = True
        if exists_fn is not None:
            exists = bool(exists_fn(score_id))
        elif db is not None:
            from ..models import Score

            exists = db.query(Score.id).filter(Score.id == score_id).first() is not None

        if not exists:
            data.pop(key, None)
            _save_locked(path, data)
            return None
        return score_id


def record_source(
    key: str,
    score_id: int,
    *,
    source: str,
    external_id: str = "",
    pdf_url: str = "",
    align_url: str = "",
) -> None:
    """Persist mapping between external source key and local Score ID."""
    with _LOCK:
        path = _registry_path()
        data = _load_locked(path)
        data[key] = {
            "score_id": int(score_id),
            "source": source,
            "external_id": external_id,
            "pdf_url": pdf_url,
            "align_url": align_url,
            "imported_at": datetime.now(timezone.utc).isoformat(),
        }
        _save_locked(path, data)


def remove_by_score_id(score_id: int) -> None:
    """Delete all registry entries pointing to the given score_id."""
    with _LOCK:
        path = _registry_path()
        if not path.exists():
            return
        data = _load_locked(path)
        target = int(score_id)
        stale_keys = [
            k
            for k, v in data.items()
            if isinstance(v, dict) and v.get("score_id") == target
        ]
        if stale_keys:
            for k in stale_keys:
                data.pop(k, None)
            _save_locked(path, data)
