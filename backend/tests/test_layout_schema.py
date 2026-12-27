import sys
import unittest
from pathlib import Path
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.schemas import PageLayoutSchema, ScoreLayoutOut, ScoreLayoutUpdate, SystemBoxSchema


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
            layout_version=2,
            page_count=payload.page_count,
            pages=payload.pages,
        )
        self.assertEqual(out.score_id, 42)
        self.assertEqual(out.layout_version, 2)
        self.assertEqual(out.pages[0].systems[0].start_measure, 1)
        self.assertIsNone(out.pages[0].systems[1].start_measure)

    def test_invalid_coordinates_rejected(self):
        with self.assertRaises(ValidationError):
            SystemBoxSchema(system_index=0, top=-0.1, bottom=0.2)
        with self.assertRaises(ValidationError):
            SystemBoxSchema(system_index=0, top=0.1, bottom=1.5)
        with self.assertRaises(ValidationError):
            PageLayoutSchema(page=0, source="detected", systems=[])
        with self.assertRaises(ValidationError):
            PageLayoutSchema(page=1, source="unknown", systems=[])


if __name__ == "__main__":
    unittest.main()
