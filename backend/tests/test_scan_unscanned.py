import sys
import unittest
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.omr_scan import select_unscanned_scores
from app.schemas import ScanUnscannedOmrRequest
from pydantic import ValidationError


@dataclass
class FakeScore:
    id: int
    pdf_filename: str | None
    omr_status: str
    visibility: str = "public"


class TestScanUnscanned(unittest.TestCase):
    def setUp(self):
        self.scores = [
            FakeScore(id=5, pdf_filename="5.pdf", omr_status="ready", visibility="public"),
            FakeScore(id=2, pdf_filename="2.pdf", omr_status="manual_only", visibility="public"),
            FakeScore(id=4, pdf_filename="4.pdf", omr_status="cancelled", visibility="private"),
            FakeScore(id=3, pdf_filename="3.pdf", omr_status="failed", visibility="public"),
            FakeScore(id=6, pdf_filename="6.pdf", omr_status="pending", visibility="public"),
            FakeScore(id=7, pdf_filename="7.pdf", omr_status="processing", visibility="public"),
            FakeScore(id=8, pdf_filename="8.pdf", omr_status="manual_only", visibility="public"),
            FakeScore(id=9, pdf_filename="9.pdf", omr_status="cancelled", visibility="public"),
            FakeScore(id=10, pdf_filename="", omr_status="manual_only", visibility="public"),
        ]

    def test_request_schema_validation(self):
        req = ScanUnscannedOmrRequest()
        self.assertEqual(req.engine, "auto")
        self.assertEqual(req.scope, "all")
        self.assertTrue(req.include_failed)

        req2 = ScanUnscannedOmrRequest(engine="homr", scope="mine", include_failed=False)
        self.assertEqual(req2.engine, "homr")
        self.assertEqual(req2.scope, "mine")
        self.assertFalse(req2.include_failed)

        with self.assertRaises(ValidationError):
            ScanUnscannedOmrRequest(scope="invalid")

    def test_selects_only_unscanned_and_skips_active_or_missing_pdf(self):
        to_queue, skipped = select_unscanned_scores(
            self.scores,
            scope="all",
            include_failed=True,
            active_job_score_ids={8},
            pdf_exists=lambda fname: fname != "9.pdf",
        )
        self.assertEqual([s.id for s in to_queue], [2, 3, 4])
        self.assertEqual(skipped, [(8, "已在识别队列中"), (9, "PDF 文件丢失")])

    def test_respects_scope_and_include_failed_false(self):
        to_queue_pub, _ = select_unscanned_scores(
            self.scores,
            scope="public",
            include_failed=False,
            active_job_score_ids=set(),
            pdf_exists=lambda _f: True,
        )
        self.assertEqual([s.id for s in to_queue_pub], [2, 8, 9])

        to_queue_mine, _ = select_unscanned_scores(
            self.scores,
            scope="mine",
            library_score_ids={4, 5},
            include_failed=True,
            active_job_score_ids=set(),
            pdf_exists=lambda _f: True,
        )
        self.assertEqual([s.id for s in to_queue_mine], [4])

    def test_main_route_requires_admin(self):
        # Static guard ensuring /api/omr/scan-unscanned keeps require_admin dependency
        src = (Path(__file__).resolve().parent.parent / "app" / "main.py").read_text(encoding="utf-8")
        marker = '@app.post("/api/omr/scan-unscanned"'
        self.assertIn(marker, src)
        block = src.split(marker, 1)[1].split("\n\n@app.", 1)[0]
        self.assertIn("Depends(require_admin)", block)


if __name__ == "__main__":
    unittest.main()
