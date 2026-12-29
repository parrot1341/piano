import importlib.util
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from backend.app.omr_engine import (
    assess_musicxml_quality,
    musicxml_quality_score,
    resolve_omr_engines,
)
from backend.app.vlm_repair import (
    detect_empty_measures_in_pack,
    extract_json_object,
    is_vlm_configured,
    parse_key_tonic_pc,
    parse_vlm_measure_events,
    patch_alignment_pack_measures,
    token_to_pitch_class,
)


def _load_audiveris_server():
    path = ROOT / "audiveris-service" / "server.py"
    spec = importlib.util.spec_from_file_location("audiveris_server_mod", path)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(mod)
    except ModuleNotFoundError:
        # fastapi may not be installed in minimal unit-test environment
        return None
    return mod


class TestVlmRepair(unittest.TestCase):
    def test_is_vlm_configured(self):
        self.assertFalse(is_vlm_configured(False, "https://api.openai.com/v1/chat/completions", "sk-123"))
        self.assertFalse(is_vlm_configured(True, "", "sk-123"))
        self.assertFalse(is_vlm_configured(True, "https://api.openai.com/v1/chat/completions", ""))
        self.assertTrue(is_vlm_configured(True, "https://api.openai.com/v1/chat/completions", "sk-123"))

    def test_key_and_token_conversion(self):
        self.assertEqual(parse_key_tonic_pc("1=C"), 0)
        self.assertEqual(parse_key_tonic_pc("1=G"), 7)
        self.assertEqual(parse_key_tonic_pc("Bb major"), 10)
        self.assertEqual(parse_key_tonic_pc("1=F#"), 6)

        # Jianpu in 1=C
        self.assertEqual(token_to_pitch_class("1", key_tonic_pc=0), 0)
        self.assertEqual(token_to_pitch_class("5", key_tonic_pc=0), 7)
        self.assertEqual(token_to_pitch_class("#4", key_tonic_pc=0), 6)
        self.assertEqual(token_to_pitch_class("b7", key_tonic_pc=0), 10)
        self.assertIsNone(token_to_pitch_class("0", key_tonic_pc=0))

        # Jianpu in 1=G (tonic=7)
        self.assertEqual(token_to_pitch_class("1", key_tonic_pc=7), 7)
        self.assertEqual(token_to_pitch_class("3", key_tonic_pc=7), 11)
        self.assertEqual(token_to_pitch_class("4", key_tonic_pc=7), 0)

        # Western names
        self.assertEqual(token_to_pitch_class("C4"), 0)
        self.assertEqual(token_to_pitch_class("F#5"), 6)
        self.assertEqual(token_to_pitch_class("Bb3"), 10)

    def test_extract_json_with_fences(self):
        raw = '```json\n{"key":"1=G","measures":[{"measure":11,"beats":[{"beat":1,"notes":["1","5"]}]}]}\n```'
        obj = extract_json_object(raw)
        events = parse_vlm_measure_events(obj)
        self.assertIn(11, events)
        self.assertEqual(events[11][0]["pcs"], [7, 2])  # G and D in 1=G

    def test_patch_only_target_measures(self):
        pack = {
            "chroma_frames": [
                [0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],  # M1
                [0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],  # M1
                [0.0] * 12,  # M2 empty
                [0.0] * 12,  # M2 empty
            ],
            "frame_measures": [1, 1, 2, 2],
            "frame_beats": [1.0, 2.0, 1.0, 2.0],
            "frame_onsets": [1.0, 0.0, 0.0, 0.0],
        }
        self.assertEqual(detect_empty_measures_in_pack(pack), [2])
        patched = patch_alignment_pack_measures(
            pack,
            {2: [{"beat": 1.0, "pcs": [0, 7], "weight": 1.0}]},
        )
        self.assertEqual(patched, 1)
        # M1 untouched
        self.assertEqual(pack["chroma_frames"][0][4], 1.0)
        # M2 patched with C (0) and G (7)
        self.assertGreater(pack["chroma_frames"][2][0], 0.5)
        self.assertGreater(pack["chroma_frames"][2][7], 0.5)
        self.assertEqual(detect_empty_measures_in_pack(pack), [])


