import io
import json
import struct
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.align_builder import build_alignment_pack

try:
    from app.config import settings
except ModuleNotFoundError:
    import types

    class _StubSettings:
        http_proxy = None
        https_proxy = None
        external_timeout_sec = 25
        max_pdf_bytes = 50 * 1024 * 1024
        max_align_bytes = 10 * 1024 * 1024
        data_dir = Path("/tmp")

        @property
        def external_sources_path(self) -> Path:
            return self.data_dir / "external_sources.json"

    settings = _StubSettings()
    _stub_mod = types.ModuleType("app.config")
    _stub_mod.settings = settings
    sys.modules["app.config"] = _stub_mod

from app.importers.http_client import (
    UnsafeURLError,
    detect_and_validate_align_bytes,
    extract_or_merge_pdf,
    validate_external_url,
)
from app.importers.mutopia_importer import (
    is_mutopia_url,
    parse_mutopia_piece_html,
    parse_mutopia_search_html,
)
from app.importers.source_registry import (
    find_duplicate,
    make_mutopia_key,
    make_url_key,
    record_source,
    remove_by_score_id,
)


def _vlq(value: int) -> bytes:
    buf = [value & 0x7F]
    value >>= 7
    while value:
        buf.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes(reversed(buf))


def _make_simple_midi(pitches: list[int], tpb: int = 480) -> bytes:
    body = bytearray()
    # 120 BPM, 4/4
    body.extend(b"\x00\xFF\x51\x03" + (500_000).to_bytes(3, "big"))
    body.extend(b"\x00\xFF\x58\x04\x04\x02\x18\x08")
    for p in pitches:
        body.extend(b"\x00" + bytes([0x90, p, 90]))
        body.extend(_vlq(tpb) + bytes([0x80, p, 0]))
    body.extend(b"\x00\xFF\x2F\x00")
    track = b"MTrk" + struct.pack(">I", len(body)) + bytes(body)
    header = b"MThd" + struct.pack(">IHHH", 6, 0, 1, tpb)
    return header + track


