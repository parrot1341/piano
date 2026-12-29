"""
Pure-stdlib practice session statistics & summary computation.
No SQLAlchemy or FastAPI imports so it can be unit-tested cleanly anywhere.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any


def _parse_dt(value: datetime | str | None) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    raw = str(value).strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _parse_metrics(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if not raw:
        return {}
    try:
        parsed = json.loads(str(raw))
        return parsed if isinstance(parsed, dict) else {}
    except (TypeError, ValueError, json.JSONDecodeError):
        return {}


def compute_practice_summary(
    rows: list[dict[str, Any]],
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """
    Aggregate practice sessions for a user into KPI cards, top scores, and recent list.
    Each row dict expects: id, score_id, score_title, composer, started_at, ended_at,
    duration_seconds, metrics_json.
    """
    now = now_utc if now_utc is not None else datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    cutoff_7d = now - timedelta(days=7)
    today = now.date()

    total_sessions = len(rows)
    total_duration = 0
    last_7d_sessions = 0
    last_7d_duration = 0
    active_days = set()

    by_score: dict[int, dict[str, Any]] = {}
    normalized: list[dict[str, Any]] = []

    for row in rows:
        dur = max(0, int(row.get("duration_seconds") or 0))
        total_duration += dur

        started_dt = _parse_dt(row.get("started_at"))
        ended_dt = _parse_dt(row.get("ended_at"))
        if started_dt is not None:
            started_utc = started_dt.astimezone(timezone.utc)
            active_days.add(started_utc.date())
            if started_utc >= cutoff_7d:
                last_7d_sessions += 1
                last_7d_duration += dur

        sid = int(row.get("score_id") or 0)
        title = str(row.get("score_title") or f"乐谱 #{sid}")
        composer = str(row.get("composer") or "")
        started_iso = started_dt.isoformat() if started_dt else ""
        ended_iso = ended_dt.isoformat() if ended_dt else None

        entry = by_score.get(sid)
        if entry is None:
            entry = {
                "score_id": sid,
                "title": title,
                "composer": composer,
                "session_count": 0,
                "total_duration_seconds": 0,
                "last_practiced_at": started_iso,
            }
            by_score[sid] = entry
        entry["session_count"] += 1
        entry["total_duration_seconds"] += dur
        if started_iso and started_iso > entry["last_practiced_at"]:
            entry["last_practiced_at"] = started_iso

        normalized.append(
            {
                "id": int(row.get("id") or 0),
                "score_id": sid,
                "score_title": title,
                "composer": composer,
                "started_at": started_iso,
                "ended_at": ended_iso,
                "duration_seconds": dur,
                "metrics": _parse_metrics(row.get("metrics_json")),
                "_sort_ts": started_dt.timestamp() if started_dt else 0.0,
            }
        )

    # Consecutive UTC calendar days ending today or yesterday
    streak_days = 0
    if today in active_days:
        cursor = today
    elif (today - timedelta(days=1)) in active_days:
        cursor = today - timedelta(days=1)
    else:
        cursor = None

    while cursor is not None and cursor in active_days:
        streak_days += 1
        cursor = cursor - timedelta(days=1)

    top_scores = sorted(
        by_score.values(),
        key=lambda x: (x["total_duration_seconds"], x["session_count"], x["last_practiced_at"]),
        reverse=True,
    )[:8]

    normalized.sort(key=lambda x: (x["_sort_ts"], x["id"]), reverse=True)
    recent_sessions = []
    for item in normalized[:30]:
        recent_sessions.append(
            {
                "id": item["id"],
                "score_id": item["score_id"],
                "score_title": item["score_title"],
                "composer": item["composer"],
                "started_at": item["started_at"],
                "ended_at": item["ended_at"],
                "duration_seconds": item["duration_seconds"],
                "metrics": item["metrics"],
            }
        )

    return {
        "total_sessions": total_sessions,
        "total_duration_seconds": total_duration,
        "unique_scores_count": len(by_score),
        "last_7_days_duration_seconds": last_7d_duration,
        "last_7_days_sessions": last_7d_sessions,
        "streak_days": streak_days,
        "top_scores": top_scores,
        "recent_sessions": recent_sessions,
    }
