"""
Pure-stdlib practice session statistics & Duolingo-inspired gamification computation.
No SQLAlchemy or FastAPI imports so it can be unit-tested cleanly anywhere.
"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone
from typing import Any

_WEEKDAY_LABELS = ("一", "二", "三", "四", "五", "六", "日")
FREEZE_XP_STEP = 300
MAX_FREEZE_CARDS = 2
MAX_REST_WEEKDAYS = 2

_LEVEL_TIERS: list[tuple[int, str, int]] = [
    (1, "启蒙琴童", 0),
    (2, "勤练新秀", 150),
    (3, "流畅演奏者", 450),
    (4, "节奏掌控者", 1000),
    (5, "舞台乐手", 2000),
    (6, "音乐会大师", 4000),
    (7, "钢琴传奇", 8000),
]


def normalize_rest_weekdays(raw: Any) -> list[int]:
    """Normalize weekly fixed rest days (0=Monday..6=Sunday, max 2 unique sorted days)."""
    parsed: Any = raw
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return []
        try:
            parsed = json.loads(stripped)
        except (TypeError, ValueError, json.JSONDecodeError):
            return []
    if not isinstance(parsed, (list, tuple, set)):
        return []
    valid: set[int] = set()
    for item in parsed:
        if isinstance(item, bool):
            continue
        try:
            val = int(item)
        except (TypeError, ValueError):
            continue
        if 0 <= val <= 6:
            valid.add(val)
    return sorted(valid)[:MAX_REST_WEEKDAYS]


def normalize_frozen_dates(raw: Any) -> list[str]:
    """Normalize stored historical frozen dates (YYYY-MM-DD, sorted unique)."""
    parsed: Any = raw
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return []
        try:
            parsed = json.loads(stripped)
        except (TypeError, ValueError, json.JSONDecodeError):
            return []
    if not isinstance(parsed, (list, tuple, set)):
        return []
    valid: set[str] = set()
    for item in parsed:
        text = str(item or "").strip()
        if len(text) != 10:
            continue
        try:
            d = date.fromisoformat(text)
        except ValueError:
            continue
        valid.add(d.isoformat())
    return sorted(valid)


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


def compute_session_xp(duration_seconds: int, metrics: dict[str, Any]) -> int:
    """Compute XP earned by a single practice session (base duration + DTW confidence bonus)."""
    dur = max(0, int(duration_seconds or 0))
    base = max(5, round(dur / 15))
    avg_conf = 0.0
    try:
        avg_conf = float(metrics.get("avg_confidence") or 0.0)
    except (TypeError, ValueError):
        avg_conf = 0.0
    bonus = 10 if metrics.get("follow_mode") == "dtw" and avg_conf >= 0.75 else 0
    return base + bonus


def _resolve_level(total_xp: int) -> dict[str, Any]:
    level, title, floor_xp = _LEVEL_TIERS[0]
    next_xp: int | None = None
    for idx, (lv, name, threshold) in enumerate(_LEVEL_TIERS):
        if total_xp >= threshold:
            level, title, floor_xp = lv, name, threshold
            if idx + 1 < len(_LEVEL_TIERS):
                next_xp = _LEVEL_TIERS[idx + 1][2]
            else:
                next_xp = None
        else:
            break

    if next_xp is None:
        progress_pct = 100
        resolved_next: int | None = None
    else:
        span = max(1, next_xp - floor_xp)
        progress_pct = max(0, min(100, round((total_xp - floor_xp) * 100 / span)))
        resolved_next = next_xp

    return {
        "level": level,
        "level_title": title,
        "current_level_xp": floor_xp,
        "next_level_xp": resolved_next,
        "progress_pct": progress_pct,
    }


def _heatmap_level(duration_seconds: int, goal_seconds: int) -> int:
    if duration_seconds <= 0:
        return 0
    ratio = duration_seconds / max(1, goal_seconds)
    if ratio < 0.35:
        return 1
    if ratio < 0.7:
        return 2
    if ratio < 1.0:
        return 3
    return 4


def _compute_longest_streak(active_days: set[date]) -> int:
    if not active_days:
        return 0
    ordered = sorted(active_days)
    best = 1
    cur = 1
    for i in range(1, len(ordered)):
        if ordered[i] == ordered[i - 1] + timedelta(days=1):
            cur += 1
            if cur > best:
                best = cur
        else:
            cur = 1
    return best


def compute_practice_summary(
    rows: list[dict[str, Any]],
    now_utc: datetime | None = None,
    tz_offset_minutes: int = 0,
    daily_goal_minutes: int = 15,
    rest_weekdays: Any = None,
    stored_frozen_dates: Any = None,
) -> dict[str, Any]:
    """
    Aggregate practice sessions for a user into Duolingo-inspired streaks, daily goal ring,
    XP/level progression, 7-day bar buckets, 28-day heatmap, achievements, top scores, and recent list.
    """
    now = now_utc if now_utc is not None else datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)

    clamped_tz = max(-720, min(840, int(tz_offset_minutes)))
    local_tz = timezone(timedelta(minutes=clamped_tz))
    today = now.astimezone(local_tz).date()

    goal_min = max(5, min(180, int(daily_goal_minutes)))
    goal_sec = goal_min * 60

    total_sessions = len(rows)
    total_duration = 0
    active_days: set[date] = set()
    day_stats: dict[date, dict[str, int]] = {}
    precision_sessions_count = 0

    by_score: dict[int, dict[str, Any]] = {}
    normalized: list[dict[str, Any]] = []

    for row in rows:
        dur = max(0, int(row.get("duration_seconds") or 0))
        total_duration += dur

        metrics = _parse_metrics(row.get("metrics_json"))
        sess_xp = compute_session_xp(dur, metrics)

        try:
            avg_conf = float(metrics.get("avg_confidence") or 0.0)
        except (TypeError, ValueError):
            avg_conf = 0.0
        if metrics.get("follow_mode") == "dtw" and avg_conf >= 0.75:
            precision_sessions_count += 1

        started_dt = _parse_dt(row.get("started_at"))
        ended_dt = _parse_dt(row.get("ended_at"))
        if started_dt is not None:
            local_day = started_dt.astimezone(local_tz).date()
            active_days.add(local_day)
            ds = day_stats.setdefault(local_day, {"duration_seconds": 0, "sessions": 0, "session_xp": 0})
            ds["duration_seconds"] += dur
            ds["sessions"] += 1
            ds["session_xp"] += sess_xp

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

        uid = row.get("user_id")
        try:
            norm_uid = int(uid) if uid is not None else None
        except (TypeError, ValueError):
            norm_uid = None

        normalized.append(
            {
                "id": int(row.get("id") or 0),
                "score_id": sid,
                "score_title": title,
                "composer": composer,
                "started_at": started_iso,
                "ended_at": ended_iso,
                "duration_seconds": dur,
                "xp": sess_xp,
                "metrics": metrics,
                "user_id": norm_uid,
                "username": str(row.get("username") or ""),
                "user_display_name": str(row.get("user_display_name") or ""),
                "_sort_ts": started_dt.timestamp() if started_dt else 0.0,
            }
        )

    # Daily bonus XP: +10 check-in bonus per active day, +15 goal bonus when meeting daily goal
    day_total_xp: dict[date, int] = {}
    total_xp = 0
    for d, ds in day_stats.items():
        bonus = 10 + (15 if ds["duration_seconds"] >= goal_sec else 0)
        day_xp = ds["session_xp"] + bonus
        day_total_xp[d] = day_xp
        total_xp += day_xp

    # Option C streak protection: weekly fixed rest days + auto freeze cards (earned by XP or 7-day milestones)
    rest_list = normalize_rest_weekdays(rest_weekdays)
    rest_set = set(rest_list)
    pre_frozen_set: set[date] = set()
    for ds_str in normalize_frozen_dates(stored_frozen_dates):
        try:
            pre_frozen_set.add(date.fromisoformat(ds_str))
        except ValueError:
            pass

    cards = 0
    xp_acc = 0
    xp_granted = 0
    active_run = 0
    longest_streak_days = 0
    frozen_days: set[date] = set()

    if active_days:
        first_day = min(active_days)
        d_cur = first_day
        while d_cur <= today:
            if d_cur in active_days:
                active_run += 1
                if active_run > longest_streak_days:
                    longest_streak_days = active_run
                xp_acc += day_total_xp.get(d_cur, 0)
                while xp_acc >= (xp_granted + 1) * FREEZE_XP_STEP:
                    xp_granted += 1
                    cards = min(MAX_FREEZE_CARDS, cards + 1)
                if active_run % 7 == 0:
                    cards = min(MAX_FREEZE_CARDS, cards + 1)
            elif d_cur < today:
                if d_cur.weekday() in rest_set:
                    pass
                elif active_run > 0 and (d_cur in pre_frozen_set or cards > 0):
                    cards = max(0, cards - 1)
                    frozen_days.add(d_cur)
                else:
                    active_run = 0
            d_cur += timedelta(days=1)

    practiced_today = today in active_days
    streak_days = 0
    if active_days:
        first_day = min(active_days)
        cursor = today if practiced_today else (today - timedelta(days=1))
        while cursor >= first_day:
            if cursor in active_days:
                streak_days += 1
            elif cursor in frozen_days or cursor.weekday() in rest_set:
                pass
            else:
                break
            cursor = cursor - timedelta(days=1)

    if practiced_today:
        streak_status = "active_today"
    elif today.weekday() in rest_set and streak_days > 0:
        streak_status = "rest_today"
    elif streak_days > 0:
        streak_status = "at_risk"
    else:
        streak_status = "broken"

    def _day_status(day_obj: date) -> str:
        if day_obj in active_days:
            return "practiced"
        if day_obj in frozen_days:
            return "frozen"
        if day_obj.weekday() in rest_set:
            return "rest_day"
        if day_obj == today:
            return "today_pending"
        return "missed"

    today_stats = day_stats.get(today, {"duration_seconds": 0, "sessions": 0})
    today_dur = today_stats["duration_seconds"]
    today_sessions = today_stats["sessions"]
    today_xp = day_total_xp.get(today, 0)
    today_goal_pct = min(100, round(today_dur * 100 / goal_sec))
    today_goal_met = today_dur >= goal_sec

    # Rolling 7-day buckets (oldest -> today)
    last_7_days: list[dict[str, Any]] = []
    last_7d_duration = 0
    last_7d_sessions = 0
    last_7d_xp = 0
    for offset in range(6, -1, -1):
        d = today - timedelta(days=offset)
        ds = day_stats.get(d, {"duration_seconds": 0, "sessions": 0})
        d_dur = ds["duration_seconds"]
        d_sess = ds["sessions"]
        d_xp = day_total_xp.get(d, 0)
        last_7d_duration += d_dur
        last_7d_sessions += d_sess
        last_7d_xp += d_xp
        last_7_days.append(
            {
                "date": d.isoformat(),
                "weekday_label": _WEEKDAY_LABELS[d.weekday()],
                "duration_seconds": d_dur,
                "sessions": d_sess,
                "xp": d_xp,
                "active": d in active_days,
                "goal_met": d_dur >= goal_sec,
                "is_today": d == today,
                "day_status": _day_status(d),
            }
        )

    # Rolling 28-day heatmap (oldest -> today)
    heatmap_28d: list[dict[str, Any]] = []
    for offset in range(27, -1, -1):
        d = today - timedelta(days=offset)
        ds = day_stats.get(d, {"duration_seconds": 0, "sessions": 0})
        d_dur = ds["duration_seconds"]
        heatmap_28d.append(
            {
                "date": d.isoformat(),
                "weekday_label": _WEEKDAY_LABELS[d.weekday()],
                "duration_seconds": d_dur,
                "sessions": ds["sessions"],
                "level": _heatmap_level(d_dur, goal_sec),
                "is_today": d == today,
                "day_status": _day_status(d),
            }
        )

    level_info = _resolve_level(total_xp)
    xp_info = {
        "total_xp": total_xp,
        "today_xp": today_xp,
        "last_7_days_xp": last_7d_xp,
        **level_info,
    }

    streak_protection = {
        "rest_weekdays": rest_list,
        "max_rest_weekdays": MAX_REST_WEEKDAYS,
        "freeze_cards_available": cards,
        "freeze_cards_max": MAX_FREEZE_CARDS,
        "freeze_cards_used_total": len(frozen_days),
        "xp_per_freeze_card": FREEZE_XP_STEP,
        "xp_to_next_freeze_card": (
            0 if cards >= MAX_FREEZE_CARDS else (FREEZE_XP_STEP - (total_xp % FREEZE_XP_STEP))
        ),
        "today_is_rest_day": today.weekday() in rest_set,
        "frozen_dates": sorted(d.isoformat() for d in frozen_days),
    }

    unique_scores_count = len(by_score)
    total_minutes = total_duration // 60
    achievements = [
        {
            "key": "first_note",
            "title": "初试啼声",
            "description": "完成第 1 次练琴记录",
            "icon": "music",
            "unlocked": total_sessions >= 1,
            "current": min(total_sessions, 1),
            "target": 1,
            "progress_pct": min(100, round(min(total_sessions, 1) * 100 / 1)),
        },
        {
            "key": "streak_7",
            "title": "一周连胜",
            "description": "累计达到连续 7 天打卡",
            "icon": "flame",
            "unlocked": longest_streak_days >= 7,
            "current": min(longest_streak_days, 7),
            "target": 7,
            "progress_pct": min(100, round(min(longest_streak_days, 7) * 100 / 7)),
        },
        {
            "key": "goal_today",
            "title": "今日达标",
            "description": f"今日练满 {goal_min} 分钟目标",
            "icon": "target",
            "unlocked": today_goal_met,
            "current": min(today_dur // 60, goal_min),
            "target": goal_min,
            "progress_pct": today_goal_pct,
        },
        {
            "key": "hours_5",
            "title": "五小时沉淀",
            "description": "累计练琴达到 300 分钟",
            "icon": "clock",
            "unlocked": total_minutes >= 300,
            "current": min(total_minutes, 300),
            "target": 300,
            "progress_pct": min(100, round(min(total_minutes, 300) * 100 / 300)),
        },
        {
            "key": "repertoire_5",
            "title": "曲目拓展",
            "description": "练习过 5 首不同的乐谱",
            "icon": "trophy",
            "unlocked": unique_scores_count >= 5,
            "current": min(unique_scores_count, 5),
            "target": 5,
            "progress_pct": min(100, round(min(unique_scores_count, 5) * 100 / 5)),
        },
        {
            "key": "precision_master",
            "title": "精准跟弹",
            "description": "完成 10 次高置信 DTW 跟弹",
            "icon": "zap",
            "unlocked": precision_sessions_count >= 10,
            "current": min(precision_sessions_count, 10),
            "target": 10,
            "progress_pct": min(100, round(min(precision_sessions_count, 10) * 100 / 10)),
        },
    ]

    top_scores = sorted(
        by_score.values(),
        key=lambda x: (x["total_duration_seconds"], x["session_count"], x["last_practiced_at"]),
        reverse=True,
    )[:8]

    normalized.sort(key=lambda x: (x["_sort_ts"], x["id"]), reverse=True)
    recent_sessions = [
        {
            "id": item["id"],
            "score_id": item["score_id"],
            "score_title": item["score_title"],
            "composer": item["composer"],
            "started_at": item["started_at"],
            "ended_at": item["ended_at"],
            "duration_seconds": item["duration_seconds"],
            "xp": item["xp"],
            "metrics": item["metrics"],
            "user_id": item["user_id"],
            "username": item["username"],
            "user_display_name": item["user_display_name"],
        }
        for item in normalized[:30]
    ]

    return {
        "total_sessions": total_sessions,
        "total_duration_seconds": total_duration,
        "unique_scores_count": unique_scores_count,
        "last_7_days_duration_seconds": last_7d_duration,
        "last_7_days_sessions": last_7d_sessions,
        "streak_days": streak_days,
        "practiced_today": practiced_today,
        "streak_status": streak_status,
        "longest_streak_days": longest_streak_days,
        "total_practice_days": len(active_days),
        "daily_goal_minutes": goal_min,
        "daily_goal_seconds": goal_sec,
        "today_duration_seconds": today_dur,
        "today_sessions": today_sessions,
        "today_goal_pct": today_goal_pct,
        "today_goal_met": today_goal_met,
        "streak_protection": streak_protection,
        "xp": xp_info,
        "last_7_days": last_7_days,
        "heatmap_28d": heatmap_28d,
        "achievements": achievements,
        "top_scores": top_scores,
        "recent_sessions": recent_sessions,
    }


def compute_users_practice_overview(
    users_meta: list[dict[str, Any]],
    session_rows: list[dict[str, Any]],
    now_utc: datetime | None = None,
    tz_offset_minutes: int = 0,
    daily_goal_minutes: int = 15,
) -> list[dict[str, Any]]:
    """Build per-user practice overview cards for all non-admin accounts."""
    non_admin_users = [u for u in users_meta if str(u.get("role") or "") != "admin"]
    allowed_ids = {int(u["id"]) for u in non_admin_users}

    rows_by_uid: dict[int, list[dict[str, Any]]] = {uid: [] for uid in allowed_ids}
    for row in session_rows:
        uid = row.get("user_id")
        try:
            uid_int = int(uid) if uid is not None else -1
        except (TypeError, ValueError):
            continue
        if uid_int in rows_by_uid:
            rows_by_uid[uid_int].append(row)

    overview: list[dict[str, Any]] = []
    for u in non_admin_users:
        uid = int(u["id"])
        u_rows = rows_by_uid.get(uid, [])
        u_summary = compute_practice_summary(
            u_rows,
            now_utc=now_utc,
            tz_offset_minutes=tz_offset_minutes,
            daily_goal_minutes=daily_goal_minutes,
            rest_weekdays=u.get("rest_weekdays"),
            stored_frozen_dates=u.get("stored_frozen_dates"),
        )
        xp_info = u_summary.get("xp", {})
        recent = u_summary.get("recent_sessions", [])
        last_practiced_at = str(recent[0]["started_at"]) if recent else ""
        overview.append(
            {
                "user_id": uid,
                "username": str(u.get("username") or ""),
                "display_name": str(u.get("display_name") or ""),
                "is_active": bool(u.get("is_active", True)),
                "total_sessions": int(u_summary["total_sessions"]),
                "total_duration_seconds": int(u_summary["total_duration_seconds"]),
                "today_duration_seconds": int(u_summary["today_duration_seconds"]),
                "today_sessions": int(u_summary["today_sessions"]),
                "last_7_days_duration_seconds": int(u_summary["last_7_days_duration_seconds"]),
                "last_7_days_sessions": int(u_summary["last_7_days_sessions"]),
                "streak_days": int(u_summary["streak_days"]),
                "practiced_today": bool(u_summary["practiced_today"]),
                "streak_status": str(u_summary["streak_status"]),
                "level": int(xp_info.get("level", 1)),
                "level_title": str(xp_info.get("level_title", "启蒙琴童")),
                "total_xp": int(xp_info.get("total_xp", 0)),
                "last_practiced_at": last_practiced_at,
            }
        )

    overview.sort(
        key=lambda item: (
            item["today_duration_seconds"],
            item["last_7_days_duration_seconds"],
            item["total_duration_seconds"],
            item["last_practiced_at"],
        ),
        reverse=True,
    )
    return overview
