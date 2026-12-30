import json
import sqlite3
import tempfile
import time
import unittest
import zipfile
from pathlib import Path

from app.backup_manager import (
    BackupError,
    BackupTaskManager,
    build_personal_account_backup,
    create_full_backup_zip,
    get_backup_overview,
    resolve_sqlite_path,
    restore_from_backup_zip,
    restore_personal_account_backup,
    validate_backup_filename,
)


def _init_schema(db_path: Path) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            CREATE TABLE users (
                id INTEGER PRIMARY KEY,
                username TEXT UNIQUE NOT NULL,
                display_name TEXT NOT NULL DEFAULT '',
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user',
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );
            CREATE TABLE scores (
                id INTEGER PRIMARY KEY,
                title TEXT NOT NULL,
                composer TEXT NOT NULL DEFAULT '',
                tags TEXT NOT NULL DEFAULT '',
                key_signature TEXT NOT NULL DEFAULT '',
                difficulty TEXT NOT NULL DEFAULT '',
                page_count INTEGER NOT NULL DEFAULT 0,
                pdf_filename TEXT NOT NULL,
                align_filename TEXT,
                omr_status TEXT NOT NULL DEFAULT 'pending',
                omr_message TEXT NOT NULL DEFAULT '',
                visibility TEXT NOT NULL DEFAULT 'public',
                uploaded_by INTEGER,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE user_library (
                id INTEGER PRIMARY KEY,
                user_id INTEGER NOT NULL,
                score_id INTEGER NOT NULL,
                preferred_turn_mode TEXT NOT NULL DEFAULT 'half',
                last_page INTEGER NOT NULL DEFAULT 1,
                notes TEXT NOT NULL DEFAULT '',
                added_at TEXT NOT NULL,
                UNIQUE(user_id, score_id)
            );
            CREATE TABLE omr_jobs (
                id INTEGER PRIMARY KEY,
                score_id INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                progress INTEGER NOT NULL DEFAULT 0,
                engine TEXT NOT NULL DEFAULT 'stub-v1',
                error_message TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE practice_sessions (
                id INTEGER PRIMARY KEY,
                user_id INTEGER NOT NULL,
                score_id INTEGER NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                duration_seconds INTEGER NOT NULL DEFAULT 0,
                metrics_json TEXT NOT NULL DEFAULT '{}',
                alignment_events_json TEXT NOT NULL DEFAULT '[]'
            );
            CREATE TABLE user_score_settings (
                id INTEGER PRIMARY KEY,
                user_id INTEGER NOT NULL,
                score_id INTEGER NOT NULL,
                bpm INTEGER NOT NULL DEFAULT 90,
                time_sig_num INTEGER NOT NULL DEFAULT 4,
                time_sig_den INTEGER NOT NULL DEFAULT 4,
                count_in_bars INTEGER NOT NULL DEFAULT 1,
                metronome_mode TEXT NOT NULL DEFAULT 'count_in_then_visual',
                updated_at TEXT NOT NULL,
                UNIQUE(user_id, score_id)
            );
            CREATE TABLE user_streak_settings (
                id INTEGER PRIMARY KEY,
                user_id INTEGER UNIQUE NOT NULL,
                rest_weekdays_json TEXT NOT NULL DEFAULT '[]',
                frozen_dates_json TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL
            );
            """
        )
        conn.commit()
    finally:
        conn.close()


def _seed_sample_data(root: Path) -> dict[str, Path]:
    db_path = root / "piano.db"
    pdf_dir = root / "uploads" / "pdf"
    align_dir = root / "uploads" / "align"
    backups_dir = root / "backups"
    ext_path = root / "external_sources.json"
    pdf_dir.mkdir(parents=True, exist_ok=True)
    align_dir.mkdir(parents=True, exist_ok=True)
    backups_dir.mkdir(parents=True, exist_ok=True)

    _init_schema(db_path)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            "INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at) "
            "VALUES (1, 'admin', '管理员', '$2b$12$secretadminhash', 'admin', 1, '2026-12-01 00:00:00')"
        )
        conn.execute(
            "INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at) "
            "VALUES (2, 'alice', 'Alice', '$2b$12$secretalicehash', 'user', 1, '2026-12-02 00:00:00')"
        )
        conn.execute(
            "INSERT INTO scores (id, title, composer, tags, key_signature, difficulty, page_count, pdf_filename, align_filename, omr_status, omr_message, visibility, uploaded_by, created_at, updated_at) "
            "VALUES (1, '致爱丽丝', 'Beethoven', '古典', 'Am', '中级', 4, 'elise.pdf', 'elise.musicxml', 'ready', 'ok', 'public', 1, '2026-12-03 00:00:00', '2026-12-03 00:00:00')"
        )
        conn.execute(
            "INSERT INTO scores (id, title, composer, tags, key_signature, difficulty, page_count, pdf_filename, align_filename, omr_status, omr_message, visibility, uploaded_by, created_at, updated_at) "
            "VALUES (2, '青城山下白素贞', '左宏元', '流行', 'G', '初级', 6, 'baisuzhen.pdf', NULL, 'pending', '', 'public', 1, '2026-12-04 00:00:00', '2026-12-04 00:00:00')"
        )
        conn.execute(
            "INSERT INTO user_library (id, user_id, score_id, preferred_turn_mode, last_page, notes, added_at) "
            "VALUES (1, 2, 1, 'spread', 3, '慢练左手', '2026-12-05 00:00:00')"
        )
        conn.execute(
            "INSERT INTO user_library (id, user_id, score_id, preferred_turn_mode, last_page, notes, added_at) "
            "VALUES (2, 1, 2, 'half', 2, '注意换气', '2026-12-06 00:00:00')"
        )
        conn.execute(
            "INSERT INTO omr_jobs (id, score_id, status, progress, engine, error_message, created_at, updated_at) "
            "VALUES (1, 1, 'ready', 100, 'homr-v1', '', '2026-12-03 01:00:00', '2026-12-03 01:05:00')"
        )
        conn.execute(
            "INSERT INTO practice_sessions (id, user_id, score_id, started_at, ended_at, duration_seconds, metrics_json, alignment_events_json) "
            "VALUES (1, 2, 1, '2026-12-27 10:00:00.123456', '2026-12-27 10:16:00.123456', 960, "
            "'{\"follow_mode\":\"dtw\",\"avg_confidence\":0.88}', '[]')"
        )
        conn.execute(
            "INSERT INTO practice_sessions (id, user_id, score_id, started_at, ended_at, duration_seconds, metrics_json, alignment_events_json) "
            "VALUES (2, 2, 2, '2026-12-28 11:00:00.000000', '2026-12-28 11:10:00.000000', 600, "
            "'{\"follow_mode\":\"rms\"}', '[]')"
        )
        conn.execute(
            "INSERT INTO user_score_settings (id, user_id, score_id, bpm, time_sig_num, time_sig_den, count_in_bars, metronome_mode, updated_at) "
            "VALUES (1, 2, 1, 76, 3, 4, 2, 'visual_only', '2026-12-27 09:00:00')"
        )
        conn.execute(
            "INSERT INTO user_streak_settings (id, user_id, rest_weekdays_json, frozen_dates_json, updated_at) "
            "VALUES (1, 2, '[6]', '[\"2026-12-26\"]', '2026-12-27 09:00:00')"
        )
        conn.commit()
    finally:
        conn.close()

    (pdf_dir / "elise.pdf").write_bytes(b"%PDF-1.4 elise-bytes")
    (pdf_dir / "baisuzhen.pdf").write_bytes(b"%PDF-1.4 baisuzhen-bytes")
    (align_dir / "elise.musicxml").write_text("<score-partwise version='3.1'/>", encoding="utf-8")
    (align_dir / "score_1.align.json").write_text(json.dumps({"total_measures": 32}), encoding="utf-8")
    (align_dir / "score_1.layout.json").write_text(json.dumps({"layout_version": 2}), encoding="utf-8")
    (align_dir / "legacy.mid").write_bytes(b"MThd\x00\x00\x00\x06")
    ext_path.write_text(json.dumps({"mutopia:1": {"score_id": 1}}), encoding="utf-8")

    return {
        "db_path": db_path,
        "pdf_dir": pdf_dir,
        "align_dir": align_dir,
        "backups_dir": backups_dir,
        "ext_path": ext_path,
    }


class TestBackupManager(unittest.TestCase):
    def test_validate_backup_filename_and_resolve_sqlite(self):
        self.assertEqual(validate_backup_filename("piano-backup-full-20261229.zip"), "piano-backup-full-20261229.zip")
        for bad in ("", "../evil.zip", "a/b.zip", "a\\b.zip", "backup.tar.gz", "a..b.zip"):
            with self.assertRaises(BackupError):
                validate_backup_filename(bad)
        self.assertEqual(resolve_sqlite_path("sqlite:////data/piano.db", Path("/x")), Path("/data/piano.db"))
        self.assertEqual(resolve_sqlite_path("sqlite:///rel/piano.db", Path("/x")), Path("rel/piano.db"))

    def test_full_backup_and_restore_roundtrip_with_progress(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = _seed_sample_data(Path(tmp))

            overview = get_backup_overview(
                paths["db_path"], paths["pdf_dir"], paths["align_dir"], paths["backups_dir"]
            )
            self.assertEqual(overview["live_stats"]["users"], 2)
            self.assertEqual(overview["live_stats"]["user_score_settings"], 1)
            self.assertEqual(overview["live_stats"]["user_streak_settings"], 1)
            self.assertEqual(overview["live_stats"]["pdf_files"], 2)
            self.assertEqual(overview["live_stats"]["musicxml_files"], 1)

            b_events = []
            meta = create_full_backup_zip(
                db_path=paths["db_path"],
                pdf_dir=paths["pdf_dir"],
                align_dir=paths["align_dir"],
                external_sources_path=paths["ext_path"],
                backups_dir=paths["backups_dir"],
                backup_type="full",
                on_progress=lambda st, c, t, pct, m: b_events.append((st, pct)),
            )
            self.assertTrue(meta["valid"])
            self.assertEqual(meta["backup_type"], "full")
            self.assertEqual(b_events[-1][1], 100)
            self.assertTrue(any(st == "pack_pdfs" for st, _ in b_events))

            zip_path = paths["backups_dir"] / meta["filename"]
            with zipfile.ZipFile(zip_path, "r") as zf:
                names = set(zf.namelist())
                self.assertIn("manifest.json", names)
                self.assertIn("db/piano.db", names)
                self.assertIn("db/data.json", names)
                self.assertIn("accounts/2_alice.summary.json", names)
                self.assertIn("files/pdf/elise.pdf", names)
                self.assertIn("files/align/elise.musicxml", names)

                alice_summary = json.loads(zf.read("accounts/2_alice.summary.json").decode("utf-8"))
                self.assertNotIn("password_hash", alice_summary["user"])
                self.assertEqual(len(alice_summary["metronome_settings"]), 1)
                self.assertEqual(alice_summary["metronome_settings"][0]["bpm"], 76)
                self.assertEqual(alice_summary["streak_settings"]["rest_weekdays"], [6])

            # Simulate disaster
            conn = sqlite3.connect(str(paths["db_path"]))
            conn.execute("DELETE FROM practice_sessions")
            conn.execute("DELETE FROM user_score_settings")
            conn.execute("DELETE FROM user_streak_settings")
            conn.execute("DELETE FROM user_library")
            conn.execute("DELETE FROM scores WHERE id = 2")
            conn.commit()
            conn.close()
            (paths["pdf_dir"] / "elise.pdf").unlink()
            (paths["align_dir"] / "elise.musicxml").unlink()
            paths["ext_path"].unlink()

            r_events = []
            res = restore_from_backup_zip(
                zip_path=zip_path,
                db_path=paths["db_path"],
                pdf_dir=paths["pdf_dir"],
                align_dir=paths["align_dir"],
                external_sources_path=paths["ext_path"],
                backups_dir=paths["backups_dir"],
                create_safety_backup=True,
                on_progress=lambda st, c, t, pct, m: r_events.append((st, pct)),
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["backup_type"], "full")
            self.assertEqual(r_events[-1][1], 100)
            self.assertIsNotNone(res["safety_backup_filename"])
            self.assertEqual(res["restored_user_score_settings"], 1)
            self.assertEqual(res["restored_user_streak_settings"], 1)
            self.assertEqual(res["restored_pdf_files"], 2)
            self.assertEqual(res["restored_align_files"], 4)
            self.assertTrue(paths["ext_path"].is_file())

    def test_user_data_split_backup_and_remapped_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = _seed_sample_data(root)

            meta = create_full_backup_zip(
                db_path=paths["db_path"],
                pdf_dir=paths["pdf_dir"],
                align_dir=paths["align_dir"],
                external_sources_path=paths["ext_path"],
                backups_dir=paths["backups_dir"],
                backup_type="user_data",
            )
            self.assertEqual(meta["backup_type"], "user_data")
            self.assertEqual(meta["counts"]["pdf_files"], 0)
            self.assertEqual(meta["counts"]["align_files"], 0)
            self.assertEqual(meta["counts"]["scores"], 0)
            self.assertEqual(meta["counts"]["users"], 2)
            self.assertEqual(meta["counts"]["user_score_settings"], 1)

            zip_path = paths["backups_dir"] / meta["filename"]
            with zipfile.ZipFile(zip_path, "r") as zf:
                names = set(zf.namelist())
                self.assertNotIn("db/piano.db", names)
                self.assertFalse(any(n.startswith("files/pdf/") for n in names))
                self.assertFalse(any(n.startswith("files/align/") for n in names))
                data_json = json.loads(zf.read("db/data.json").decode("utf-8"))
                self.assertIn("scores_index", data_json)
                self.assertNotIn("scores", data_json["tables"])

            # Create target DB where score IDs shifted (1->101, 2->102) and files differ
            target_dir = root / "target"
            target_pdf = target_dir / "pdf"
            target_align = target_dir / "align"
            target_pdf.mkdir(parents=True)
            target_align.mkdir(parents=True)
            target_db = target_dir / "piano.db"
            _init_schema(target_db)
            conn = sqlite3.connect(str(target_db))
            conn.execute(
                "INSERT INTO scores (id, title, composer, pdf_filename, created_at, updated_at) "
                "VALUES (101, '致爱丽丝', 'Beethoven', 'keep_elise.pdf', '2026-12-20', '2026-12-20')"
            )
            conn.execute(
                "INSERT INTO scores (id, title, composer, pdf_filename, created_at, updated_at) "
                "VALUES (102, '青城山下白素贞', '左宏元', 'keep_bai.pdf', '2026-12-20', '2026-12-20')"
            )
            conn.commit()
            conn.close()
            (target_pdf / "keep_elise.pdf").write_bytes(b"%PDF-keep")
            (target_align / "keep.musicxml").write_text("<keep/>", encoding="utf-8")

            res = restore_from_backup_zip(
                zip_path=zip_path,
                db_path=target_db,
                pdf_dir=target_pdf,
                align_dir=target_align,
                external_sources_path=target_dir / "ext.json",
                backups_dir=paths["backups_dir"],
                create_safety_backup=False,
            )
            self.assertEqual(res["backup_type"], "user_data")
            self.assertEqual(res["restored_users"], 2)
            self.assertEqual(res["restored_user_library"], 2)
            self.assertEqual(res["restored_practice_sessions"], 2)
            self.assertEqual(res["restored_user_score_settings"], 1)
            self.assertEqual(res["restored_user_streak_settings"], 1)
            self.assertEqual(res["restored_pdf_files"], 0)
            self.assertEqual(res["restored_align_files"], 0)
            self.assertEqual(res["skipped_unmatched_scores"], 0)

            # Live scores & files preserved, user rows remapped to 101/102
            conn = sqlite3.connect(str(target_db))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM scores").fetchone()[0], 2)
            self.assertEqual(
                conn.execute("SELECT score_id FROM user_score_settings WHERE user_id = 2").fetchone()[0],
                101,
            )
            lib_scores = {
                r[0] for r in conn.execute("SELECT score_id FROM user_library").fetchall()
            }
            self.assertEqual(lib_scores, {101, 102})
            conn.close()
            self.assertEqual((target_pdf / "keep_elise.pdf").read_bytes(), b"%PDF-keep")
            self.assertEqual((target_align / "keep.musicxml").read_text(encoding="utf-8"), "<keep/>")

    def test_score_omr_split_backup_preserves_users_and_pdfs(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = _seed_sample_data(Path(tmp))
            meta = create_full_backup_zip(
                db_path=paths["db_path"],
                pdf_dir=paths["pdf_dir"],
                align_dir=paths["align_dir"],
                external_sources_path=paths["ext_path"],
                backups_dir=paths["backups_dir"],
                backup_type="score_omr",
            )
            self.assertEqual(meta["backup_type"], "score_omr")
            self.assertEqual(meta["counts"]["users"], 0)
            self.assertEqual(meta["counts"]["pdf_files"], 0)
            self.assertEqual(meta["counts"]["scores"], 2)
            self.assertEqual(meta["counts"]["align_files"], 4)

            zip_path = paths["backups_dir"] / meta["filename"]
            # Corrupt align file & add a new user/session that must NOT be overwritten
            (paths["align_dir"] / "elise.musicxml").write_text("<broken/>", encoding="utf-8")
            conn = sqlite3.connect(str(paths["db_path"]))
            conn.execute("UPDATE scores SET omr_status = 'failed' WHERE id = 1")
            conn.execute(
                "INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at) "
                "VALUES (3, 'bob', 'Bob', '$2b$12$bob', 'user', 1, '2026-12-29 00:00:00')"
            )
            conn.commit()
            conn.close()

            res = restore_from_backup_zip(
                zip_path=zip_path,
                db_path=paths["db_path"],
                pdf_dir=paths["pdf_dir"],
                align_dir=paths["align_dir"],
                external_sources_path=paths["ext_path"],
                backups_dir=paths["backups_dir"],
                create_safety_backup=False,
            )
            self.assertEqual(res["backup_type"], "score_omr")
            self.assertEqual(res["restored_scores"], 2)
            self.assertEqual(res["restored_align_files"], 4)
            self.assertEqual(res["restored_users"], 0)
            self.assertIn("score-partwise", (paths["align_dir"] / "elise.musicxml").read_text(encoding="utf-8"))
            self.assertEqual((paths["pdf_dir"] / "elise.pdf").read_bytes(), b"%PDF-1.4 elise-bytes")

            conn = sqlite3.connect(str(paths["db_path"]))
            self.assertEqual(conn.execute("SELECT omr_status FROM scores WHERE id = 1").fetchone()[0], "ready")
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM users").fetchone()[0], 3)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM practice_sessions").fetchone()[0], 2)
            conn.close()

    def test_backup_task_manager_runs_async_and_guards_concurrency(self):
        mgr = BackupTaskManager()

        def slow_job(cb):
            cb("step1", 1, 2, 50, "halfway")
            time.sleep(0.08)
            cb("done", 2, 2, 100, "all done")
            return {"message": "ok!"}

        task = mgr.start_task("backup", "full", slow_job)
        self.assertEqual(task["status"], "running")
        with self.assertRaises(BackupError):
            mgr.start_task("backup", "user_data", lambda cb: {})

        deadline = time.time() + 3.0
        latest = mgr.get_task(task["task_id"])
        while latest and latest["status"] == "running" and time.time() < deadline:
            time.sleep(0.02)
            latest = mgr.get_task(task["task_id"])

        self.assertIsNotNone(latest)
        self.assertEqual(latest["status"], "done")
        self.assertEqual(latest["percent"], 100)
        self.assertIsNone(mgr.get_active_task())

    def test_zip_security_validation_rejects_malicious_archives(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = _seed_sample_data(Path(tmp))
            evil_zip = paths["backups_dir"] / "evil.zip"
            with zipfile.ZipFile(evil_zip, "w") as zf:
                zf.writestr("../escape.txt", "boom")
                zf.writestr("db/data.json", json.dumps({"tables": {"users": [{"id": 1}]}}))
            with self.assertRaises(BackupError):
                restore_from_backup_zip(
                    evil_zip,
                    paths["db_path"],
                    paths["pdf_dir"],
                    paths["align_dir"],
                    paths["ext_path"],
                    paths["backups_dir"],
                    create_safety_backup=False,
                )

            empty_users_zip = paths["backups_dir"] / "empty_users.zip"
            with zipfile.ZipFile(empty_users_zip, "w") as zf:
                zf.writestr("db/data.json", json.dumps({"tables": {"users": []}}))
            with self.assertRaises(BackupError):
                restore_from_backup_zip(
                    empty_users_zip,
                    paths["db_path"],
                    paths["pdf_dir"],
                    paths["align_dir"],
                    paths["ext_path"],
                    paths["backups_dir"],
                    create_safety_backup=False,
                )

    def test_personal_account_export_and_idempotent_merge_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = _seed_sample_data(root)

            exported = build_personal_account_backup(
                paths["db_path"], user_id=2, tz_offset_minutes=480, daily_goal_minutes=30
            )
            self.assertEqual(exported["format"], "piano-studio-account-backup")
            self.assertNotIn("password_hash", exported["user"])
            self.assertEqual(exported["daily_goal_minutes"], 30)
            self.assertEqual(exported["metronome_settings"][0]["bpm"], 76)
            self.assertEqual(exported["streak_settings"]["rest_weekdays"], [6])

            target_db = root / "target.db"
            _init_schema(target_db)
            conn = sqlite3.connect(str(target_db))
            conn.execute(
                "INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at) "
                "VALUES (9, 'alice_new', 'Alice New', '$2b$12$newhash', 'user', 1, '2026-12-20 00:00:00')"
            )
            conn.execute(
                "INSERT INTO scores (id, title, composer, pdf_filename, created_at, updated_at) "
                "VALUES (101, '致爱丽丝', 'Beethoven', 'elise_new.pdf', '2026-12-20 00:00:00', '2026-12-20 00:00:00')"
            )
            conn.execute(
                "INSERT INTO scores (id, title, composer, pdf_filename, created_at, updated_at) "
                "VALUES (102, '青城山下白素贞', '左宏元', 'bai_new.pdf', '2026-12-20 00:00:00', '2026-12-20 00:00:00')"
            )
            conn.commit()
            conn.close()

            first = restore_personal_account_backup(target_db, user_id=9, payload=exported)
            self.assertEqual(first["library_added"], 1)
            self.assertEqual(first["sessions_added"], 2)
            self.assertEqual(first["sessions_skipped_duplicate"], 0)
            self.assertEqual(first["daily_goal_minutes"], 30)

            second = restore_personal_account_backup(target_db, user_id=9, payload=exported)
            self.assertEqual(second["library_added"], 0)
            self.assertEqual(second["library_updated"], 1)
            self.assertEqual(second["sessions_added"], 0)
            self.assertEqual(second["sessions_skipped_duplicate"], 2)

            conn = sqlite3.connect(str(target_db))
            self.assertEqual(
                conn.execute(
                    "SELECT score_id, bpm, metronome_mode FROM user_score_settings WHERE user_id = 9"
                ).fetchone(),
                (101, 76, "visual_only"),
            )
            self.assertEqual(
                conn.execute(
                    "SELECT rest_weekdays_json FROM user_streak_settings WHERE user_id = 9"
                ).fetchone()[0],
                "[6]",
            )
            conn.close()


if __name__ == "__main__":
    unittest.main()