class TestDualOmrRouting(unittest.TestCase):
    def test_resolve_engines_order(self):
        self.assertEqual(
            resolve_omr_engines("http://omr:8090", "http://audiveris:8091", "auto"),
            [("homr", "http://omr:8090"), ("audiveris", "http://audiveris:8091")],
        )
        self.assertEqual(
            resolve_omr_engines("http://omr:8090", "http://audiveris:8091", "audiveris"),
            [("audiveris", "http://audiveris:8091"), ("homr", "http://omr:8090")],
        )
        self.assertEqual(
            resolve_omr_engines("", "http://audiveris:8091", "auto"),
            [("audiveris", "http://audiveris:8091")],
        )

    def test_quality_score_prefers_two_staves_and_more_notes(self):
        degraded = """<score-partwise><part id="P1">
          <measure number="1">
            <note><pitch><step>C</step><octave>4</octave></pitch><staff>1</staff></note>
            <note><pitch><step>G</step><octave>3</octave></pitch><staff>2</staff></note>
          </measure>
          <measure number="2"><print new-system="yes"/>
            <note><rest/><staff>1</staff></note>
          </measure>
        </part></score-partwise>"""
        richer = """<score-partwise><part id="P1">
          <measure number="1">
            <note><pitch><step>C</step><octave>4</octave></pitch><staff>1</staff></note>
            <note><pitch><step>G</step><octave>3</octave></pitch><staff>2</staff></note>
          </measure>
          <measure number="2"><print new-system="yes"/>
            <note><pitch><step>D</step><octave>4</octave></pitch><staff>1</staff></note>
            <note><pitch><step>G</step><octave>3</octave></pitch><staff>2</staff></note>
          </measure>
        </part></score-partwise>"""
        self.assertTrue(assess_musicxml_quality(degraded)["degraded"])
        self.assertFalse(assess_musicxml_quality(richer)["degraded"])
        self.assertGreater(musicxml_quality_score(richer), musicxml_quality_score(degraded))

    def test_audiveris_mxl_extraction_if_fastapi_present(self):
        mod = _load_audiveris_server()
        if mod is None:
            self.skipTest("fastapi not installed in host python")
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            mxl_path = out_dir / "score.mxl"
            with zipfile.ZipFile(mxl_path, "w") as zf:
                zf.writestr("META-INF/container.xml", "<container/>")
                zf.writestr("score.xml", "<score-partwise><part id='P1'/></score-partwise>")
            extracted = mod._extract_musicxml_from_output(out_dir)
            self.assertIsNotNone(extracted)
            self.assertIn("<score-partwise", extracted or "")

    def test_resolve_engines_strict_mode(self):
        self.assertEqual(
            resolve_omr_engines("http://omr:8090", "http://audiveris:8091", "homr", strict=True),
            [("homr", "http://omr:8090")],
        )
        self.assertEqual(
            resolve_omr_engines("http://omr:8090", "http://audiveris:8091", "audiveris", strict=True),
            [("audiveris", "http://audiveris:8091")],
        )
        self.assertEqual(
            resolve_omr_engines("http://omr:8090", "", "audiveris", strict=True),
            [],
        )

    def test_parse_job_engine_override(self):
        from backend.app.omr_engine import parse_job_engine_override

        self.assertEqual(parse_job_engine_override("retry:homr", "auto"), (True, "homr", True))
        self.assertEqual(parse_job_engine_override("retry:audiveris", "homr"), (True, "audiveris", True))
        self.assertEqual(parse_job_engine_override("retry:auto", "audiveris"), (True, "audiveris", False))
        self.assertEqual(parse_job_engine_override("homr-v1", "auto"), (False, "auto", False))


class TestPracticeStats(unittest.TestCase):
    def test_compute_practice_summary(self):
        from datetime import datetime, timezone
        from backend.app.practice_stats import compute_practice_summary

        now = datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc)
        rows = [
            {
                "id": 1,
                "score_id": 10,
                "score_title": "Elise",
                "composer": "Beethoven",
                "started_at": datetime(2026, 12, 29, 8, 0, tzinfo=timezone.utc),
                "duration_seconds": 300,
                "metrics_json": '{"follow_mode":"dtw","avg_confidence":0.88}',
            },
            {
                "id": 2,
                "score_id": 10,
                "score_title": "Elise",
                "composer": "Beethoven",
                "started_at": datetime(2026, 12, 28, 20, 0, tzinfo=timezone.utc),
                "duration_seconds": 240,
                "metrics_json": "invalid-json",
            },
            {
                "id": 3,
                "score_id": 20,
                "score_title": "Nocturne",
                "composer": "Chopin",
                "started_at": datetime(2026, 12, 10, 10, 0, tzinfo=timezone.utc),
                "duration_seconds": 600,
                "metrics_json": {},
            },
        ]
        summary = compute_practice_summary(rows, now_utc=now)
        self.assertEqual(summary["total_sessions"], 3)
        self.assertEqual(summary["total_duration_seconds"], 1140)
        self.assertEqual(summary["unique_scores_count"], 2)
        self.assertEqual(summary["last_7_days_sessions"], 2)
        self.assertEqual(summary["last_7_days_duration_seconds"], 540)
        self.assertEqual(summary["streak_days"], 2)
        # Top score ordered by total duration: Nocturne (600s) before Elise (540s)
        self.assertEqual(summary["top_scores"][0]["score_id"], 20)
        self.assertEqual(summary["top_scores"][1]["score_id"], 10)
        # Malformed metrics_json gracefully becomes empty dict
        self.assertEqual(summary["recent_sessions"][1]["metrics"], {})
        self.assertEqual(summary["recent_sessions"][0]["metrics"]["avg_confidence"], 0.88)

        # Streak ending yesterday still counts; broken streak returns 0
        rows_yest = [
            {
                "id": 4,
                "score_id": 10,
                "score_title": "Elise",
                "composer": "Beethoven",
                "started_at": "2026-12-28T09:00:00Z",
                "duration_seconds": 120,
                "metrics_json": "{}",
            }
        ]
        self.assertEqual(compute_practice_summary(rows_yest, now_utc=now)["streak_days"], 1)
        rows_old = [
            {
                "id": 5,
                "score_id": 10,
                "score_title": "Elise",
                "composer": "Beethoven",
                "started_at": "2026-12-25T09:00:00Z",
                "duration_seconds": 120,
                "metrics_json": "{}",
            }
        ]
        self.assertEqual(compute_practice_summary(rows_old, now_utc=now)["streak_days"], 0)


if __name__ == "__main__":
    unittest.main()