def _make_zip(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, content in entries.items():
            zf.writestr(name, content)
    return buf.getvalue()


SAMPLE_SEARCH_HTML = """
<table class="table-bordered result-table">
<tr><td>Für Elise</td>
<td>by L. V. Beethoven (1770–1827)</td>
<td>WoO 59</td>
<td>&nbsp;</td>
</tr><tr>
<td>for Piano</td>
<td>1810</td>
<td>Classical</td>
<td></td>
</tr><tr>
<td>Breitkopf &amp; Härtel, 1888</td>
<td><a href="../legal.html#publicdomain">Public Domain</a></td>
<td><a href="piece-info.cgi?id=931">More Information</a></td>
<td>2015/08/18</td>
</tr><tr>
<td>Download: <a href="https://www.mutopiaproject.org/ftp/BeethovenLv/WoO59/fur_Elise_WoO59/fur_Elise_WoO59.ly">.ly file</a></td>
<td><a href="https://www.mutopiaproject.org/ftp/BeethovenLv/WoO59/fur_Elise_WoO59/fur_Elise_WoO59.mid">.mid file</a></td>
<td><a href="https://www.mutopiaproject.org/ftp/BeethovenLv/WoO59/fur_Elise_WoO59/fur_Elise_WoO59-a4.pdf">A4 .pdf file</a></td>
<td><a href="https://www.mutopiaproject.org/ftp/BeethovenLv/WoO59/fur_Elise_WoO59/fur_Elise_WoO59-let.pdf">Letter .pdf file</a></td>
</tr>
</table>
<table class="table-bordered result-table">
<tr><td>Sonata No. 14 “Moonlight”</td>
<td>by L. V. Beethoven (1770–1827)</td>
<td>Op. 27, No. 2</td>
<td>&nbsp;</td>
</tr><tr>
<td>for Piano</td>
<td>1802</td>
<td>Classical</td>
<td></td>
</tr><tr>
<td>Berners, 1908</td>
<td>CC BY-SA 2.5</td>
<td><a href="piece-info.cgi?id=276">More Information</a></td>
<td>2007/02/11</td>
</tr><tr>
<td><a href="https://www.mutopiaproject.org/ftp/BeethovenLv/O27/moonlight/moonlight-mids.zip">MIDI zip</a></td>
<td><a href="https://www.mutopiaproject.org/ftp/BeethovenLv/O27/moonlight/moonlight-a4.pdf">A4 .pdf</a></td>
</tr>
</table>
"""

SAMPLE_PIECE_HTML = """
<h2>Sonata No. 14 “Moonlight”</h2>
<h4>by L. V. Beethoven (1770–1827)</h4>
<table class="table table-bordered result-table">
<tr><td>Instrument(s): Piano</td></tr>
<tr><td>Style: Classical</td></tr>
<tr><td>Opus: Op. 27, No. 2</td></tr>
<tr>
<td><a href="https://www.mutopiaproject.org/ftp/BeethovenLv/O27/moonlight/moonlight-mids.zip">MIDI files (zipped)</a></td>
<td><a href="https://www.mutopiaproject.org/ftp/BeethovenLv/O27/moonlight/moonlight-a4.pdf">A4 PDF files</a></td>
<td><a href="https://www.mutopiaproject.org/ftp/BeethovenLv/O27/moonlight/moonlight-let.pdf">Letter PDF files</a></td>
</tr>
</table>
"""


class TestSSRFValidation(unittest.TestCase):
    def test_blocks_unsafe_schemes_and_hosts(self):
        blocked = [
            "file:///etc/passwd",
            "ftp://example.com/score.pdf",
            "http://localhost/score.pdf",
            "http://sub.localhost/score.pdf",
            "http://nas.local/score.pdf",
            "http://service.internal/score.pdf",
            "http://127.0.0.1:8088/score.pdf",
            "http://192.168.1.104:9443/score.pdf",
            "http://10.0.0.1/score.pdf",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/score.pdf",
            "http://[::1]/score.pdf",
            "http://[::ffff:127.0.0.1]/score.pdf",
            "https://user:pass@example.com/score.pdf",
        ]
        for url in blocked:
            with self.subTest(url=url):
                with self.assertRaises(UnsafeURLError):
                    validate_external_url(url, resolve_dns=False)

    def test_allows_public_mutopia_url(self):
        url = "https://www.mutopiaproject.org/ftp/BeethovenLv/WoO59/fur_Elise_WoO59/fur_Elise_WoO59-a4.pdf"
        self.assertEqual(validate_external_url(url, resolve_dns=False), url)
        self.assertTrue(is_mutopia_url(url))
        self.assertFalse(is_mutopia_url("https://evil.example.com/score.pdf"))


class TestMagicByteValidators(unittest.TestCase):
    def test_pdf_validation_and_single_pdf_zip(self):
        raw_pdf = b"%PDF-1.4\n1 0 obj<<>>endobj\n"
        self.assertEqual(extract_or_merge_pdf(raw_pdf), raw_pdf)

        zipped = _make_zip({"score-a4.pdf": raw_pdf, "__MACOSX/._score.pdf": b"junk"})
        self.assertEqual(extract_or_merge_pdf(zipped), raw_pdf)

        with self.assertRaises(ValueError):
            extract_or_merge_pdf(b"<html><body>Not a PDF</body></html>")

    def test_multi_pdf_zip_merge_uses_lazy_pypdf(self):
        # Mock pypdf when running in minimal host env without pypdf installed
        pdf_a = b"%PDF-1.4\nA"
        pdf_b = b"%PDF-1.4\nB"
        archive = _make_zip({"part2.pdf": pdf_b, "part1.pdf": pdf_a})

        class FakeReader:
            def __init__(self, stream):
                self.pages = [stream.getvalue()]

        class FakeWriter:
            def __init__(self):
                self.pages = []

            def add_page(self, p):
                self.pages.append(p)

            def write(self, out):
                out.write(b"%PDF-1.4\n" + b"|".join(self.pages))

        fake_mod = mock.MagicMock(PdfReader=FakeReader, PdfWriter=FakeWriter)
        with mock.patch.dict(sys.modules, {"pypdf": fake_mod}):
            merged = extract_or_merge_pdf(archive)
        self.assertTrue(merged.startswith(b"%PDF-1.4\n"))
        self.assertIn(b"A|B", merged.replace(b"%PDF-1.4\n", b""))

    def test_align_magic_bytes(self):
        mid = _make_simple_midi([60, 64, 67, 72])
        self.assertEqual(detect_and_validate_align_bytes(mid)[0], ".mid")

        single_zip = _make_zip({"only.mid": mid, "__MACOSX/._only.mid": b"x"})
        ext, extracted = detect_and_validate_align_bytes(single_zip)
        self.assertEqual(ext, ".mid")
        self.assertEqual(extracted, mid)

        multi_zip = _make_zip({"m1.mid": mid, "m2.mid": mid})
        ext2, raw2 = detect_and_validate_align_bytes(multi_zip)
        self.assertEqual(ext2, ".zip")
        self.assertEqual(raw2, multi_zip)

        mxl = _make_zip(
            {
                "META-INF/container.xml": b"<container/>",
                "score.musicxml": b"<score-partwise/>",
            }
        )
        self.assertEqual(detect_and_validate_align_bytes(mxl)[0], ".mxl")

        musicxml = b'<?xml version="1.0"?><score-partwise version="3.1"></score-partwise>'
        self.assertEqual(detect_and_validate_align_bytes(musicxml)[0], ".musicxml")

        json_pack = json.dumps({"chroma_frames": [[1.0] + [0.0] * 11]}).encode("utf-8")
        self.assertEqual(detect_and_validate_align_bytes(json_pack)[0], ".json")

        with self.assertRaises(ValueError):
            detect_and_validate_align_bytes(b"<html>403 Forbidden</html>")
        with self.assertRaises(ValueError):
            detect_and_validate_align_bytes(b'{"foo": "bar"}')


class TestMutopiaParsers(unittest.TestCase):
    def test_parse_search_results(self):
        items = parse_mutopia_search_html(SAMPLE_SEARCH_HTML)
        self.assertEqual(len(items), 2)

        elise = items[0]
        self.assertEqual(elise.external_id, "931")
        self.assertEqual(elise.title, "Für Elise")
        self.assertEqual(elise.composer, "L. V. Beethoven (1770–1827)")
        self.assertEqual(elise.opus, "WoO 59")
        self.assertEqual(elise.instrument, "Piano")
        self.assertEqual(elise.style, "Classical")
        self.assertTrue(elise.pdf_url.endswith("-a4.pdf"))
        self.assertTrue((elise.align_url or "").endswith(".mid"))
        self.assertEqual(elise.align_kind, "midi")

        moon = items[1]
        self.assertEqual(moon.external_id, "276")
        self.assertEqual(moon.align_kind, "midi_zip")
        self.assertTrue((moon.align_url or "").endswith("moonlight-mids.zip"))

    def test_parse_piece_info(self):
        item = parse_mutopia_piece_html("276", SAMPLE_PIECE_HTML)
        self.assertEqual(item.title, "Sonata No. 14 “Moonlight”")
        self.assertEqual(item.composer, "L. V. Beethoven (1770–1827)")
        self.assertEqual(item.opus, "Op. 27, No. 2")
        self.assertEqual(item.instrument, "Piano")
        self.assertEqual(item.style, "Classical")
        self.assertTrue(item.pdf_url.endswith("moonlight-a4.pdf"))
        self.assertEqual(item.align_kind, "midi_zip")


class TestMultiMovementMidiZip(unittest.TestCase):
    def test_builds_sequential_alignment_pack(self):
        m1 = _make_simple_midi([60, 62, 64, 65, 67, 69, 71, 72])  # 2 measures of 4/4
        m2 = _make_simple_midi([67, 69, 71, 72])  # 1 measure of 4/4
        m10 = _make_simple_midi([64, 67, 72, 76])  # natural sort should put after m2
        archive = _make_zip(
            {
                "moonlight10.mid": m10,
                "moonlight2.mid": m2,
                "moonlight1.mid": m1,
                "__MACOSX/._moonlight1.mid": b"ignored",
            }
        )
        with tempfile.TemporaryDirectory() as tmp:
            zip_path = Path(tmp) / "moonlight-mids.zip"
            zip_path.write_bytes(archive)
            pack = build_alignment_pack(zip_path, score_id=42, page_count=3)

        self.assertEqual(pack["source_type"], "midi_zip")
        self.assertEqual(pack["score_id"], 42)
        self.assertGreaterEqual(pack["total_measures"], 4)
        self.assertTrue(len(pack["chroma_frames"]) > 20)
        fm = pack["frame_measures"]
        self.assertTrue(all(fm[i] <= fm[i + 1] for i in range(len(fm) - 1)))
        self.assertEqual(len(pack["page_anchors"]), 3)


class TestSourceRegistry(unittest.TestCase):
    def test_crud_dedup_and_stale_pruning(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(settings, "data_dir", Path(tmp)):
                k_mut = make_mutopia_key("931")
                k_url_a = make_url_key("https://Example.COM/a.pdf#page=1", "https://Example.COM/a.mid")
                k_url_b = make_url_key("https://example.com/a.pdf", "https://example.com/a.mid")
                self.assertEqual(k_url_a, k_url_b)

                record_source(k_mut, 7, source="mutopia", external_id="931", pdf_url="https://x/a.pdf")
                self.assertEqual(find_duplicate(k_mut, exists_fn=lambda sid: sid == 7), 7)

                # Deleted score should prune automatically
                self.assertIsNone(find_duplicate(k_mut, exists_fn=lambda _sid: False))
                self.assertIsNone(find_duplicate(k_mut, exists_fn=lambda _sid: True))

                # remove_by_score_id cleans matching keys
                record_source(k_url_a, 9, source="url", pdf_url="https://example.com/a.pdf")
                remove_by_score_id(9)
                self.assertIsNone(find_duplicate(k_url_b, exists_fn=lambda _sid: True))


if __name__ == "__main__":
    unittest.main()
