import unittest
from datetime import datetime, timedelta, timezone

from app.practice_stats import (
    compute_practice_summary,
    compute_users_practice_overview,
    normalize_frozen_dates,
    normalize_rest_weekdays,
)
from app.schemas import PracticeSummaryOut


def _session(
    sid: int,
    day_iso: str,
    duration_seconds: int = 1200,
    follow_mode: str = "dtw",
    conf: float = 0.85,
    user_id: int | None = None,
    username: str = "",
    user_display_name: str = "",
):
    row = {
        "id": sid,
        "score_id": 1,
        "score_title": "BWV 846",
        "composer": "Bach",
        "started_at": f"{day_iso}T12:00:00Z",
        "ended_at": f"{day_iso}T12:20:00Z",
        "duration_seconds": duration_seconds,
        "metrics_json": f'{{"follow_mode":"{follow_mode}","avg_confidence":{conf}}}',
    }
    if user_id is not None:
        row["user_id"] = user_id
        row["username"] = username
        row["user_display_name"] = user_display_name
    return row


class TestStreakProtectionOptionC(unittest.TestCase):
    def test_normalizers(self):
        self.assertEqual(normalize_rest_weekdays("[6, 0, 6, 9, -1, 2, true]"), [0, 2])
        self.assertEqual(normalize_frozen_dates('["2026-12-20", "bad", "2026-12-19", "2026-12-20"]'), ["2026-12-19", "2026-12-20"])

    def test_fixed_rest_day_preserves_streak_without_consuming_cards(self):
        # 2026-12-27 is Sunday (weekday=6), 2026-12-28 is Monday
        now_utc = datetime(2026, 12, 28, 15, 0, tzinfo=timezone.utc)
        rows = [
            _session(1, "2026-12-26", duration_seconds=600, follow_mode="rms", conf=0.0),  # Sat
            _session(2, "2026-12-28", duration_seconds=600, follow_mode="rms", conf=0.0),  # Mon (Sun skipped)
        ]
        # Without rest day -> streak is 1 (broken on Sunday)
        s_plain = compute_practice_summary(rows, now_utc=now_utc, tz_offset_minutes=0)
        self.assertEqual(s_plain["streak_days"], 1)
        self.assertEqual(s_plain["streak_protection"]["freeze_cards_used_total"], 0)

        # With Sunday (6) as fixed rest day -> streak is 2, 0 freeze cards consumed
        s_rest = compute_practice_summary(rows, now_utc=now_utc, tz_offset_minutes=0, rest_weekdays=[6])
        self.assertEqual(s_rest["streak_days"], 2)
        self.assertEqual(s_rest["streak_protection"]["freeze_cards_used_total"], 0)
        by_date = {d["date"]: d["day_status"] for d in s_rest["last_7_days"]}
        self.assertEqual(by_date["2026-12-27"], "rest_day")

    def test_rest_today_status_when_today_is_configured_rest_day(self):
        # 2026-12-27 is Sunday (weekday=6)
        now_utc = datetime(2026, 12, 27, 15, 0, tzinfo=timezone.utc)
        rows = [_session(1, "2026-12-26", duration_seconds=600, follow_mode="rms", conf=0.0)]
        summary = compute_practice_summary(rows, now_utc=now_utc, tz_offset_minutes=0, rest_weekdays=[6])
        self.assertFalse(summary["practiced_today"])
        self.assertEqual(summary["streak_status"], "rest_today")
        self.assertEqual(summary["streak_days"], 1)
        self.assertTrue(summary["streak_protection"]["today_is_rest_day"])

    def test_auto_freeze_card_earned_by_xp_and_consumed_on_missed_day(self):
        # Each 45-min DTW session (2700s): round(2700/15)=180 + 10 + 10 + 15 = 215 XP
        # Two days => 430 XP -> earns 1 freeze card (>=300 XP)!
        now_utc = datetime(2026, 12, 29, 15, 0, tzinfo=timezone.utc)
        rows = [
            _session(1, "2026-12-25", duration_seconds=2700),
            _session(2, "2026-12-26", duration_seconds=2700),
            # 2026-12-27 missed -> auto-consumes the 1 earned freeze card!
            _session(3, "2026-12-28", duration_seconds=900),
            _session(4, "2026-12-29", duration_seconds=900),
        ]
        summary = compute_practice_summary(rows, now_utc=now_utc, tz_offset_minutes=0)
        self.assertEqual(summary["streak_days"], 4)
        self.assertEqual(summary["longest_streak_days"], 4)
        sp = summary["streak_protection"]
        self.assertIn("2026-12-27", sp["frozen_dates"])
        self.assertEqual(sp["freeze_cards_used_total"], 1)
        by_date = {d["date"]: d["day_status"] for d in summary["last_7_days"]}
        self.assertEqual(by_date["2026-12-27"], "frozen")

    def test_seven_day_milestone_caps_freeze_cards_at_two(self):
        start = datetime(2026, 12, 1, tzinfo=timezone.utc).date()
        rows = [
            _session(i + 1, (start + timedelta(days=i)).isoformat(), duration_seconds=1800)
            for i in range(14)
        ]
        now_utc = datetime(2026, 12, 14, 18, 0, tzinfo=timezone.utc)
        summary = compute_practice_summary(rows, now_utc=now_utc, tz_offset_minutes=0)
        self.assertEqual(summary["streak_days"], 14)
        self.assertEqual(summary["streak_protection"]["freeze_cards_available"], 2)
        self.assertEqual(summary["streak_protection"]["xp_to_next_freeze_card"], 0)

    def test_admin_overview_excludes_admin_and_validates_schema(self):
        now_utc = datetime(2026, 12, 30, 12, 0, tzinfo=timezone.utc)
        users_meta = [
            {"id": 1, "username": "admin", "display_name": "管理员", "role": "admin", "is_active": True},
            {"id": 2, "username": "alice", "display_name": "小明", "role": "user", "is_active": True},
            {"id": 3, "username": "bob", "display_name": "小红", "role": "user", "is_active": True},
        ]
        rows = [
            _session(1, "2026-12-30", duration_seconds=3600, user_id=1, username="admin", user_display_name="管理员"),
            _session(2, "2026-12-29", duration_seconds=600, user_id=2, username="alice", user_display_name="小明"),
            _session(3, "2026-12-30", duration_seconds=1200, user_id=3, username="bob", user_display_name="小红"),
        ]
        overview = compute_users_practice_overview(
            users_meta, rows, now_utc=now_utc, tz_offset_minutes=0, daily_goal_minutes=15
        )
        self.assertEqual([u["username"] for u in overview], ["bob", "alice"])
        self.assertEqual(overview[0]["today_duration_seconds"], 1200)
        self.assertEqual(overview[0]["streak_days"], 1)
        self.assertEqual(overview[1]["total_duration_seconds"], 600)

        non_admin_rows = [r for r in rows if r["user_id"] != 1]
        summary = compute_practice_summary(
            non_admin_rows, now_utc=now_utc, tz_offset_minutes=0, daily_goal_minutes=15
        )
        self.assertEqual(summary["recent_sessions"][0]["user_id"], 3)
        self.assertEqual(summary["recent_sessions"][0]["username"], "bob")
        self.assertEqual(summary["recent_sessions"][0]["user_display_name"], "小红")
        summary["scope_mode"] = "all_other_users"
        summary["other_users"] = overview
        validated = PracticeSummaryOut.model_validate(summary)
        self.assertEqual(validated.scope_mode, "all_other_users")
        self.assertEqual(len(validated.other_users), 2)
        self.assertEqual(validated.other_users[0].username, "bob")


if __name__ == "__main__":
    unittest.main()
