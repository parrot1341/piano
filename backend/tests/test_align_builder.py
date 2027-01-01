import json
import math
import struct
import tempfile
import unittest
import zipfile
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.align_builder import build_alignment_pack, parse_midi_file, reanchor_alignment_pack


def _vlq(value: int) -> bytes:
    buf = [value & 0x7F]
    value >>= 7
    while value:
        buf.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes(reversed(buf))


def _make_track(events: list[tuple[int, bytes]]) -> bytes:
    body = bytearray()
    last_tick = 0
    for tick, payload in sorted(events, key=lambda x: x[0]):
        delta = max(0, tick - last_tick)
        body.extend(_vlq(delta))
        body.extend(payload)
        last_tick = tick
    body.extend(b"\x00\xFF\x2F\x00")
    return b"MTrk" + struct.pack(">I", len(body)) + bytes(body)


def _make_format1_fur_elise_midi(tpb: int = 480) -> bytes:
    """Create a Format-1 MIDI with tempo map, 3/8 time sig, CC 64 pedal, and Für Elise motif."""
    header = b"MThd" + struct.pack(">IHHH", 6, 1, 3, tpb)

    # Track 0: tempo (138 BPM => 434782 us/qn), 3/8 time sig, then slight ritardando
    us1 = 434782
    us2 = 500000
    t0 = _make_track(
        [
            (0, b"\xFF\x51\x03" + us1.to_bytes(3, "big")),
            (0, b"\xFF\x58\x04\x03\x03\x18\x08"),  # 3/8
            (tpb * 6, b"\xFF\x51\x03" + us2.to_bytes(3, "big")),
        ]
    )

    # Track 1: Right hand (channel 0) E5-D#5-E5-D#5-E5-B4-D5-C5-A4 repeated
    motif = [76, 75, 76, 75, 76, 71, 74, 72, 69]  # E5, D#5, ... A4
    rh_events: list[tuple[int, bytes]] = []
    cur = 0
    step = tpb // 2  # eighth note
    for _rep in range(3):
        for p in motif:
            rh_events.append((cur, bytes([0x90, p, 96])))
            rh_events.append((cur + step - 10, bytes([0x80, p, 0])))
            cur += step
        # Sustain hold on A4
        cur += step * 2
    t1 = _make_track(rh_events)

    # Track 2: Left hand (channel 0) with CC 64 sustain pedal & GM drum note on ch 9
    lh_events: list[tuple[int, bytes]] = [
        (0, bytes([0xB0, 64, 127])),  # pedal down
        (step * 4, bytes([0x90, 45, 80])),  # A2
        (step * 5, bytes([0x80, 45, 0])),   # released while pedal is down!
        (step * 9, bytes([0xB0, 64, 0])),   # pedal up -> should extend A2
        (0, bytes([0x99, 36, 100])),        # ch 9 drum note (should be excluded)
        (step, bytes([0x89, 36, 0])),
    ]
    t2 = _make_track(lh_events)
    return header + t0 + t1 + t2


SAMPLE_MUSICXML = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id="P1"><part-name>Piano</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>2</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
      </attributes>
      <direction><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>
      <note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>
      <backup><duration>8</duration></backup>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>8</duration><voice>2</voice></note>
    </measure>
    <measure number="2">
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><tie type="start"/></note>
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><tie type="stop"/></note>
      <backup><duration>8</duration></backup>
      <note><pitch><step>F</step><octave>2</octave></pitch><duration>8</duration><voice>2</voice></note>
    </measure>
    <measure number="3">
      <print new-page="yes"/>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>
    </measure>
    <measure number="4">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration><voice>1</voice></note>
    </measure>
  </part>
