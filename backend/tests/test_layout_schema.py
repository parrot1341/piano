import sys
import unittest
from pathlib import Path
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.schemas import (
    BatchLibraryActionRequest,
    BatchScoreActionResponse,
    BatchScoreIdsRequest,
    BatchScoreSkippedOut,
    PageLayoutSchema,
    ScoreCountsOut,
    ScoreLayoutOut,
    ScoreLayoutUpdate,
    SystemBoxSchema,
)


class TestLayoutSchema(unittest.TestCase):
    def test_valid_layout_payload(self):
        payload = ScoreLayoutUpdate(
            page_count=2,
            pages=[
                PageLayoutSchema(
                    page=1,
                    source="detected",
                    systems=[
                        SystemBoxSchema(
                            system_index=0,
                            top=0.14,
                            bottom=0.29,
                            left=0.12,
                            right=0.92,
                            start_measure=1,
                            end_measure=4,
                            barlines=[0.12, 0.35, 0.56, 0.74, 0.92],
                        ),
                        SystemBoxSchema(
                            system_index=1,
                            top=0.35,
                            bottom=0.50,
                            left=0.06,
                            right=0.92,
                        ),
                    ],
                )
            ],
        )
        self.assertEqual(payload.layout_version, 1)
        out = ScoreLayoutOut(
            score_id=42,
            layout_version=4,
            page_count=payload.page_count,
            pages=payload.pages,
        )
        self.assertEqual(out.score_id, 42)
        self.assertEqual(out.layout_version, 4)
        self.assertEqual(out.pages[0].systems[0].start_measure, 1)
        self.assertEqual(out.pages[0].systems[0].barlines, [0.12, 0.35, 0.56, 0.74, 0.92])
        self.assertIsNone(out.pages[0].systems[1].start_measure)
        self.assertIsNone(out.pages[0].systems[1].barlines)

    def test_invalid_coordinates_rejected(self):
        with self.assertRaises(ValidationError):
            SystemBoxSchema(system_index=0, top=-0.1, bottom=0.2)
        with self.assertRaises(ValidationError):
            SystemBoxSchema(system_index=0, top=0.1, bottom=1.5)
        with self.assertRaises(ValidationError):
            PageLayoutSchema(page=0, source="detected", systems=[])
        with self.assertRaises(ValidationError):
            PageLayoutSchema(page=1, source="unknown", systems=[])

    def test_batch_score_action_schemas(self):
        ids_req = BatchScoreIdsRequest(score_ids=[1, 2, 3])
        self.assertEqual(ids_req.score_ids, [1, 2, 3])
        with self.assertRaises(ValidationError):
            BatchScoreIdsRequest(score_ids=[])
        with self.assertRaises(ValidationError):
            BatchScoreIdsRequest(score_ids=list(range(301)))

        lib_add = BatchLibraryActionRequest(score_ids=[1, 2], action="add")
        self.assertEqual(lib_add.action, "add")
        lib_rm = BatchLibraryActionRequest(score_ids=[2], action="remove")
        self.assertEqual(lib_rm.action, "remove")
        with self.assertRaises(ValidationError):
            BatchLibraryActionRequest(score_ids=[1], action="invalid")

        resp = BatchScoreActionResponse(
            succeeded_ids=[1],
            skipped=[BatchScoreSkippedOut(score_id=2, reason="无权限")],
            message="ok",
        )
        self.assertEqual(resp.succeeded_ids, [1])
        self.assertEqual(resp.skipped[0].score_id, 2)

    def test_score_counts_schema(self):
        counts = ScoreCountsOut(mine=5, public=12)
        self.assertEqual(counts.mine, 5)
        self.assertEqual(counts.public, 12)
        default_counts = ScoreCountsOut()
        self.assertEqual(default_counts.mine, 0)
        self.assertEqual(default_counts.public, 0)
        with self.assertRaises(ValidationError):
            ScoreCountsOut(mine=-1, public=0)
        with self.assertRaises(ValidationError):
            ScoreCountsOut(mine=0, public=-2)

    def test_sqlite_wal_and_busy_timeout(self):
        import sqlite3
        import tempfile
        try:
            from app.database import configure_sqlite_connection
        except ModuleNotFoundError:
            self.skipTest("sqlalchemy not installed in host python")

        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "test.db"
            conn = sqlite3.connect(str(db_path))
            try:
                configure_sqlite_connection(conn, None)
                mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
                timeout_ms = conn.execute("PRAGMA busy_timeout").fetchone()[0]
                sync_mode = conn.execute("PRAGMA synchronous").fetchone()[0]
                self.assertEqual(str(mode).lower(), "wal")
                self.assertEqual(int(timeout_ms), 30000)
                self.assertEqual(int(sync_mode), 1)  # NORMAL
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