</score-partwise>
"""


class TestAlignBuilder(unittest.TestCase):
    def test_format1_midi_parsing_and_pedal_extension(self):
        data = _make_format1_fur_elise_midi()
        parsed = parse_midi_file(data)
        self.assertEqual(parsed.source_type, "midi")
        # Channel 9 drum pitch 36 must be excluded
        self.assertTrue(all(n.pitch != 36 for n in parsed.notes))
        # A2 (45) released at step 5 while pedal stays down until step 9 should be extended past 0.4s
        a2_notes = [n for n in parsed.notes if n.pitch == 45]
        self.assertEqual(len(a2_notes), 1)
        self.assertGreater(a2_notes[0].end_sec - a2_notes[0].start_sec, 0.8)

        with tempfile.TemporaryDirectory() as tmp:
            midi_path = Path(tmp) / "fur_elise.mid"
            midi_path.write_bytes(data)
            pack = build_alignment_pack(midi_path, score_id=7, page_count=3)

        self.assertEqual(pack["version"], 1)
        self.assertEqual(pack["score_id"], 7)
        self.assertEqual(pack["source_type"], "midi")
        self.assertEqual(pack["hop_ms"], 80)
        self.assertEqual(pack["page_count"], 3)
        self.assertEqual(len(pack["page_anchors"]), 3)
        self.assertEqual(len(pack["chroma_frames"]), pack["total_frames"])
        self.assertEqual(len(pack["frame_measures"]), pack["total_frames"])
        self.assertEqual(len(pack["frame_beats"]), pack["total_frames"])
        self.assertEqual(len(pack["frame_onsets"]), pack["total_frames"])

        # Every non-zero chroma vector must be approximately L2-normalized
        for row in pack["chroma_frames"]:
            self.assertEqual(len(row), 12)
            norm = math.sqrt(sum(v * v for v in row))
            if norm > 0:
                self.assertAlmostEqual(norm, 1.0, delta=0.02)

        # Page anchors must be monotonic and cover [0, total_frames)
        self.assertEqual(pack["page_anchors"][0]["start_frame"], 0)
        self.assertEqual(pack["page_anchors"][-1]["end_frame"], pack["total_frames"])
        for i in range(len(pack["page_anchors"]) - 1):
            self.assertLessEqual(
                pack["page_anchors"][i]["end_frame"],
                pack["page_anchors"][i + 1]["start_frame"],
            )

    def test_musicxml_and_mxl_with_explicit_page_breaks_and_reanchor(self):
        with tempfile.TemporaryDirectory() as tmp:
            xml_path = Path(tmp) / "sample.musicxml"
            xml_path.write_text(SAMPLE_MUSICXML, encoding="utf-8")
            pack = build_alignment_pack(xml_path, score_id=12, page_count=2)

            self.assertEqual(pack["source_type"], "musicxml")
            self.assertEqual(pack["total_measures"], 4)
            # Explicit <print new-page="yes"/> on measure 3 must set page 2 anchor start_measure == 3
            self.assertEqual(pack["page_anchors"][0]["start_measure"], 1)
            self.assertEqual(pack["page_anchors"][1]["start_measure"], 3)

            # Compressed .mxl package with META-INF/container.xml
            mxl_path = Path(tmp) / "sample.mxl"
            container_xml = (
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<container><rootfiles>'
                '<rootfile full-path="score.xml"/>'
                '</rootfiles></container>'
            )
            with zipfile.ZipFile(mxl_path, "w") as zf:
                zf.writestr("META-INF/container.xml", container_xml)
                zf.writestr("score.xml", SAMPLE_MUSICXML)
            mxl_pack = build_alignment_pack(mxl_path, score_id=13, page_count=2)
            self.assertEqual(mxl_pack["total_measures"], 4)
            self.assertEqual(mxl_pack["page_anchors"][1]["start_measure"], 3)

            # Verify Stage B discrete note events export & chord clustering
            events = mxl_pack.get("events")
            self.assertIsInstance(events, list)
            self.assertGreater(len(events), 0)
            frames = [ev["frame"] for ev in events]
            self.assertEqual(frames, sorted(frames))
            # Measure 1 starts with simultaneous C3 (48), C4 (60), E4 (64)
            m1_events = [ev for ev in events if ev["measure"] == 1]
            self.assertGreaterEqual(len(m1_events), 2)
            self.assertEqual(m1_events[0]["pitches"], [48, 60, 64])

            # Reanchor to page 2 starting at measure 2 without reparsing
            reanchored = reanchor_alignment_pack(mxl_pack, page_count=2, page_start_measures=[1, 2])
            self.assertEqual(reanchored["page_anchors"][1]["start_measure"], 2)
            self.assertEqual(reanchored["events"], events)
            self.assertLess(
                reanchored["page_anchors"][1]["start_frame"],
                mxl_pack["page_anchors"][1]["start_frame"],
            )

            # Invalid non-monotonic anchors must raise ValueError
            with self.assertRaises(ValueError):
                reanchor_alignment_pack(mxl_pack, page_count=3, page_start_measures=[1, 4, 2])

    def test_json_alignment_pack_normalization(self):
        with tempfile.TemporaryDirectory() as tmp:
            jpath = Path(tmp) / "custom.json"
            raw = {
                "hop_ms": 80,
                "chroma_frames": [[2.0, 0, 0, 0, 1.0, 0, 0, 0, 0, 0, 0, 0] for _ in range(30)],
            }
            jpath.write_text(json.dumps(raw), encoding="utf-8")
            pack = build_alignment_pack(jpath, score_id=99, page_count=2)
            self.assertEqual(pack["total_frames"], 30)
            self.assertEqual(pack["source_type"], "json")
            norm = math.sqrt(sum(v * v for v in pack["chroma_frames"][0]))
            self.assertAlmostEqual(norm, 1.0, delta=0.02)

    def test_upgrade_legacy_align_pack_preserves_custom_anchors(self):
        from app.align_builder import upgrade_legacy_align_pack_if_needed

        with tempfile.TemporaryDirectory() as tmp:
            xml_path = Path(tmp) / "legacy.musicxml"
            xml_path.write_text(SAMPLE_MUSICXML, encoding="utf-8")
            full_pack = build_alignment_pack(xml_path, score_id=42, page_count=2)
            # Simulate legacy pack without events and with custom page 2 anchor starting at measure 2
            legacy = reanchor_alignment_pack(full_pack, page_count=2, page_start_measures=[1, 2])
            legacy.pop("events", None)

            upgraded = upgrade_legacy_align_pack_if_needed(
                legacy, xml_path, score_id=42, page_count=2
            )
            self.assertIsNotNone(upgraded)
            assert upgraded is not None
            self.assertEqual(upgraded["page_anchors"][0]["start_measure"], 1)
            self.assertEqual(upgraded["page_anchors"][1]["start_measure"], 2)
            self.assertIsInstance(upgraded.get("events"), list)
            self.assertGreater(len(upgraded["events"]), 0)
            self.assertEqual(upgraded["events"][0]["pitches"], [48, 60, 64])

            # Already-upgraded pack returns None (no redundant rebuild)
            self.assertIsNone(
                upgrade_legacy_align_pack_if_needed(upgraded, xml_path, score_id=42, page_count=2)
            )


if __name__ == "__main__":
    unittest.main()
